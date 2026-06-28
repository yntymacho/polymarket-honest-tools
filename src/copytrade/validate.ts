import { CopyTrade, Resolution } from './api';

/**
 * Honest copy simulation for ONE wallet.
 *
 * Strategy modelled: when the trader BUYs an outcome, we buy a FIXED $stake of
 * the same outcome; when they SELL it, we close our position. Crucially:
 *
 *   • We fill at a WORSE price than the trader (slippage haircut) because we
 *     copy AFTER their print — no free lunch at their price.
 *   • Resolved markets settle at the real outcome ($1 / $0 / refund); only
 *     still-open positions are marked at the current mid (clearly separated as
 *     unrealized — the optimistic part).
 *   • Trades are split in time into period A (older) and B (newer). Each
 *     position's PnL is attributed to the period it was OPENED in. This lets us
 *     ask the only question that matters: does copying a trader who looked good
 *     in A still pay in B (out-of-sample)?
 */

export interface CopyConfig {
    stakeUsd: number; // fixed $ per copied BUY
    slippage: number; // price-units haircut applied to every fill (e.g. 0.015)
}

export interface PeriodMetrics {
    invested: number;
    pnl: number; // realized + settled + open-mark
    realizedPnl: number; // realized + settled only (trustworthy)
    nEntries: number;
    nSettled: number;
    nOpen: number;
}

export interface WalletResult {
    wallet: string;
    nTrades: number;
    firstTs: number;
    lastTs: number;
    A: PeriodMetrics;
    B: PeriodMetrics;
    roiA: number; // realized+settled+mark
    roiB: number;
    roiArealized: number;
    roiBrealized: number;
    openMarkShareB: number; // fraction of B's pnl that is still unrealized (caveat)
}

const emptyMetrics = (): PeriodMetrics => ({
    invested: 0,
    pnl: 0,
    realizedPnl: 0,
    nEntries: 0,
    nSettled: 0,
    nOpen: 0,
});

interface Pos {
    conditionId: string;
    outcomeIndex: number;
    shares: number;
    cost: number;
    period: 'A' | 'B';
}

const median = (xs: number[]): number => {
    if (xs.length === 0) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const simulateCopyWallet = async (
    wallet: string,
    trades: CopyTrade[],
    cfg: CopyConfig,
    resolve: (conditionId: string) => Promise<Resolution | null>
): Promise<WalletResult> => {
    const splitTs = median(trades.map((t) => t.ts));
    const A = emptyMetrics();
    const B = emptyMetrics();
    const bucket = (p: 'A' | 'B'): PeriodMetrics => (p === 'A' ? A : B);
    // track open-mark (unrealized) contribution to B separately for the caveat
    let openMarkB = 0;

    const positions = new Map<string, Pos>();

    for (const t of trades) {
        const period: 'A' | 'B' = t.ts <= splitTs ? 'A' : 'B';
        const key = `${t.conditionId}:${t.outcomeIndex}`;

        if (t.side === 'BUY') {
            const myPrice = Math.min(0.99, t.price + cfg.slippage);
            if (myPrice <= 0) continue;
            const cost = cfg.stakeUsd;
            const shares = cost / myPrice;
            const existing = positions.get(key);
            if (existing) {
                existing.shares += shares;
                existing.cost += cost;
            } else {
                positions.set(key, {
                    conditionId: t.conditionId,
                    outcomeIndex: t.outcomeIndex,
                    shares,
                    cost,
                    period,
                });
            }
            const b = bucket(existing ? existing.period : period);
            b.invested += cost;
            b.nEntries += 1;
        } else {
            // SELL → close our copied position in that outcome, if any
            const pos = positions.get(key);
            if (!pos) continue;
            const myPrice = Math.max(0.01, t.price - cfg.slippage);
            const proceeds = pos.shares * myPrice;
            const b = bucket(pos.period);
            b.pnl += proceeds - pos.cost;
            b.realizedPnl += proceeds - pos.cost;
            b.nSettled += 1;
            positions.delete(key);
        }
    }

    // Settle whatever is still held: resolved → $1/$0/refund; open → mark at mid.
    for (const pos of positions.values()) {
        const res = await resolve(pos.conditionId);
        const b = bucket(pos.period);
        let payoutPerShare: number | null = null;
        let isOpenMark = false;
        if (res) {
            if (res.winner !== null) {
                payoutPerShare = pos.outcomeIndex === res.winner ? 1 : 0;
            } else if (res.closed) {
                payoutPerShare = res.prices[pos.outcomeIndex] ?? 0; // refund/residual
            } else if (res.prices[pos.outcomeIndex] !== undefined) {
                payoutPerShare = res.prices[pos.outcomeIndex]; // open → mark at mid
                isOpenMark = true;
            }
        }
        if (payoutPerShare === null) {
            // unknown → mark flat at cost (no PnL), conservative
            payoutPerShare = pos.cost / pos.shares;
            isOpenMark = true;
        }
        const value = pos.shares * Math.max(0, Math.min(1, payoutPerShare));
        const pnl = value - pos.cost;
        b.pnl += pnl;
        if (isOpenMark) {
            b.nOpen += 1;
            if (pos.period === 'B') openMarkB += pnl;
        } else {
            b.realizedPnl += pnl;
            b.nSettled += 1;
        }
    }

    const roi = (m: PeriodMetrics): number => (m.invested > 0 ? (m.pnl / m.invested) * 100 : 0);
    const roiReal = (m: PeriodMetrics): number =>
        m.invested > 0 ? (m.realizedPnl / m.invested) * 100 : 0;

    return {
        wallet,
        nTrades: trades.length,
        firstTs: trades.length ? trades[0].ts : 0,
        lastTs: trades.length ? trades[trades.length - 1].ts : 0,
        A,
        B,
        roiA: roi(A),
        roiB: roi(B),
        roiArealized: roiReal(A),
        roiBrealized: roiReal(B),
        openMarkShareB: B.pnl !== 0 ? Math.abs(openMarkB) / (Math.abs(B.pnl) + 1e-9) : 0,
    };
};

/** Pearson correlation — the cohort-level out-of-sample persistence signal. */
export const pearson = (xs: number[], ys: number[]): number => {
    const n = Math.min(xs.length, ys.length);
    if (n < 3) return NaN;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0;
    let sxx = 0;
    let syy = 0;
    for (let i = 0; i < n; i++) {
        const dx = xs[i] - mx;
        const dy = ys[i] - my;
        sxy += dx * dy;
        sxx += dx * dx;
        syy += dy * dy;
    }
    const d = Math.sqrt(sxx * syy);
    return d > 0 ? sxy / d : NaN;
};
