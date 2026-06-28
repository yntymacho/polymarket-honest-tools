import * as fs from 'fs';
import * as path from 'path';
import { ORACLE } from './config';
import { journalDir } from './journal';
import { Action, OracleMarket, OrderBook, Position, Signal } from './types';

/**
 * The trading policy = the discretionary method encoded as a transparent,
 * tunable rule set. The autopilot calls `decide()` for every candidate market.
 * Edit oracle-policy.json between cycles to retune without restarting — the
 * loop reloads it each cycle (the hybrid human/Claude + bot model).
 *
 * Core idea: only bet when a free external signal says an outcome is
 * underpriced by the order book (edge = signalProb − ask). Size by fractional
 * Kelly, humbled by the signal's own confidence.
 */

export interface PolicyConfig {
    enabled: boolean;
    minLiquidity: number;
    minVolume24h: number;
    maxSpreadPct: number;
    minPrice: number;
    maxPrice: number;
    minHoursToEnd: number;
    minConfidence: number;
    minEdge: number;
    kellyFraction: number;
    maxPositionUsdt: number;
    maxExposureFraction: number;
    maxConcurrentPositions: number;
    takeProfitDelta: number;
    stopLossDelta: number;
    closeBeforeEndHours: number;
    maxTradesPerDay: number;
}

export const DEFAULT_POLICY: PolicyConfig = {
    enabled: true,
    minLiquidity: ORACLE.minLiquidity,
    minVolume24h: ORACLE.minVolume24h,
    maxSpreadPct: ORACLE.maxSpreadPct,
    minPrice: ORACLE.minPrice,
    maxPrice: ORACLE.maxPrice,
    minHoursToEnd: ORACLE.minHoursToEnd,
    minConfidence: ORACLE.minConfidence,
    minEdge: ORACLE.minEdge,
    kellyFraction: ORACLE.kellyFraction,
    maxPositionUsdt: ORACLE.maxPositionUsdt,
    maxExposureFraction: ORACLE.maxExposureFraction,
    maxConcurrentPositions: ORACLE.maxConcurrentPositions,
    takeProfitDelta: ORACLE.takeProfitDelta,
    stopLossDelta: ORACLE.stopLossDelta,
    closeBeforeEndHours: ORACLE.closeBeforeEndHours,
    maxTradesPerDay: ORACLE.maxTradesPerDay,
};

const policyPath = path.join(journalDir, 'oracle-policy.json');

export const loadPolicy = (): PolicyConfig => {
    try {
        if (!fs.existsSync(policyPath)) {
            if (!fs.existsSync(journalDir)) fs.mkdirSync(journalDir, { recursive: true });
            fs.writeFileSync(policyPath, JSON.stringify(DEFAULT_POLICY, null, 2), 'utf8');
            return { ...DEFAULT_POLICY };
        }
        const raw = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
        return { ...DEFAULT_POLICY, ...raw };
    } catch {
        return { ...DEFAULT_POLICY };
    }
};

export const policyFilePath = policyPath;

export interface DecisionInput {
    market: OracleMarket;
    signal: Signal | null;
    /** order book of the signalled (candidate) outcome — for new entries */
    entryBook: OrderBook | null;
    /** existing position in this market, if any */
    position: Position | null;
    /** current best bid for the held outcome — for exits */
    positionBid: number | null;
}

export interface RuntimeState {
    bankroll: number;
    cash: number;
    openExposure: number;
    openCount: number;
    tradesToday: number;
    killSwitch: boolean;
}

/** Fractional-Kelly stake for buying at ask `a` when true prob is `q`. */
export const kellyStake = (
    bankroll: number,
    q: number,
    a: number,
    fraction: number,
    confidence: number
): number => {
    if (q <= a || a <= 0 || a >= 1) return 0;
    const fullKelly = (q - a) / (1 - a); // 0..1 of bankroll
    return bankroll * fullKelly * fraction * confidence;
};

/** Pure decision: a function of market state + signal + policy + runtime guards. */
export const decide = (i: DecisionInput, p: PolicyConfig, rt: RuntimeState): Action => {
    const m = i.market;

    // ---------- Manage an open position ----------
    if (i.position && i.position.shares > 0) {
        const pos = i.position;
        if (m.hoursToEnd !== null && m.hoursToEnd <= p.closeBeforeEndHours) {
            return { type: 'CLOSE', reason: `resolves in ${m.hoursToEnd.toFixed(1)}h — lock it in` };
        }
        if (i.positionBid !== null) {
            const profit = i.positionBid - pos.avgEntry;
            if (profit >= p.takeProfitDelta) {
                return { type: 'CLOSE', reason: `take profit: bid ${i.positionBid.toFixed(2)} vs entry ${pos.avgEntry.toFixed(2)} (+${profit.toFixed(2)})` };
            }
            if (profit <= -p.stopLossDelta) {
                return { type: 'CLOSE', reason: `stop loss: bid ${i.positionBid.toFixed(2)} vs entry ${pos.avgEntry.toFixed(2)} (${profit.toFixed(2)})` };
            }
        }
        // signal faded: the model no longer rates our outcome above what we paid
        if (i.signal && i.signal.outcomeIndex === pos.outcomeIndex && i.signal.prob < pos.avgEntry) {
            return { type: 'CLOSE', reason: `signal faded: model P ${(i.signal.prob * 100).toFixed(0)}% < entry ${(pos.avgEntry * 100).toFixed(0)}%` };
        }
        return { type: 'HOLD', reason: `holding ${pos.outcomeName} ${pos.shares.toFixed(0)}sh @ ${pos.avgEntry.toFixed(2)}` };
    }

    // ---------- Look for a new entry (flat in this market) ----------
    if (!p.enabled) return { type: 'HOLD', reason: 'policy disabled' };
    if (rt.killSwitch) return { type: 'HOLD', reason: 'daily loss kill-switch active' };
    if (rt.tradesToday >= p.maxTradesPerDay) return { type: 'HOLD', reason: 'daily trade cap reached' };
    if (rt.openCount >= p.maxConcurrentPositions) return { type: 'HOLD', reason: 'max concurrent positions' };
    if (!m.enableOrderBook || !m.acceptingOrders) return { type: 'HOLD', reason: 'market not accepting orders' };
    if (m.liquidity < p.minLiquidity) return { type: 'HOLD', reason: `liquidity $${m.liquidity.toFixed(0)} < min` };
    if (m.volume24hr < p.minVolume24h) return { type: 'HOLD', reason: `24h vol $${m.volume24hr.toFixed(0)} < min` };
    // Entry must leave more time than the forced pre-expiry close window, else
    // we'd open a position and the manage branch would close it next cycle.
    const minEntryHours = Math.max(p.minHoursToEnd, p.closeBeforeEndHours);
    if (m.hoursToEnd === null || m.hoursToEnd <= minEntryHours) {
        return { type: 'HOLD', reason: `resolves too soon (${m.hoursToEnd?.toFixed(1) ?? '—'}h ≤ ${minEntryHours}h) / no end date` };
    }
    if (!i.signal) return { type: 'HOLD', reason: 'no independent signal — leave to discretion' };
    if (i.signal.confidence < p.minConfidence) {
        return { type: 'HOLD', reason: `signal confidence ${(i.signal.confidence * 100).toFixed(0)}% < min` };
    }
    if (!i.entryBook || i.entryBook.bestAsk === null) {
        return { type: 'HOLD', reason: 'no ask liquidity on signalled outcome' };
    }

    const ask = i.entryBook.bestAsk;
    if (ask < p.minPrice || ask > p.maxPrice) {
        return { type: 'HOLD', reason: `ask ${ask.toFixed(2)} outside [${p.minPrice}, ${p.maxPrice}]` };
    }
    if (i.entryBook.spreadPct !== null && i.entryBook.spreadPct > p.maxSpreadPct) {
        return { type: 'HOLD', reason: `spread ${i.entryBook.spreadPct.toFixed(1)}% too wide` };
    }

    const edge = i.signal.prob - ask;
    if (edge < p.minEdge) {
        return { type: 'HOLD', reason: `edge ${(edge * 100).toFixed(1)}% < min (P ${(i.signal.prob * 100).toFixed(0)}% vs ask ${(ask * 100).toFixed(0)}%)` };
    }

    // sizing: fractional Kelly, capped by per-trade, cash, and exposure limits.
    // The cash cap reserves the entry fee so notional+fee never exceeds cash.
    let usdt = kellyStake(rt.bankroll, i.signal.prob, ask, p.kellyFraction, i.signal.confidence);
    const cashCap = rt.cash / (1 + ORACLE.feeBps / 10000);
    usdt = Math.min(usdt, p.maxPositionUsdt, cashCap);
    const exposureRoom = rt.bankroll * p.maxExposureFraction - rt.openExposure;
    usdt = Math.min(usdt, exposureRoom);

    const minNotional = m.minOrderSize * ask;
    if (usdt < minNotional || usdt < 1) {
        return { type: 'HOLD', reason: `stake $${usdt.toFixed(2)} below min order ($${minNotional.toFixed(2)})` };
    }

    return {
        type: 'OPEN',
        outcomeIndex: i.signal.outcomeIndex,
        usdt,
        reason: `edge +${(edge * 100).toFixed(1)}% (P ${(i.signal.prob * 100).toFixed(0)}% vs ask ${(ask * 100).toFixed(0)}%, conf ${(i.signal.confidence * 100).toFixed(0)}%) — ${i.signal.source}`,
    };
};
