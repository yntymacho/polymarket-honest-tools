/**
 * Cohort persistence analysis for pump.fun wallets.
 *
 * The global persistence test (validate.ts) mixes ~1300 wallets, most of
 * which are noise (100% winrate on 5 trades). This asks a sharper question:
 * does persistence differ by TRADE VOLUME? Splits the window into A (rank)
 * and B (out-of-sample), buckets A-qualifying wallets by their A trade
 * count, and for each bucket reports how winrate/PnL carry into B.
 *
 * If high-volume cohorts (30+, 100+ trades) show real rank correlation and
 * positive out-of-sample PnL while the low-count tail shows ~0, that's the
 * one niche the global test hid. If every cohort is ~0, the avenue is
 * fully closed.
 *
 * Usage:
 *   npm run pump:cohort
 *   npm run pump:cohort -- --split 0.5 --min-buy-sol 0.02
 */
import {
    Filters,
    Row,
    aggToRow,
    aggregate,
    has,
    inputFiles,
    loadFiles,
    median,
    newState,
    numArg,
    spearman,
} from './lib';

const VALUE_FLAGS = new Set(['split', 'min-buy-sol', 'min-hold-sec', 'min-tokens']);

const SPLIT = numArg('split', 0.5);
// loose base filters: we WANT the low-count tail in the sample so we can
// contrast it with the high-count cohorts. Only junk (dust/flips) is removed.
const FILTERS: Filters = {
    minClosed: 5,
    minTokens: numArg('min-tokens', 2),
    minAvgBuy: numArg('min-buy-sol', 0.02),
    minHoldSec: numArg('min-hold-sec', 5),
    includeSnipers: has('include-snipers'),
};

const BINS: Array<[string, number, number]> = [
    ['5–9', 5, 10],
    ['10–29', 10, 30],
    ['30–99', 30, 100],
    ['100+', 100, Infinity],
];

interface Pair {
    wilsonA: number;
    winrateA: number;
    pnlA: number;
    closedA: number;
    closedB: number;
    winrateB: number;
    pnlB: number;
    activeB: boolean;
    wallet: string;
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

    console.log('проход 1/2: границы окна...');
    const full = newState();
    await loadFiles(files, [full]);
    if (!(full.tMax > full.tMin)) {
        console.error('Слишком мало данных.');
        process.exit(1);
    }
    const tSplit = full.tMin + (full.tMax - full.tMin) * SPLIT;

    console.log('проход 2/2: ранжирование (A) и out-of-sample (B)...');
    const stA = newState(0, tSplit);
    const stB = newState(tSplit, Infinity);
    await loadFiles(files, [stA, stB]);
    const aggA = aggregate(stA);
    const aggB = aggregate(stB);

    const pairs: Pair[] = [];
    for (const [w, a] of aggA.wallets) {
        const rA = aggToRow(w, a);
        // base filters minus the min-closed gate (BINS handle the count split)
        if (rA.nTokens < FILTERS.minTokens) continue;
        if (rA.avgBuy < FILTERS.minAvgBuy) continue;
        if (rA.medHold < FILTERS.minHoldSec) continue;
        if (!FILTERS.includeSnipers && rA.sniperShare > 0.5) continue;
        if (rA.closed < 5) continue;
        const bAgg = aggB.wallets.get(w);
        const rB: Row | null = bAgg ? aggToRow(w, bAgg) : null;
        pairs.push({
            wallet: w,
            wilsonA: rA.wilson,
            winrateA: rA.winrate,
            pnlA: rA.realized,
            closedA: rA.closed,
            closedB: rB ? rB.closed : 0,
            winrateB: rB && rB.closed > 0 ? rB.winrate : 0,
            pnlB: rB ? rB.realized : 0,
            activeB: !!rB && rB.closed > 0,
        });
    }

    const hoursA = (tSplit - full.tMin) / 3600000;
    const hoursB = (full.tMax - tSplit) / 3600000;
    console.log(
        `\nОкно A: ${hoursA.toFixed(1)}ч (ранжирование) | окно B: ${hoursB.toFixed(1)}ч (проверка) | кошельков в A после базовых фильтров: ${pairs.length}`
    );
    console.log(
        'Вопрос: держится ли winrate/PnL во времени ОТДЕЛЬНО по числу сделок. Spearman считается по активным в B.\n'
    );

    const head = [
        'когорта (сделок в A)'.padEnd(22),
        'n'.padStart(5),
        'актив.B'.padStart(8),
        'мед.WR_A'.padStart(9),
        'мед.WR_B'.padStart(9),
        'приб.B%'.padStart(8),
        'мед.PnL_B'.padStart(10),
        'Σ PnL_B'.padStart(9),
        'Spearman'.padStart(9),
    ].join('  ');
    console.log(head);
    console.log('-'.repeat(head.length));

    for (const [label, lo, hi] of BINS) {
        const c = pairs.filter((p) => p.closedA >= lo && p.closedA < hi);
        if (!c.length) {
            console.log(`${`${label} сделок`.padEnd(22)}  ${'0'.padStart(5)}  (пусто)`);
            continue;
        }
        const active = c.filter((p) => p.activeB);
        const profB = active.filter((p) => p.pnlB > 0).length;
        const rho = spearman(active.map((p) => p.wilsonA), active.map((p) => p.pnlB));
        const sumPnlB = c.reduce((s, p) => s + p.pnlB, 0);
        console.log(
            [
                `${label} сделок`.padEnd(22),
                String(c.length).padStart(5),
                `${active.length}`.padStart(8),
                median(c.map((p) => p.winrateA * 100)).toFixed(0).padStart(9),
                (active.length ? median(active.map((p) => p.winrateB * 100)) : 0)
                    .toFixed(0)
                    .padStart(9),
                (active.length ? (profB / active.length) * 100 : 0).toFixed(0).padStart(8),
                fmt(active.length ? median(active.map((p) => p.pnlB)) : 0, 3).padStart(10),
                fmt(sumPnlB, 2).padStart(9),
                (Number.isFinite(rho) ? rho.toFixed(2) : 'n/a').padStart(9),
            ].join('  ')
        );
    }

    // detail: the high-volume cohort, wallet by wallet — does each one persist?
    const hv = pairs
        .filter((p) => p.closedA >= 30)
        .sort((a, b) => b.closedA - a.closedA);
    if (hv.length) {
        console.log(`\n=== Высокочастотные (30+ сделок в A), по числу сделок ===`);
        const h2 = [
            'кошелёк'.padEnd(44),
            'A:cl'.padStart(5),
            'A:WR%'.padStart(6),
            'A:PnL'.padStart(7),
            'B:cl'.padStart(5),
            'B:WR%'.padStart(6),
            'B:PnL'.padStart(7),
        ].join('  ');
        console.log(h2);
        console.log('-'.repeat(h2.length));
        for (const p of hv) {
            console.log(
                [
                    p.wallet.padEnd(44),
                    String(p.closedA).padStart(5),
                    (p.winrateA * 100).toFixed(0).padStart(6),
                    fmt(p.pnlA).padStart(7),
                    String(p.closedB).padStart(5),
                    (p.activeB ? (p.winrateB * 100).toFixed(0) : '—').padStart(6),
                    (p.activeB ? fmt(p.pnlB) : '—').padStart(7),
                ].join('  ')
            );
        }
        const hvActive = hv.filter((p) => p.activeB);
        const hvProf = hvActive.filter((p) => p.pnlB > 0).length;
        console.log(
            `\nИз ${hv.length} высокочастотных активны в B: ${hvActive.length}, из них прибыльны: ${hvProf}` +
                ` (${hvActive.length ? ((hvProf / hvActive.length) * 100).toFixed(0) : 0}%) | суммарный B-PnL: ${fmt(hv.reduce((s, p) => s + p.pnlB, 0), 2)} SOL`
        );
    }

    console.log(
        '\nКак читать: если у когорты 100+ Spearman заметно > 0 И приб.B% > 55 И Σ PnL_B > 0,\n' +
            'а у когорты 5–9 всё около нуля — значит сигнал есть только у высокочастотных,\n' +
            'и глобальный тест его прятал. Если все строки около нуля — копировать нечего.'
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
