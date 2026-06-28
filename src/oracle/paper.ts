import * as fs from 'fs';
import * as path from 'path';
import { ORACLE } from './config';
import { Fill, OracleMarket, OracleState, Position } from './types';

/**
 * Paper-trading engine: a virtual bankroll, positions, and settlement.
 *
 * State lives in oracle_state.json at the project root (so the dashboard can
 * read it, mirroring demo_state.json). All money is virtual; the only thing
 * that's real is the order-book-derived fill prices passed in by the caller.
 */

// Override with ORACLE_STATE_FILE to run an isolated experiment (e.g. the CNN
// weather forward-test) without touching the main demo bankroll.
const STATE_FILE = process.env.ORACLE_STATE_FILE
    ? path.resolve(process.env.ORACLE_STATE_FILE)
    : path.join(process.cwd(), 'oracle_state.json');

const todayUtc = (): string => new Date().toISOString().slice(0, 10);

export const freshState = (): OracleState => ({
    startingBankroll: ORACLE.startingBankroll,
    cash: ORACLE.startingBankroll,
    positions: [],
    realizedPnl: 0,
    closedCount: 0,
    wins: 0,
    losses: 0,
    currentDay: todayUtc(),
    dayStartEquity: ORACLE.startingBankroll,
    tradesToday: 0,
    updatedAt: new Date().toISOString(),
});

export const loadState = (): OracleState => {
    try {
        if (!fs.existsSync(STATE_FILE)) return freshState();
        const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        const state: OracleState = { ...freshState(), ...raw };
        // back-fill fields added after a state file was first written
        state.positions = (state.positions || []).map((p) => ({
            ...p,
            realizedSoFar: p.realizedSoFar ?? 0,
        }));
        return state;
    } catch {
        return freshState();
    }
};

export const saveState = (s: OracleState): void => {
    s.updatedAt = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf8');
};

export const posId = (conditionId: string, outcomeIndex: number): string =>
    `${conditionId}:${outcomeIndex}`;

export const findPosition = (s: OracleState, id: string): Position | undefined =>
    s.positions.find((p) => p.id === id);

/** Total cost basis tied up in open positions. */
export const openExposure = (s: OracleState): number =>
    s.positions.reduce((sum, p) => sum + p.costBasis, 0);

/**
 * Mark-to-market equity = cash + Σ(shares × current price). `priceOf` returns
 * the current mark for a position's token (e.g. bid or mid), or null if
 * unknown (in which case we fall back to the position's average entry).
 */
export const equity = (s: OracleState, priceOf: (p: Position) => number | null): number => {
    let total = s.cash;
    for (const p of s.positions) {
        const px = priceOf(p);
        total += p.shares * (px !== null ? px : p.avgEntry);
    }
    return total;
};

/** Apply a simulated BUY fill: deduct cash (+fee) and upsert the position. */
export const applyBuy = (
    s: OracleState,
    m: OracleMarket,
    outcomeIndex: number,
    fill: Fill
): Position => {
    const spend = fill.notional + fill.fee;
    s.cash -= spend;
    // The entry fee is a real cost — book it to realized PnL now (cost basis is
    // kept fee-free so the weighted-average avgEntry used by TP/SL stays clean).
    s.realizedPnl -= fill.fee;
    const id = posId(m.conditionId, outcomeIndex);
    const outcome = m.outcomes[outcomeIndex];
    let pos = findPosition(s, id);
    if (pos) {
        // weighted-average into the existing position
        const newShares = pos.shares + fill.shares;
        pos.avgEntry = newShares > 0 ? (pos.costBasis + fill.notional) / newShares : pos.avgEntry;
        pos.shares = newShares;
        pos.costBasis += fill.notional;
    } else {
        pos = {
            id,
            conditionId: m.conditionId,
            slug: m.slug,
            question: m.question,
            category: m.category,
            outcomeIndex,
            outcomeName: outcome.name,
            tokenId: outcome.tokenId,
            shares: fill.shares,
            avgEntry: fill.avgPrice,
            costBasis: fill.notional,
            realizedSoFar: 0,
            openedAt: new Date().toISOString(),
            endDate: m.endDate,
        };
        s.positions.push(pos);
    }
    s.tradesToday += 1;
    return pos;
};

/**
 * Record a fully-closed trade. Classifies win/loss on the WHOLE-trade PnL
 * (`tradePnl`, summed across any partial closes) — not just the final slice —
 * so the win-rate stat is honest. realizedPnl itself is accrued per slice by
 * the callers, so it is NOT touched here.
 */
const closeOut = (s: OracleState, tradePnl: number): void => {
    s.closedCount += 1;
    if (tradePnl >= 0) s.wins += 1;
    else s.losses += 1;
};

/**
 * Apply a simulated SELL fill. Handles partial exits when the book is too thin
 * to absorb the whole position: the remainder stays open and only a fully
 * closed position counts as a win/loss. Returns realized PnL on the sold part.
 */
export const applyClose = (s: OracleState, pos: Position, fill: Fill): number => {
    const proceeds = fill.notional - fill.fee;
    s.cash += proceeds;
    const sold = Math.min(fill.shares, pos.shares);
    const fraction = pos.shares > 0 ? sold / pos.shares : 1;
    const costPortion = pos.costBasis * fraction;
    const pnl = proceeds - costPortion;
    s.realizedPnl += pnl; // realize the sold slice's PnL immediately
    if (sold >= pos.shares - 1e-6) {
        closeOut(s, pos.realizedSoFar + pnl); // win/loss on the whole-trade PnL
        s.positions = s.positions.filter((p) => p.id !== pos.id);
    } else {
        pos.shares -= sold;
        pos.costBasis -= costPortion;
        pos.realizedSoFar += pnl; // carry the realized slice into the trade total
    }
    return pnl;
};

/**
 * Settle a resolved position at `payoutPerShare` ($1 for the winner, $0 for the
 * loser, ~$0.50 for a 50-50/refund resolution). Returns realized PnL.
 */
export const applySettlement = (
    s: OracleState,
    pos: Position,
    payoutPerShare: number
): number => {
    const payout = pos.shares * payoutPerShare;
    s.cash += payout;
    const pnl = payout - pos.costBasis;
    s.realizedPnl += pnl;
    closeOut(s, pos.realizedSoFar + pnl);
    s.positions = s.positions.filter((p) => p.id !== pos.id);
    return pnl;
};

export const stateFile = STATE_FILE;
