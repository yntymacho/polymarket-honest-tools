import axios from 'axios';

/**
 * Read-only Polymarket data-api + Gamma client for the honest copy-trade
 * validator. All public endpoints, no auth.
 *
 *   data-api.polymarket.com/activity?user=   — a wallet's full event history
 *   data-api.polymarket.com/trades?market=   — recent trades on a market (discovery)
 *   gamma-api.polymarket.com/markets         — market resolution (settlement)
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const http = axios.create({ timeout: 15_000, headers: { 'User-Agent': UA } });

const DATA = 'https://data-api.polymarket.com';
const GAMMA = 'https://gamma-api.polymarket.com';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface CopyTrade {
    ts: number; // seconds
    conditionId: string;
    asset: string; // outcome token id
    outcomeIndex: number;
    outcome: string;
    side: 'BUY' | 'SELL';
    price: number; // the trader's fill price (0..1)
    usdcSize: number;
    title: string;
}

/** Fetch a wallet's TRADE history (newest-first API), returned oldest→newest. */
export const fetchActivity = async (
    user: string,
    maxTrades = 1200
): Promise<CopyTrade[]> => {
    const out: CopyTrade[] = [];
    const pageSize = 100;
    for (let offset = 0; out.length < maxTrades; offset += pageSize) {
        let rows: Record<string, unknown>[] = [];
        try {
            const { data } = await http.get(`${DATA}/activity`, {
                params: { user, type: 'TRADE', limit: pageSize, offset },
            });
            rows = Array.isArray(data) ? data : [];
        } catch {
            break;
        }
        if (rows.length === 0) break;
        for (const r of rows) {
            if (r.type !== 'TRADE') continue;
            const price = Number(r.price);
            const usdcSize = Number(r.usdcSize);
            if (!isFinite(price) || !isFinite(usdcSize) || usdcSize <= 0) continue;
            out.push({
                ts: Number(r.timestamp),
                conditionId: String(r.conditionId || ''),
                asset: String(r.asset || ''),
                outcomeIndex: Number(r.outcomeIndex ?? 0),
                outcome: String(r.outcome || ''),
                side: r.side === 'SELL' ? 'SELL' : 'BUY',
                price,
                usdcSize,
                title: String(r.title || r.slug || ''),
            });
        }
        if (rows.length < pageSize) break;
        await sleep(120); // be gentle on the API
    }
    return out.sort((a, b) => a.ts - b.ts);
};

/** Current self-reported portfolio value of a wallet (USDC). */
export const fetchValue = async (user: string): Promise<number | null> => {
    try {
        const { data } = await http.get(`${DATA}/value`, { params: { user } });
        const v = Array.isArray(data) ? data[0]?.value : data?.value;
        return isFinite(Number(v)) ? Number(v) : null;
    } catch {
        return null;
    }
};

/** Recent trader wallets on a market — the discovery source. */
export const fetchMarketTraders = async (
    conditionId: string,
    limit = 200
): Promise<string[]> => {
    try {
        const { data } = await http.get(`${DATA}/trades`, {
            params: { market: conditionId, limit },
        });
        const rows: Record<string, unknown>[] = Array.isArray(data) ? data : [];
        return rows.map((r) => String(r.proxyWallet || '').toLowerCase()).filter(Boolean);
    } catch {
        return [];
    }
};

/** Top active markets (by 24h volume) → conditionIds, for discovery. */
export const fetchTopMarketConditionIds = async (limit = 30): Promise<string[]> => {
    try {
        const { data } = await http.get(`${GAMMA}/markets`, {
            params: {
                active: true,
                closed: false,
                archived: false,
                limit,
                order: 'volume24hr',
                ascending: false,
            },
        });
        const rows: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
        return rows.map((m) => String(m.conditionId || '')).filter(Boolean);
    } catch {
        return [];
    }
};

export interface Resolution {
    closed: boolean;
    /** per-outcome resolved/current price 0..1 (index aligned to outcomeIndex) */
    prices: number[];
    /** winning outcome index if decisively resolved, else null */
    winner: number | null;
}

const resCache = new Map<string, Resolution>();

/** Market resolution / current prices by conditionId (cached). */
export const fetchResolution = async (conditionId: string): Promise<Resolution | null> => {
    if (resCache.has(conditionId)) return resCache.get(conditionId)!;
    try {
        const { data } = await http.get(`${GAMMA}/markets`, {
            params: { condition_ids: conditionId },
        });
        const rows: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
        const m = rows[0];
        if (!m) return null;
        let prices: number[] = [];
        try {
            const raw = m.outcomePrices;
            const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
            prices = Array.isArray(arr) ? arr.map((x: string) => parseFloat(x)) : [];
        } catch {
            prices = [];
        }
        const closed = Boolean(m.closed);
        let winner: number | null = null;
        if (closed && prices.length) {
            const top = Math.max(...prices);
            if (top >= 0.99) winner = prices.indexOf(top);
        }
        const r: Resolution = { closed, prices, winner };
        resCache.set(conditionId, r);
        return r;
    } catch {
        return null;
    }
};
