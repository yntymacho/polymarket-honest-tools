import { loadState } from './paper';
import { fetchMidpoint } from './clob';
import { mapLimit, fmtUsd, fmtPct } from './util';
import { Position } from './types';

/**
 * Print a track-record summary of the Oracle demo account: equity, realized /
 * unrealized PnL, win rate and open positions marked to live prices.
 *
 * Run: npm run oracle:report
 */

const main = async (): Promise<void> => {
    const s = loadState();

    const marks = await mapLimit(s.positions, 5, async (p: Position) => ({
        id: p.id,
        mid: await fetchMidpoint(p.tokenId),
    }));
    const midOf = new Map(marks.map((m) => [m.id, m.mid] as const));

    let openValue = 0;
    let openCost = 0;
    for (const p of s.positions) {
        const mid = midOf.get(p.id);
        openValue += p.shares * (mid != null ? mid : p.avgEntry);
        openCost += p.costBasis;
    }
    const equity = s.cash + openValue;
    const totalPnl = equity - s.startingBankroll;
    const unrealized = openValue - openCost;
    const closed = s.wins + s.losses;
    const winRate = closed > 0 ? (s.wins / closed) * 100 : 0;

    console.log('\n🔮 ORACLE DEMO — track record');
    console.log('─'.repeat(52));
    console.log(`  Start bankroll   ${fmtUsd(s.startingBankroll)}`);
    console.log(`  Equity           ${fmtUsd(equity)}   (${fmtPct((totalPnl / s.startingBankroll) * 100)})`);
    console.log(`  Cash free        ${fmtUsd(s.cash)}`);
    console.log(`  In positions     ${fmtUsd(openValue)}  (cost ${fmtUsd(openCost)})`);
    console.log(`  Realized PnL     ${s.realizedPnl >= 0 ? '+' : ''}${fmtUsd(s.realizedPnl)}`);
    console.log(`  Unrealized PnL   ${unrealized >= 0 ? '+' : ''}${fmtUsd(unrealized)}`);
    console.log(`  Closed trades    ${closed}  (${s.wins}W / ${s.losses}L, win ${winRate.toFixed(0)}%)`);
    console.log('─'.repeat(52));

    if (s.positions.length === 0) {
        console.log('  No open positions.\n');
        return;
    }
    console.log(`  OPEN POSITIONS (${s.positions.length})`);
    for (const p of s.positions) {
        const mid = midOf.get(p.id);
        const mark = mid != null ? mid : p.avgEntry;
        const uPnl = p.shares * mark - p.costBasis;
        const live = mid != null ? `${(mid * 100).toFixed(0)}¢` : '—';
        console.log(
            `   [${p.category}] ${p.question.slice(0, 44).padEnd(44)} ${p.outcomeName.slice(0, 10).padEnd(10)} ` +
                `${p.shares.toFixed(0).padStart(5)}sh @ ${(p.avgEntry * 100).toFixed(0)}¢ → ${live.padStart(4)}  ${uPnl >= 0 ? '+' : ''}${fmtUsd(uPnl)}`
        );
    }
    console.log('');
};

main().catch((e) => {
    console.error('✗ report failed:', e?.message || e);
    process.exit(1);
});
