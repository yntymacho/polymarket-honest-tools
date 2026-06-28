/**
 * Honest copy-trade validation for pump.fun wallets.
 *
 * 1. Persistence: rank wallets on the FIRST part of the collected window
 *    (same filters as analyze.ts), then measure how the top performs on the
 *    SECOND part — out-of-sample. If winrate does not persist, the
 *    leaderboard is survivorship noise and copying it has no edge.
 * 2. Copy simulation: replay the second part following each top wallet's
 *    entries/exits with a delay (default 2s), fixed stake and pump.fun fee.
 *    Entry/exit prices come from the actual next trade on the curve after
 *    the delay — what a copier would realistically get.
 *
 * Usage:
 *   npm run pump:validate
 *   npm run pump:validate -- --split 0.5 --top 20 --delay-sec 2 --stake 0.05
 */
import path from 'path';
import {
    DUST_SHARE,
    Filters,
    Row,
    TradeRec,
    aggToRow,
    aggregate,
    arg,
    has,
    inputFiles,
    loadFiles,
    newState,
    numArg,
    passesFilters,
    spearman,
} from './lib';

const VALUE_FLAGS = new Set([
    'split',
    'top',
    'delay-sec',
    'stake',
    'fee-pct',
    'min-closed',
    'min-tokens',
    'min-buy-sol',
    'min-hold-sec',
]);

const SPLIT = numArg('split', 0.5); // share of the window used for ranking
const TOP = numArg('top', 20);
const DELAY_MS = numArg('delay-sec', 2) * 1000;
const STAKE = numArg('stake', 0.05); // SOL per copied entry
const FEE = numArg('fee-pct', 1) / 100; // per side
const MAX_FILL_WAIT_MS = 120000; // no trade on the curve within this -> no fill
const FILTERS: Filters = {
    minClosed: numArg('min-closed', 5),
    minTokens: numArg('min-tokens', 3),
    minAvgBuy: numArg('min-buy-sol', 0.02),
    minHoldSec: numArg('min-hold-sec', 5),
    includeSnipers: has('include-snipers'),
};

interface PricePoint {
    t: number;
    price: number;
}

interface Sim {
    sims: number;
    fills: number;
    noFills: number;
    wins: number;
    pnl: number;
    forced: number; // exits at last known price (no trades after leader's exit)
}

function firstAtOrAfter(series: PricePoint[], t: number): PricePoint | null {
    let lo = 0;
    let hi = series.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (series[mid].t < t) lo = mid + 1;
        else hi = mid;
    }
    return lo < series.length ? series[lo] : null;
}

function fmt(n: number, dp = 2): string {
    return (n >= 0 ? '+' : '') + n.toFixed(dp);
}

async function main(): Promise<void> {
    const files = inputFiles(VALUE_FLAGS);
    if (!files.length) {
        console.error('Нет данных. Сначала запусти коллектор: npm run pump:collect');
        process.exit(1);
    }
    if (!(SPLIT > 0 && SPLIT < 1)) {
        console.error('--split должен быть между 0 и 1');
        process.exit(1);
    }

    // pass 1: find the time range
    console.log('проход 1/3: границы окна...');
    const full = newState();
    await loadFiles(files, [full]);
    if (!(full.tMax > full.tMin)) {
        console.error('Слишком мало данных.');
        process.exit(1);
    }
    const tSplit = full.tMin + (full.tMax - full.tMin) * SPLIT;
    const hoursA = (tSplit - full.tMin) / 3600000;
    const hoursB = (full.tMax - tSplit) / 3600000;

    // pass 2: rank on A, evaluate on B
    console.log('проход 2/3: ранжирование (A) и out-of-sample (B)...');
    const stA = newState(0, tSplit);
    const stB = newState(tSplit, Infinity);
    await loadFiles(files, [stA, stB]);

    const aggA = aggregate(stA);
    const aggB = aggregate(stB);
    const rowsA: Row[] = [];
    for (const [w, a] of aggA.wallets) {
        const r = aggToRow(w, a);
        if (passesFilters(r, FILTERS)) rowsA.push(r);
    }
    rowsA.sort((a, b) => b.wilson - a.wilson || b.realized - a.realized);
    if (!rowsA.length) {
        console.error('Ни один кошелёк не прошёл фильтры в окне A — собери больше данных.');
        process.exit(1);
    }
    const top = rowsA.slice(0, TOP);
    const bRow = (w: string): Row | null => {
        const a = aggB.wallets.get(w);
        return a ? aggToRow(w, a) : null;
    };

    console.log(
        `\n=== Персистентность: топ-${top.length} окна A (${hoursA.toFixed(1)}ч) в окне B (${hoursB.toFixed(1)}ч) ===`
    );
    const head = [
        'кошелёк'.padEnd(44),
        'A:cl'.padStart(5),
        'A:WR%'.padStart(6),
        'A:PnL'.padStart(7),
        'B:cl'.padStart(5),
        'B:WR%'.padStart(6),
        'B:PnL'.padStart(7),
        'B:open≈'.padStart(8),
    ].join('  ');
    console.log(head);
    console.log('-'.repeat(head.length));
    let profitableB = 0;
    let activeB = 0;
    const bPnls: number[] = [];
    for (const r of top) {
        const b = bRow(r.wallet);
        const bClosed = b ? b.closed : 0;
        const bWr = b && b.closed > 0 ? b.winrate * 100 : 0;
        const bPnl = b ? b.realized : 0;
        if (bClosed > 0) {
            activeB++;
            if (bPnl > 0) profitableB++;
        }
        bPnls.push(bPnl);
        console.log(
            [
                r.wallet.padEnd(44),
                String(r.closed).padStart(5),
                (r.winrate * 100).toFixed(0).padStart(6),
                fmt(r.realized).padStart(7),
                String(bClosed).padStart(5),
                bWr.toFixed(0).padStart(6),
                fmt(bPnl).padStart(7),
                (b ? fmt(b.openPnl) : '0.00').padStart(8),
            ].join('  ')
        );
    }

    // rank correlation over ALL A-qualifying wallets (more statistical power)
    const xs: number[] = [];
    const ys: number[] = [];
    let allProfitableB = 0;
    let allActiveB = 0;
    for (const r of rowsA) {
        const b = bRow(r.wallet);
        xs.push(r.wilson);
        ys.push(b ? b.realized : 0);
        if (b && b.closed > 0) {
            allActiveB++;
            if (b.realized > 0) allProfitableB++;
        }
    }
    const rho = spearman(xs, ys);
    const sumTopB = bPnls.reduce((s, v) => s + v, 0);

    console.log(`\nИтоги персистентности:`);
    console.log(
        `  торговали в B: ${activeB}/${top.length} из топа, прибыльны в B: ${profitableB}/${activeB || 1}` +
            ` | суммарный B-PnL топа: ${fmt(sumTopB)} SOL`
    );
    console.log(
        `  по всем ${rowsA.length} прошедшим фильтры A: прибыльны в B ${allProfitableB}/${allActiveB}` +
            ` | Spearman(wilson_A, PnL_B) = ${Number.isFinite(rho) ? rho.toFixed(3) : 'n/a'}`
    );

    // pass 3: collect top wallets' trades + price series of touched mints in B
    console.log('\nпроход 3/3: симуляция копирования...');
    const selected = new Set(top.map((r) => r.wallet));
    const leaderTrades = new Map<string, TradeRec[]>(); // "wallet|mint" -> trades in B
    const series = new Map<string, PricePoint[]>(); // mint -> price points in B
    const activeMints = new Set<string>();
    await loadFiles(files, [], (r) => {
        if (r.t < tSplit) return;
        if (selected.has(r.w)) {
            const key = r.w + '|' + r.m;
            let list = leaderTrades.get(key);
            if (!list) {
                list = [];
                leaderTrades.set(key, list);
            }
            list.push({ t: r.t, e: r.e, m: r.m, w: r.w, sol: r.sol, tok: r.tok });
            activeMints.add(r.m);
        }
        if (activeMints.has(r.m)) {
            let s = series.get(r.m);
            if (!s) {
                s = [];
                series.set(r.m, s);
            }
            s.push({ t: r.t, price: r.sol / r.tok });
        }
    });

    const sims = new Map<string, Sim>();
    for (const [key, trades] of leaderTrades) {
        const sep = key.indexOf('|');
        const w = key.slice(0, sep);
        const m = key.slice(sep + 1);
        const ser = series.get(m) || [];
        let sim = sims.get(w);
        if (!sim) {
            sim = { sims: 0, fills: 0, noFills: 0, wins: 0, pnl: 0, forced: 0 };
            sims.set(w, sim);
        }
        let cumBuy = 0;
        let cumSell = 0;
        let holding = false;
        let tokens = 0;
        const exitAt = (t: number, forcedLast: boolean): void => {
            if (!holding) return;
            let px = firstAtOrAfter(ser, t + DELAY_MS);
            if (!px) {
                px = ser.length ? ser[ser.length - 1] : null;
                if (px) sim.forced++;
            }
            if (px) {
                const proceeds = tokens * px.price * (1 - FEE);
                const pnl = proceeds - STAKE;
                sim.pnl += pnl;
                if (pnl > 0) sim.wins++;
            } else {
                sim.pnl -= STAKE; // no price at all — total loss
                sim.forced++;
            }
            if (forcedLast) sim.forced++;
            holding = false;
            tokens = 0;
        };
        for (const ev of trades) {
            if (ev.e === 'b') {
                if (cumBuy === 0 && !holding) {
                    // leader opens — copier tries to follow with a delay
                    sim.sims++;
                    const px = firstAtOrAfter(ser, ev.t + DELAY_MS);
                    if (px && px.t - ev.t <= MAX_FILL_WAIT_MS) {
                        sim.fills++;
                        tokens = (STAKE * (1 - FEE)) / px.price;
                        holding = true;
                    } else {
                        sim.noFills++;
                    }
                }
                cumBuy += ev.tok;
            } else {
                cumSell += ev.tok;
                if (cumBuy > 0 && cumBuy - cumSell <= cumBuy * DUST_SHARE) {
                    // leader fully exited — copier exits too
                    exitAt(ev.t, false);
                    cumBuy = Math.max(0, cumBuy - cumSell);
                    cumSell = 0;
                    if (cumBuy <= 0) cumBuy = 0;
                }
            }
        }
        // data ended while still in position: mark-to-market at last price
        if (holding && ser.length) {
            const last = ser[ser.length - 1];
            const proceeds = tokens * last.price * (1 - FEE);
            const pnl = proceeds - STAKE;
            sim.pnl += pnl;
            if (pnl > 0) sim.wins++;
            sim.forced++;
            holding = false;
        }
    }

    console.log(
        `\n=== Копи-симуляция в окне B: задержка ${DELAY_MS / 1000}с, ставка ${STAKE} SOL, комиссия ${(FEE * 100).toFixed(1)}%/сторона ===`
    );
    const head2 = [
        'кошелёк'.padEnd(44),
        'входов'.padStart(7),
        'исполн'.padStart(7),
        'win'.padStart(5),
        'PnL SOL'.padStart(9),
        'ROI%'.padStart(7),
        'лидер B:PnL'.padStart(12),
    ].join('  ');
    console.log(head2);
    console.log('-'.repeat(head2.length));
    let totPnl = 0;
    let totFills = 0;
    let totSims = 0;
    let copierProfitable = 0;
    for (const r of top) {
        const s = sims.get(r.wallet) || {
            sims: 0,
            fills: 0,
            noFills: 0,
            wins: 0,
            pnl: 0,
            forced: 0,
        };
        const b = bRow(r.wallet);
        const roi = s.fills > 0 ? (s.pnl / (s.fills * STAKE)) * 100 : 0;
        totPnl += s.pnl;
        totFills += s.fills;
        totSims += s.sims;
        if (s.fills > 0 && s.pnl > 0) copierProfitable++;
        console.log(
            [
                r.wallet.padEnd(44),
                String(s.sims).padStart(7),
                String(s.fills).padStart(7),
                String(s.wins).padStart(5),
                fmt(s.pnl, 3).padStart(9),
                fmt(roi, 1).padStart(7),
                (b ? fmt(b.realized) : '+0.00').padStart(12),
            ].join('  ')
        );
    }
    const totRoi = totFills > 0 ? (totPnl / (totFills * STAKE)) * 100 : 0;
    console.log(`\nИтог копирования: входов ${totSims}, исполнено ${totFills}, PnL ${fmt(totPnl, 3)} SOL (ROI ${fmt(totRoi, 1)}% на ставку), прибыльных лидеров для копира: ${copierProfitable}/${top.length}`);
    console.log(
        '\n⚠ Это оценка сверху: реальное исполнение хуже (своё проскальзывание на кривой, газ, приоритетные комиссии).\n' +
            'Если уже здесь PnL <= 0 или персистентность не отличается от шума — edge для копирования НЕТ.'
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
