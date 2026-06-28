/**
 * pump.fun wallet ranker.
 * Reads JSONL produced by collector.ts, rebuilds every wallet's positions
 * per token (splitting re-entries into separate closed cycles), computes
 * realized PnL / winrate / profit factor and ranks wallets that are actually
 * copyable (devs, snipers and token-transfer wallets are filtered out by
 * default).
 *
 * Usage:
 *   npm run pump:analyze                          # all collected data
 *   npm run pump:analyze -- --hours 24 --top 50
 *   npm run pump:analyze -- --min-closed 10 --sort pnl
 *
 * Memory: ~0.5 GB per 24h of data. For week-plus datasets use --hours
 * or run via: node --max-old-space-size=8192 -r ts-node/register src/pumpfun/analyze.ts
 */
import fs from 'fs';
import path from 'path';
import {
    DATA_DIR,
    Filters,
    Row,
    aggToRow,
    aggregate,
    arg,
    has,
    inputFiles,
    loadFiles,
    newState,
    numArg,
    passesFilters,
} from './lib';

const VALUE_FLAGS = new Set([
    'hours',
    'min-closed',
    'min-tokens',
    'min-buy-sol',
    'min-hold-sec',
    'top',
    'sort',
    'csv',
]);

const HOURS = numArg('hours', 0); // 0 = all
const TOP = numArg('top', 25);
const SORT = arg('sort', 'wilson'); // wilson | winrate | pnl | pf | exp | closed
const CSV_PATH = arg('csv', path.join(DATA_DIR, 'wallets.csv'));
const FILTERS: Filters = {
    minClosed: numArg('min-closed', 5),
    minTokens: numArg('min-tokens', 3),
    minAvgBuy: numArg('min-buy-sol', 0.02),
    minHoldSec: numArg('min-hold-sec', 5),
    includeSnipers: has('include-snipers'),
};

async function main(): Promise<void> {
    const files = inputFiles(VALUE_FLAGS);
    if (!files.length) {
        console.error('Нет данных. Сначала запусти коллектор: npm run pump:collect');
        process.exit(1);
    }
    const cutoff = HOURS > 0 ? Date.now() - HOURS * 3600000 : 0;
    const st = newState(cutoff);
    for (const f of files) process.stdout.write(`читаю ${path.basename(f)}...\n`);
    await loadFiles(files, [st]);

    const { wallets, devSkipped, taintSkipped } = aggregate(st);
    const rows: Row[] = [];
    for (const [w, a] of wallets) {
        const r = aggToRow(w, a);
        if (passesFilters(r, FILTERS)) rows.push(r);
    }

    const key: Record<string, (r: Row) => number> = {
        wilson: (r) => r.wilson,
        winrate: (r) => r.winrate,
        pnl: (r) => r.realized,
        pf: (r) => r.pf,
        exp: (r) => r.exp,
        closed: (r) => r.closed,
    };
    const sortFn = key[SORT];
    if (!sortFn) {
        console.error(`неизвестная сортировка --sort ${SORT} (есть: ${Object.keys(key).join(', ')})`);
        process.exit(1);
    }
    // Infinity-Infinity = NaN is falsy -> falls through to the realized tiebreak
    rows.sort((a, b) => sortFn(b) - sortFn(a) || b.realized - a.realized);

    // ---- output ----
    const hours = st.tMax > st.tMin ? (st.tMax - st.tMin) / 3600000 : 0;
    console.log(
        `\nПериод: ${hours.toFixed(1)} ч | событий: ${st.events.toLocaleString()} | токенов: ${st.tokens.size.toLocaleString()} | кошельков всего: ${wallets.size.toLocaleString()} | прошло фильтры: ${rows.length}`
    );
    console.log(
        `Фильтры: закрытых сделок >= ${FILTERS.minClosed}, токенов >= ${FILTERS.minTokens}, средняя покупка >= ${FILTERS.minAvgBuy} SOL, медианное удержание >= ${FILTERS.minHoldSec}с, снайперы ${FILTERS.includeSnipers ? 'включены' : 'исключены'}; пропущено dev-позиций: ${devSkipped}, с трансферами: ${taintSkipped}\n`
    );

    const fmtPf = (pf: number, dp: number): string =>
        !Number.isFinite(pf) ? '∞' : pf > 999 ? '>999' : pf.toFixed(dp);
    const head = [
        'кошелёк'.padEnd(44),
        'closed'.padStart(6),
        'WR%'.padStart(6),
        'WR-LB%'.padStart(7),
        'PnL SOL'.padStart(9),
        'open≈'.padStart(8),
        'PF'.padStart(6),
        'SOL/сделка'.padStart(11),
        'buy SOL'.padStart(8),
        'hold с'.padStart(7),
        'токенов'.padStart(8),
    ].join('  ');
    console.log(head);
    console.log('-'.repeat(head.length));
    for (const r of rows.slice(0, TOP)) {
        console.log(
            [
                r.wallet.padEnd(44),
                String(r.closed).padStart(6),
                (r.winrate * 100).toFixed(0).padStart(6),
                (r.wilson * 100).toFixed(0).padStart(7),
                r.realized.toFixed(2).padStart(9),
                r.openPnl.toFixed(2).padStart(8),
                fmtPf(r.pf, 2).padStart(6),
                r.exp.toFixed(3).padStart(11),
                r.avgBuy.toFixed(2).padStart(8),
                r.medHold.toFixed(0).padStart(7),
                String(r.nTokens).padStart(8),
            ].join('  ')
        );
    }

    // CSV with everything that passed the filters
    fs.mkdirSync(path.dirname(CSV_PATH), { recursive: true });
    const csv = [
        'wallet,closed,wins,winrate,wilson_lb,realized_closed_sol,open_pnl_est_sol,profit_factor,expectancy_sol,avg_buy_sol,median_hold_sec,tokens,sniper_share,dev_positions,gmgn',
        ...rows.map((r) =>
            [
                r.wallet,
                r.closed,
                r.wins,
                r.winrate.toFixed(4),
                r.wilson.toFixed(4),
                r.realized.toFixed(4),
                r.openPnl.toFixed(4),
                Number.isFinite(r.pf) ? r.pf.toFixed(3) : 'inf',
                r.exp.toFixed(4),
                r.avgBuy.toFixed(4),
                r.medHold.toFixed(1),
                r.nTokens,
                r.sniperShare.toFixed(2),
                r.devPos,
                `https://gmgn.ai/sol/address/${r.wallet}`,
            ].join(',')
        ),
    ].join('\n');
    fs.writeFileSync(CSV_PATH, csv);
    console.log(`\nCSV: ${CSV_PATH} (${rows.length} кошельков)`);

    console.log(
        '\n⚠ Честные оговорки:\n' +
            '  1. Winrate сам по себе — ловушка: 90% WR с PF<1 теряет деньги. Смотри PnL и PF вместе.\n' +
            '  2. Статистика только за окно сбора — прогони коллектор минимум 24-48ч и проверь кошелёк на gmgn (ссылка в CSV).\n' +
            '  3. Копирование добавит 1-3с задержки и проскальзывание на тонкой бондинг-кривой — реальный результат будет хуже (проверь: npm run pump:validate).\n' +
            '  4. WR-LB — нижняя граница winrate (Уилсон, 95%): честнее голого WR при малом числе сделок (сортировка по умолчанию).\n' +
            '  5. PnL SOL — только закрытые сделки; open≈ — оценка незакрытых позиций по последней цене кривой.'
    );
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
