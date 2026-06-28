import axios from 'axios';
import { ORACLE } from './config';
import { BookLevel, OrderBook, Fill } from './types';

/**
 * Read-only Polymarket CLOB client + realistic fill simulation.
 *
 * Fills are simulated by walking the REAL order book level by level, so the
 * average price, slippage and partial-fill behaviour match what a live taker
 * order would actually get. This is what makes the demo trustworthy rather
 * than a fantasy "filled at mid" backtest.
 */

const http = axios.create({ timeout: 12_000 });

const toLevels = (raw: unknown): BookLevel[] => {
    if (!Array.isArray(raw)) return [];
    return raw
        .map((l: { price?: string; size?: string }) => ({
            price: parseFloat(String(l.price)),
            size: parseFloat(String(l.size)),
        }))
        .filter((l) => isFinite(l.price) && isFinite(l.size) && l.size > 0);
};

/** Fetch and normalise the order book for one outcome token. */
export const fetchBook = async (tokenId: string): Promise<OrderBook> => {
    const { data } = await http.get(`${ORACLE.clobUrl}/book`, { params: { token_id: tokenId } });

    // best bid = highest bid price, best ask = lowest ask price.
    const bids = toLevels(data?.bids).sort((a, b) => b.price - a.price);
    const asks = toLevels(data?.asks).sort((a, b) => a.price - b.price);

    const bestBid = bids.length ? bids[0].price : null;
    const bestAsk = asks.length ? asks[0].price : null;
    const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
    const spreadPct =
        bestBid !== null && bestAsk !== null && mid
            ? ((bestAsk - bestBid) / mid) * 100
            : null;

    return { tokenId, bids, asks, bestBid, bestAsk, mid, spreadPct };
};

const fee = (notional: number): number => (notional * ORACLE.feeBps) / 10_000;

/**
 * Simulate BUYING `usdt` worth of an outcome by lifting asks from the bottom
 * up. Returns the realistic average price, slippage and whether the book was
 * too thin to absorb the full size.
 */
export const simulateBuy = (book: OrderBook, usdt: number): Fill => {
    let remaining = usdt;
    let shares = 0;
    let cost = 0;
    for (const lvl of book.asks) {
        if (remaining <= 1e-9) break;
        const levelValue = lvl.price * lvl.size;
        const spend = Math.min(remaining, levelValue);
        const lvlShares = spend / lvl.price;
        shares += lvlShares;
        cost += spend;
        remaining -= spend;
    }
    const avgPrice = shares > 0 ? cost / shares : 0;
    const slippage = book.bestAsk !== null && avgPrice > 0 ? avgPrice - book.bestAsk : 0;
    return {
        shares,
        avgPrice,
        notional: cost,
        fee: fee(cost),
        slippage,
        partial: remaining > 1e-6,
    };
};

/**
 * Simulate SELLING `shares` of an outcome by hitting bids from the top down.
 * Returns realistic proceeds, average price and partial-fill flag.
 */
export const simulateSell = (book: OrderBook, shares: number): Fill => {
    let remaining = shares;
    let filled = 0;
    let proceeds = 0;
    for (const lvl of book.bids) {
        if (remaining <= 1e-9) break;
        const take = Math.min(remaining, lvl.size);
        filled += take;
        proceeds += take * lvl.price;
        remaining -= take;
    }
    const avgPrice = filled > 0 ? proceeds / filled : 0;
    const slippage = book.bestBid !== null && avgPrice > 0 ? book.bestBid - avgPrice : 0;
    return {
        shares: filled,
        avgPrice,
        notional: proceeds,
        fee: fee(proceeds),
        slippage,
        partial: remaining > 1e-6,
    };
};

/** Lightweight midpoint fetch (used for mark-to-market when the full book isn't needed). */
export const fetchMidpoint = async (tokenId: string): Promise<number | null> => {
    try {
        const { data } = await http.get(`${ORACLE.clobUrl}/midpoint`, {
            params: { token_id: tokenId },
        });
        const mid = parseFloat(String(data?.mid));
        return isFinite(mid) ? mid : null;
    } catch {
        return null;
    }
};
