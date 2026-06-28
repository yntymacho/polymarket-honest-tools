/**
 * Shared types for the Oracle Cockpit — a Claude-in-the-loop DEMO trading
 * cockpit for Polymarket prediction markets. You can trade predictions on
 * anything Polymarket lists: crypto, weather, politics, stocks, sports, econ.
 *
 * Everything here is paper-only. There is deliberately no live-order path:
 * fills are simulated by walking the *real* CLOB order book, so slippage and
 * liquidity behave like the live market, but no money ever moves.
 */

export type Category =
    | 'crypto'
    | 'weather'
    | 'politics'
    | 'economy'
    | 'stocks'
    | 'sports'
    | 'other';

/** One outcome (token) of a market — e.g. "Yes" / "Mirra Andreeva". */
export interface Outcome {
    index: number;
    name: string;
    tokenId: string;
    /** Last Gamma price for this outcome, 0..1 (implied probability). */
    price: number;
}

/** A Polymarket market normalised from the Gamma API. */
export interface OracleMarket {
    id: string;
    conditionId: string;
    slug: string;
    question: string;
    description: string;
    category: Category;
    outcomes: Outcome[];
    endDate: string | null;
    /** Hours until resolution (negative if past endDate). */
    hoursToEnd: number | null;
    liquidity: number;
    volume24hr: number;
    enableOrderBook: boolean;
    acceptingOrders: boolean;
    restricted: boolean;
    closed: boolean;
    tickSize: number;
    minOrderSize: number;
    url: string;
}

export interface BookLevel {
    price: number;
    size: number;
}

/** A CLOB order book for a single outcome token (sorted: bids desc, asks asc). */
export interface OrderBook {
    tokenId: string;
    bids: BookLevel[];
    asks: BookLevel[];
    bestBid: number | null;
    bestAsk: number | null;
    mid: number | null;
    spreadPct: number | null;
}

/** Result of simulating a market order against a real book. */
export interface Fill {
    /** shares actually filled */
    shares: number;
    /** average price paid/received per share */
    avgPrice: number;
    /** USDC notional moved (cost for buys, proceeds for sells), excl. fee */
    notional: number;
    /** fee charged in USDC */
    fee: number;
    /** slippage vs. best price, in price units */
    slippage: number;
    /** true if the book was too thin to fill the full requested size */
    partial: boolean;
}

/**
 * An independent probability estimate for one outcome, produced from FREE
 * external data (CoinGecko, open-meteo, …) — the "FinceptTerminal" half of the
 * Frankenstein. Honest about its own confidence so the policy never invents
 * edge it doesn't have.
 */
export interface Signal {
    /** which outcome this estimate is about */
    outcomeIndex: number;
    /** estimated true probability of that outcome, 0..1 */
    prob: number;
    /** how much to trust this estimate, 0..1 */
    confidence: number;
    source: string;
    rationale: string;
}

/** A snapshot row: market + book summary + optional signal + computed edge. */
export interface MarketView {
    market: OracleMarket;
    /** book for the signal's (or outcome 0's) token */
    book: OrderBook | null;
    signal: Signal | null;
    /** edge = signal.prob - ask price of the signalled outcome (>0 = underpriced) */
    edge: number | null;
}

/** A held paper position. id = `${conditionId}:${outcomeIndex}`. */
export interface Position {
    id: string;
    conditionId: string;
    slug: string;
    question: string;
    category: Category;
    outcomeIndex: number;
    outcomeName: string;
    tokenId: string;
    shares: number;
    avgEntry: number;
    costBasis: number;
    /** PnL already realized on earlier partial closes of this same trade */
    realizedSoFar: number;
    openedAt: string;
    endDate: string | null;
}

export interface OracleState {
    startingBankroll: number;
    cash: number;
    positions: Position[];
    realizedPnl: number;
    closedCount: number;
    wins: number;
    losses: number;
    /** day boundary tracking for the daily kill-switch */
    currentDay: string;
    dayStartEquity: number;
    tradesToday: number;
    updatedAt: string;
}

export type Action =
    | { type: 'HOLD'; reason: string }
    | { type: 'OPEN'; outcomeIndex: number; usdt: number; reason: string }
    | { type: 'CLOSE'; reason: string };
