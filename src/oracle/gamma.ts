import axios from 'axios';
import { ORACLE } from './config';
import { Category, OracleMarket, Outcome } from './types';

/**
 * Read-only Polymarket Gamma client. Pulls active markets, normalises the
 * (stringly-typed) Gamma payload into OracleMarket, and buckets each market
 * into a category by keyword so the cockpit can spread attention across
 * crypto / weather / politics / stocks / sports / econ.
 */

const http = axios.create({ timeout: 15_000 });

/** Gamma encodes several array fields as JSON *strings*. Parse defensively. */
const parseJsonArray = (raw: unknown): string[] => {
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw !== 'string') return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
        return [];
    }
};

const CATEGORY_KEYWORDS: Array<{ cat: Category; words: string[] }> = [
    // crypto first — "bitcoin price" should not fall through to stocks
    {
        cat: 'crypto',
        words: [
            'bitcoin', 'btc', 'ethereum', 'eth', 'solana', ' sol ', 'crypto', 'dogecoin',
            'doge', 'xrp', 'ripple', 'cardano', 'binance', 'bnb', 'altcoin', 'memecoin',
            'stablecoin', 'usdt', 'usdc', 'satoshi', 'blockchain', 'token',
        ],
    },
    {
        cat: 'weather',
        words: [
            'temperature', 'weather', 'rain', 'snow', 'hurricane', 'storm', 'degrees',
            'warmest', 'hottest', 'coldest', 'climate', 'wildfire', 'heatwave', 'tornado',
            'el niño', 'la niña', '°c', '°f',
        ],
    },
    {
        cat: 'economy',
        words: [
            'fed ', 'federal reserve', 'interest rate', 'rate cut', 'rate hike', 'cpi',
            'inflation', 'gdp', 'recession', 'unemployment', 'jobs report', 'fomc',
            'jerome powell', 'treasury', 'tariff', 'debt ceiling',
        ],
    },
    {
        cat: 'stocks',
        words: [
            'stock', 's&p', 'sp500', 'nasdaq', 'dow ', 'tesla', 'nvidia', 'apple',
            'microsoft', 'amazon', 'meta ', 'earnings', 'ipo', 'all-time high', 'market cap',
            'shares', '$spx', 'nyse',
        ],
    },
    {
        cat: 'politics',
        words: [
            'election', 'president', 'senate', 'congress', 'trump', 'biden', 'harris',
            'vote', 'nominee', 'government', 'shutdown', 'governor', 'parliament',
            'prime minister', 'cabinet', 'impeach', 'supreme court', 'ballot', 'primary',
            'referendum', 'coup', 'minister', 'chancellor',
        ],
    },
    {
        cat: 'sports',
        words: [
            ' vs ', ' vs. ', 'nba', 'nfl', 'mlb', 'nhl', 'soccer', 'football', 'tennis',
            'match', 'championship', ' cup', 'league', 'garros', 'wimbledon', 'premier',
            'playoffs', 'super bowl', 'world cup', 'ucl', 'f1', 'grand prix', 'olympic',
        ],
    },
];

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Match each keyword as a delimited term so short tickers ("eth", "sol") don't
// fire inside unrelated words (e.g. "n-eth-erlands"). Precompiled once.
const CATEGORY_RES: Array<{ cat: Category; res: RegExp[] }> = CATEGORY_KEYWORDS.map(
    ({ cat, words }) => ({
        cat,
        res: words.map((w) => new RegExp(`(?:^|[^a-z0-9])${escapeRe(w.trim())}(?:[^a-z0-9]|$)`, 'i')),
    })
);

export const categorize = (question: string, slug: string): Category => {
    // Categorise on question + slug only — descriptions are long and noisy and
    // pollute the buckets (they routinely contain words like "token"/"vote").
    const hay = ` ${question} ${slug.replace(/-/g, ' ')} `.toLowerCase();
    for (const { cat, res } of CATEGORY_RES) {
        if (res.some((r) => r.test(hay))) return cat;
    }
    return 'other';
};

const hoursTo = (endDate: string | null): number | null => {
    if (!endDate) return null;
    const t = Date.parse(endDate);
    if (isNaN(t)) return null;
    return (t - Date.now()) / 3_600_000;
};

/** Normalise a raw Gamma market object into OracleMarket (or null if unusable). */
export const normalizeMarket = (m: Record<string, unknown>): OracleMarket | null => {
    const conditionId = String(m.conditionId || '');
    const names = parseJsonArray(m.outcomes);
    const prices = parseJsonArray(m.outcomePrices);
    const tokenIds = parseJsonArray(m.clobTokenIds);
    if (!conditionId || names.length === 0 || tokenIds.length !== names.length) return null;

    const outcomes: Outcome[] = names.map((name, i) => ({
        index: i,
        name,
        tokenId: tokenIds[i],
        price: parseFloat(prices[i] ?? '0') || 0,
    }));

    const endDate = (m.endDate as string) || (m.endDateIso as string) || null;
    const question = String(m.question || '');
    const slug = String(m.slug || '');
    const description = String(m.description || '');

    return {
        id: String(m.id || ''),
        conditionId,
        slug,
        question,
        description,
        category: categorize(question, slug),
        outcomes,
        endDate,
        hoursToEnd: hoursTo(endDate),
        liquidity: Number(m.liquidityNum ?? m.liquidity ?? 0) || 0,
        volume24hr: Number(m.volume24hr ?? 0) || 0,
        enableOrderBook: Boolean(m.enableOrderBook),
        acceptingOrders: Boolean(m.acceptingOrders),
        restricted: Boolean(m.restricted),
        closed: Boolean(m.closed),
        tickSize: Number(m.orderPriceMinTickSize ?? 0.01) || 0.01,
        minOrderSize: Number(m.orderMinSize ?? 5) || 5,
        url: `https://polymarket.com/event/${slug}`,
    };
};

/** Pull the top active markets by 24h volume and normalise them. */
export const fetchActiveMarkets = async (limit = ORACLE.scanLimit): Promise<OracleMarket[]> => {
    const { data } = await http.get(`${ORACLE.gammaUrl}/markets`, {
        params: {
            active: true,
            closed: false,
            archived: false,
            limit,
            order: 'volume24hr',
            ascending: false,
        },
    });
    const raw: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
    const out: OracleMarket[] = [];
    for (const m of raw) {
        const norm = normalizeMarket(m);
        if (norm) out.push(norm);
    }
    return out;
};

/**
 * Pull daily temperature markets. These live under the /events tag (not the
 * top-volume /markets slice fetchActiveMarkets sees), so the autopilot would
 * otherwise never scan them. Markets are embedded in each event.
 */
export const fetchTemperatureMarkets = async (): Promise<OracleMarket[]> => {
    const byCond = new Map<string, OracleMarket>();
    for (const tag of ['daily-temperature', 'highest-temperature']) {
        try {
            const { data } = await http.get(`${ORACLE.gammaUrl}/events`, {
                params: { active: true, closed: false, archived: false, limit: 100, tag_slug: tag },
            });
            const events: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
            for (const e of events) {
                const markets = (e as { markets?: Record<string, unknown>[] }).markets || [];
                for (const raw of markets) {
                    const m = normalizeMarket(raw);
                    if (m && m.conditionId && !byCond.has(m.conditionId)) byCond.set(m.conditionId, m);
                }
            }
        } catch {
            /* ignore a tag fetch failure */
        }
    }
    return [...byCond.values()];
};

/** Re-fetch one market by conditionId — used to detect resolution for settlement. */
export const fetchMarketByCondition = async (
    conditionId: string
): Promise<OracleMarket | null> => {
    const { data } = await http.get(`${ORACLE.gammaUrl}/markets`, {
        params: { condition_ids: conditionId },
    });
    const raw: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
    if (!raw.length) return null;
    return normalizeMarket(raw[0]);
};

/** Fetch one market by its slug (e.g. from a polymarket.com/event/<slug> URL). */
export const fetchMarketBySlug = async (slug: string): Promise<OracleMarket | null> => {
    const { data } = await http.get(`${ORACLE.gammaUrl}/markets`, { params: { slug } });
    const raw: Record<string, unknown>[] = Array.isArray(data) ? data : data?.data || [];
    if (!raw.length) return null;
    return normalizeMarket(raw[0]);
};

/**
 * Settlement price ($/share) for a held outcome once its market has closed, or
 * null if the market is still open. Reads the resolved outcomePrice directly so
 * BOTH decisive 1/0 resolutions AND 50-50/refund resolutions settle correctly
 * (a position must never get stuck open just because nothing hit ~0.99).
 */
export const settlementPriceFor = (m: OracleMarket, outcomeIndex: number): number | null => {
    if (!m.closed) return null;
    const o = m.outcomes[outcomeIndex];
    if (!o) return null;
    return Math.max(0, Math.min(1, o.price));
};
