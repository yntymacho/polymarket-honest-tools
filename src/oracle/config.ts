import * as dotenv from 'dotenv';
import { Category } from './types';

dotenv.config();

/**
 * Configuration for the Oracle Cockpit.
 *
 * All values come from ORACLE_* variables in .env (with sane defaults). This
 * cockpit is DEMO-ONLY by construction — there is no private key, no wallet
 * and no live-order code path. It reads the real public Polymarket APIs and
 * simulates fills against the real order book.
 */

const num = (key: string, fallback: number): number => {
    const v = process.env[key];
    if (v === undefined || v === '') return fallback;
    const n = parseFloat(v);
    if (isNaN(n)) throw new Error(`Invalid number for ${key}: ${v}`);
    return n;
};

const list = (key: string, fallback: string[]): string[] => {
    const v = process.env[key];
    if (v === undefined || v === '') return fallback;
    return v
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0);
};

const DEFAULT_CATEGORIES: Category[] = [
    'crypto',
    'weather',
    'politics',
    'economy',
    'stocks',
    'sports',
];

export const ORACLE = {
    // --- APIs (public, no auth) ---
    gammaUrl: process.env.ORACLE_GAMMA_URL || 'https://gamma-api.polymarket.com',
    clobUrl: process.env.ORACLE_CLOB_URL || 'https://clob.polymarket.com',

    // --- Universe ---
    categories: list('ORACLE_CATEGORIES', DEFAULT_CATEGORIES) as Category[],
    /** how many markets to pull from Gamma before bucketing by category */
    scanLimit: num('ORACLE_SCAN_LIMIT', 200),
    /** how many markets per category to deep-inspect (fetch book + signal) */
    perCategory: num('ORACLE_PER_CATEGORY', 6),

    // --- Bankroll (virtual) ---
    startingBankroll: num('ORACLE_BANKROLL', 1000),

    // --- Loop ---
    pollSeconds: num('ORACLE_POLL_SECONDS', 60),

    // --- Costs ---
    /** taker fee in basis points applied to notional; book slippage is modelled separately */
    feeBps: num('ORACLE_FEE_BPS', 0),

    // --- Liquidity / tradeability filters ---
    minLiquidity: num('ORACLE_MIN_LIQUIDITY', 5000),
    minVolume24h: num('ORACLE_MIN_VOLUME_24H', 2000),
    maxSpreadPct: num('ORACLE_MAX_SPREAD_PCT', 6), // % of mid
    minPrice: num('ORACLE_MIN_PRICE', 0.05),
    maxPrice: num('ORACLE_MAX_PRICE', 0.95),
    /** don't enter if the market resolves sooner than this many hours */
    minHoursToEnd: num('ORACLE_MIN_HOURS', 2),

    // --- Edge / sizing ---
    /** require an independent signal at least this confident to auto-trade */
    minConfidence: num('ORACLE_MIN_CONFIDENCE', 0.55),
    /** require (signalProb - askPrice) at least this large to open */
    minEdge: num('ORACLE_MIN_EDGE', 0.08),
    /** fraction of full-Kelly to actually bet (0.25 = quarter Kelly) */
    kellyFraction: num('ORACLE_KELLY_FRACTION', 0.25),
    /** hard cap on a single position, USDC */
    maxPositionUsdt: num('ORACLE_MAX_POSITION', 60),
    /** never let total open cost basis exceed this fraction of bankroll */
    maxExposureFraction: num('ORACLE_MAX_EXPOSURE', 0.6),
    maxConcurrentPositions: num('ORACLE_MAX_POSITIONS', 12),

    // --- Exits ---
    /** take profit when an outcome's bid has risen this much above entry (price units) */
    takeProfitDelta: num('ORACLE_TP_DELTA', 0.18),
    /** stop out when the bid has fallen this much below entry (price units) */
    stopLossDelta: num('ORACLE_SL_DELTA', 0.18),
    /** close anything still open within this many hours of resolution */
    closeBeforeEndHours: num('ORACLE_CLOSE_BEFORE_END', 6),

    // --- Safety ---
    maxTradesPerDay: num('ORACLE_MAX_TRADES_PER_DAY', 30),
    dailyMaxLossPct: num('ORACLE_DAILY_MAX_LOSS_PCT', 8),
} as const;
