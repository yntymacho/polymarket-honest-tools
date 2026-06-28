/**
 * pump.fun watchlist monitor.
 *
 * Copy-bot math is negative (see REPORT.md), but a few high-volume wallets
 * are genuinely persistent directional traders. This tool does the one
 * legitimate thing left: show what those wallets are doing RIGHT NOW, as a
 * scouting signal for a human decision — not an auto-copy trigger.
 *
 * Reads the JSONL the collector writes and prints, per watched wallet:
 *   - fresh entries in the last --recent-min minutes (new buys), and
 *   - currently open positions with a rough mark-to-market.
 *
 * Wallets come from (in priority): --wallets a,b,c  |  data/pumpfun/watchlist.txt
 * (one address per line, # comments ok)  |  the built-in persistent set.
 *
 * Usage:
 *   npm run pump:watch
 *   npm run pump:watch -- --recent-min 30 --hours 6
 */
import fs from 'fs';
import path from 'path';
import { DATA_DIR, DUST_SHARE, arg, inputFiles, loadFiles, newState, numArg } from './lib';

// persistent wallets that recurred across 0.4/0.5/0.6 splits and stayed
// profitable out-of-sample (see REPORT.md). Watchlist only — NOT copy targets.
const BUILTIN = [
    'DbEh3Yah8wPtRNpcxtixHMP8Kw1H2wvfv9D1DLVH2zKH',
    'omegoMAe1AMY5MFKQQr3JwXVy8F4eCvmBAfcpo8XAfq',
    'FYTVwP5hgCUiB14eYYTPtZpBCBL4tqbYFbRkjmRwbNto',
    '64hP97Bwr5PubotcTeGgfhkFrGiLVVxT2kVo9M9b4AEz',
    'PcWgMSejFb1AVxtRh2AmRppQcvezi5ZyjgUtVAeRzft',
];

const VALUE_FLAGS = new Set(['recent-min', 'hours', 'wallets', 'open-hours']);

function loadWatchlist(): string[] {
    const cli = arg('wallets', '');
    if (cli) return cli.split(',').map((s) => s.trim()).filter(Boolean);
    const file = path.join(DATA_DIR, 'watchlist.txt');
    if (fs.existsSync(file)) {
        const lines = fs
            .readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .map((l) => l.replace(/#.*$/, '').trim())
            .filter(Boolean);
        if (lines.length) return lines;
    }
    return BUILTIN;
}

function ago(ms: number): string {
    const s = Math.round(ms / 1000);
    if (s < 90) return `${s}с назад`;
    const m = Math.round(s / 60);
    if (m < 90) return `${m}м назад`;
    return `${Math.round(m / 60)}ч назад`;
}

async function main(): Promise<void> {
    const files = inputFiles(VALUE_FLAGS);
    if (!files.length) {
        console.error('Нет данных. Сначала запусти коллектор: npm run pump:collect');
        process.exit(1);
    }
    const watch = new Set(loadWatchlist());
    const HOURS = numArg('hours', 6);
    const RECENT_MIN = numArg('recent-min', 60);
    // open positions older than this are likely already closed — we just
    // missed the sell (sparse data / collector gaps). Don't show ghosts.
    const OPEN_HOURS = numArg('open-hours', 3);
    const now = Date.now();
    const cutoff = now - HOURS * 3600000;
    const recentFrom = now - RECENT_MIN * 60000;
    const openFrom = now - OPEN_HOURS * 3600000;

    const st = newState(cutoff);
    // collect raw recent entries for watched wallets as we stream
    interface Entry {
        t: number;
        w: string;
        m: string;
        sol: number;
    }
    const recentBuys: Entry[] = [];
    await loadFiles(files, [st], (r) => {
        if (r.e === 'b' && r.t >= recentFrom && watch.has(r.w)) {
            recentBuys.push({ t: r.t, w: r.w, m: r.m, sol: r.sol });
        }
    });

    const dataAgeMin = st.tMax > 0 ? (now - st.tMax) / 60000 : Infinity;
    console.log(
        `Watchlist: ${watch.size} кошельков | окно ${HOURS}ч | свежесть данных: ${
            isFinite(dataAgeMin) ? dataAgeMin.toFixed(0) + 'м назад' : 'нет сделок'
        }`
    );
    if (dataAgeMin > 10) {
        console.log('⚠ данные старше 10 минут — коллектор, возможно, не пишет (проверь npm run pump:collect)');
    }

    // ---- hot mints: where >=2 watched wallets converged (the real signal) ----
    const byMint = new Map<string, { wallets: Set<string>; sol: number; last: number }>();
    for (const e of recentBuys) {
        let h = byMint.get(e.m);
        if (!h) {
            h = { wallets: new Set(), sol: 0, last: 0 };
            byMint.set(e.m, h);
        }
        h.wallets.add(e.w);
        h.sol += e.sol;
        if (e.t > h.last) h.last = e.t;
    }
    const hot = [...byMint.entries()]
        .filter(([, h]) => h.wallets.size >= 2)
        .sort((a, b) => b[1].wallets.size - a[1].wallets.size || b[1].last - a[1].last);
    console.log(
        `\n=== 🔥 Кластеры: токены, куда зашли ≥2 watchlist-кошелька за ${RECENT_MIN} мин ===`
    );
    if (!hot.length) {
        console.log('(нет схождений — кошельки расходятся по разным токенам)');
    } else {
        for (const [m, h] of hot) {
            console.log(
                `  ${h.wallets.size}/${watch.size} кош.  ${h.sol.toFixed(2)} SOL суммарно  посл. ${ago(
                    now - h.last
                ).padStart(9)}  ${m}`
            );
        }
    }

    // ---- fresh entries ----
    console.log(`\n=== Свежие входы за последние ${RECENT_MIN} мин ===`);
    if (!recentBuys.length) {
        console.log('(никто из watchlist не покупал)');
    } else {
        recentBuys.sort((a, b) => b.t - a.t);
        for (const e of recentBuys.slice(0, 40)) {
            const price = st.lastPrice.get(e.m) || 0;
            const buyPrice = e.sol; // size proxy
            console.log(
                `  ${ago(now - e.t).padStart(9)}  ${e.w.slice(0, 8)}…  купил ${e.sol.toFixed(3)} SOL  ${e.m}` +
                    (price > 0 ? `  (mint торгуется)` : '')
            );
            void buyPrice;
        }
    }

    // ---- open positions per watched wallet ----
    console.log(`\n=== Открытые позиции watchlist (вход за последние ${OPEN_HOURS}ч, купил и держит) ===`);
    let anyOpen = false;
    for (const w of watch) {
        const open: Array<{ m: string; buySol: number; remTok: number; t: number; pnl: number }> = [];
        for (const [key, p] of st.positions) {
            if (!key.startsWith(w + '|')) continue;
            const remaining = p.buyTok - p.sellTok;
            if (remaining <= p.buyTok * DUST_SHARE || p.buyTok <= 0) continue; // closed/dust
            if (p.firstBuyT < openFrom) continue; // stale: sell likely missed in a data gap
            const m = key.slice(w.length + 1);
            const avgCost = p.buySol / p.buyTok;
            const lp = st.lastPrice.get(m) || 0;
            open.push({
                m,
                buySol: p.buySol,
                remTok: remaining,
                t: p.firstBuyT,
                pnl: p.sellSol - avgCost * p.sellTok + remaining * (lp - avgCost),
            });
        }
        if (!open.length) continue;
        anyOpen = true;
        open.sort((a, b) => b.t - a.t);
        console.log(`\n  ${w}`);
        for (const o of open) {
            console.log(
                `    ${o.m}  вложено ${o.buySol.toFixed(3)} SOL  вошёл ${ago(now - o.t)}  оценка PnL ${
                    o.pnl >= 0 ? '+' : ''
                }${o.pnl.toFixed(3)} SOL`
            );
        }
    }
    if (!anyOpen) console.log('(нет открытых позиций в окне)');

    console.log(
        '\n⚠ Это РАЗВЕДКА, не сигнал на автокопирование. Копировать механически невыгодно (REPORT.md):\n' +
            '  edge этих кошельков — в качестве исполнения (входят лучше следующего принта), реактивно не повторяется.\n' +
            '  Используй как подсказку «куда смотрят умные деньги» для собственного решения.'
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
