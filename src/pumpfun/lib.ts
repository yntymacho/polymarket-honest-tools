/**
 * Shared logic for the pump.fun wallet scanner: JSONL loading, position
 * reconstruction (cycle-split), wallet aggregation and ranking metrics.
 * Used by analyze.ts (ranking CLI) and validate.ts (persistence test +
 * delayed-copy simulation).
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';

export const DATA_DIR = path.join(process.cwd(), 'data', 'pumpfun');
export const SNIPE_MS = 2500; // buy within this of token creation = sniper (not copyable)
export const DUST_SHARE = 0.05; // position closed when <5% of bought tokens remain
export const TAINT_TOL = 1.0001; // amounts are exact u64-derived — above this is a transfer

// ---- CLI helpers ----
export function arg(name: string, def: string): string {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return def;
    const v = process.argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
        console.error(`нет значения у флага --${name}`);
        process.exit(1);
    }
    return v;
}
export function numArg(name: string, def: number): number {
    const raw = arg(name, String(def));
    const n = Number(raw);
    if (!Number.isFinite(n)) {
        console.error(`некорректное значение --${name}: ${raw}`);
        process.exit(1);
    }
    return n;
}
export const has = (name: string): boolean => process.argv.includes(`--${name}`);

export function inputFiles(valueFlags: Set<string>): string[] {
    const argv = process.argv.slice(2);
    const extra: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) {
            if (valueFlags.has(argv[i].slice(2))) i++; // skip the flag's value
            continue;
        }
        if (argv[i].endsWith('.jsonl')) extra.push(argv[i]);
    }
    if (extra.length) return extra;
    if (!fs.existsSync(DATA_DIR)) return [];
    return fs
        .readdirSync(DATA_DIR)
        .filter((f) => f.startsWith('trades-') && f.endsWith('.jsonl'))
        .map((f) => path.join(DATA_DIR, f))
        .sort();
}

// ---- position reconstruction ----
export interface Cycle {
    pnl: number;
    hold: number; // seconds, 0-length holds included (same-second flips)
    sniped: boolean;
    buySol: number;
}

export interface Pos {
    buySol: number;
    buyTok: number;
    sellSol: number;
    sellTok: number;
    firstBuyT: number;
    lastSellT: number;
    sniped: boolean;
    tainted: boolean; // sold more than bought -> tokens came from a transfer
    cycles: Cycle[]; // completed buy->full-exit round-trips
}

export interface TokenInfo {
    createdAt: number;
    creator: string;
}

export interface TradeRec {
    t: number;
    e: string;
    m: string;
    w: string;
    sol: number;
    tok: number;
    mc?: number;
    sym?: string;
}

export interface State {
    from: number;
    to: number;
    tokens: Map<string, TokenInfo>;
    lastPrice: Map<string, number>; // sol per token, as of `to`
    positions: Map<string, Pos>; // "wallet|mint"
    events: number;
    tMin: number;
    tMax: number;
}

export function newState(from = 0, to = Infinity): State {
    return {
        from,
        to,
        tokens: new Map(),
        lastPrice: new Map(),
        positions: new Map(),
        events: 0,
        tMin: Infinity,
        tMax: 0,
    };
}

function getPos(st: State, key: string): Pos {
    let p = st.positions.get(key);
    if (!p) {
        p = {
            buySol: 0,
            buyTok: 0,
            sellSol: 0,
            sellTok: 0,
            firstBuyT: 0,
            lastSellT: 0,
            sniped: false,
            tainted: false,
            cycles: [],
        };
        st.positions.set(key, p);
    }
    return p;
}

export function isClosed(p: Pos): boolean {
    return p.buyTok > 0 && p.sellTok > 0 && p.buyTok - p.sellTok <= p.buyTok * DUST_SHARE;
}

export function flushCycle(p: Pos): void {
    p.cycles.push({
        pnl: p.sellSol - p.buySol,
        hold: p.lastSellT >= p.firstBuyT ? (p.lastSellT - p.firstBuyT) / 1000 : 0,
        sniped: p.sniped,
        buySol: p.buySol,
    });
    // carry leftover dust (cost already charged) so re-entries don't false-taint
    p.buyTok = Math.max(0, p.buyTok - p.sellTok);
    p.buySol = 0;
    p.sellSol = 0;
    p.sellTok = 0;
    p.firstBuyT = 0;
    p.lastSellT = 0;
    p.sniped = false;
}

/**
 * One streaming pass over the JSONL files, routing each record into every
 * state whose [from, to) window matches. Token creation info and the
 * creation-time anchor are global facts and update all states; lastPrice
 * updates for any trade before the state's `to`.
 */
export async function loadFiles(
    files: string[],
    states: State[],
    each?: (r: TradeRec) => void
): Promise<void> {
    for (const file of files) {
        const rl = readline.createInterface({
            input: fs.createReadStream(file),
            crlfDelay: Infinity,
        });
        for await (const line of rl) {
            if (!line) continue;
            let r: any;
            try {
                r = JSON.parse(line);
            } catch {
                continue;
            }
            if (r.e === 'c' && r.m) {
                for (const st of states) {
                    const prev = st.tokens.get(r.m);
                    if (!prev || r.t < prev.createdAt) {
                        st.tokens.set(r.m, { createdAt: r.t, creator: r.w || '' });
                    }
                }
                continue;
            }
            if (r.e !== 'b' && r.e !== 's') continue;
            if (!(r.tok > 0) || !(r.sol > 0)) continue; // zero-amount artifacts / old USDC rows
            if (each) each(r);
            for (const st of states) {
                if (r.t < st.to) st.lastPrice.set(r.m, r.sol / r.tok);
                // anchor creation time to earliest on-chain trade time (create
                // records are wall-clock-stamped when no dev buy shared the tx)
                const info = st.tokens.get(r.m);
                if (info && r.t < info.createdAt) info.createdAt = r.t;
                if (r.t < st.from || r.t >= st.to) continue;
                st.events++;
                if (r.t < st.tMin) st.tMin = r.t;
                if (r.t > st.tMax) st.tMax = r.t;

                const p = getPos(st, r.w + '|' + r.m);
                if (r.e === 'b') {
                    if (isClosed(p)) flushCycle(p); // re-entry starts a new cycle
                    if (p.firstBuyT === 0) {
                        p.firstBuyT = r.t;
                        if (info && r.t - info.createdAt < SNIPE_MS) p.sniped = true;
                    }
                    p.buySol += r.sol;
                    p.buyTok += r.tok;
                } else {
                    p.sellSol += r.sol;
                    p.sellTok += r.tok;
                    p.lastSellT = r.t;
                    if (p.sellTok > p.buyTok * TAINT_TOL) p.tainted = true;
                }
            }
        }
    }
}

// ---- wallet aggregation ----
export interface Agg {
    closed: number;
    wins: number;
    realizedClosed: number;
    openPnl: number; // partial realizations + mark-to-market of open positions
    grossWin: number;
    grossLoss: number;
    buySolSum: number;
    entries: number;
    nTokens: number;
    snipedClosed: number;
    devPos: number;
    taintPos: number;
    holds: number[];
}

export interface AggregateResult {
    wallets: Map<string, Agg>;
    devSkipped: number;
    taintSkipped: number;
}

export function aggregate(st: State): AggregateResult {
    const wallets = new Map<string, Agg>();
    let devSkipped = 0;
    let taintSkipped = 0;

    for (const [key, p] of st.positions) {
        if (isClosed(p)) flushCycle(p); // final flush of the last round-trip
        const sep = key.indexOf('|');
        const w = key.slice(0, sep);
        const m = key.slice(sep + 1);
        if (!p.cycles.length && !(p.buyTok > 0)) continue;

        let agg = wallets.get(w);
        if (!agg) {
            agg = {
                closed: 0,
                wins: 0,
                realizedClosed: 0,
                openPnl: 0,
                grossWin: 0,
                grossLoss: 0,
                buySolSum: 0,
                entries: 0,
                nTokens: 0,
                snipedClosed: 0,
                devPos: 0,
                taintPos: 0,
                holds: [],
            };
            wallets.set(w, agg);
        }
        const info = st.tokens.get(m);
        if (info && info.creator === w) {
            agg.devPos++;
            devSkipped++;
            continue; // dev trading own token — insider, not copyable
        }
        if (p.tainted) {
            agg.taintPos++;
            taintSkipped++;
            continue; // tokens arrived via transfer (bundler pattern)
        }
        agg.nTokens++;
        for (const c of p.cycles) {
            agg.closed++;
            agg.realizedClosed += c.pnl;
            agg.buySolSum += c.buySol;
            agg.entries++;
            if (c.pnl > 0) {
                agg.wins++;
                agg.grossWin += c.pnl;
            } else {
                agg.grossLoss += -c.pnl;
            }
            if (c.sniped) agg.snipedClosed++;
            agg.holds.push(c.hold);
        }
        if (p.buyTok > 0 && p.buySol > 0) {
            // open remainder: realized part + mark-to-market estimate
            agg.entries++;
            agg.buySolSum += p.buySol;
            const avgCost = p.buySol / p.buyTok;
            const remaining = p.buyTok - p.sellTok;
            const lp = st.lastPrice.get(m) || 0;
            agg.openPnl += p.sellSol - avgCost * p.sellTok + remaining * (lp - avgCost);
        }
    }
    return { wallets, devSkipped, taintSkipped };
}

// ---- metrics / rows ----
export interface Row {
    wallet: string;
    closed: number;
    wins: number;
    winrate: number;
    wilson: number;
    realized: number;
    openPnl: number;
    pf: number;
    exp: number;
    avgBuy: number;
    medHold: number;
    nTokens: number;
    sniperShare: number;
    devPos: number;
}

export function aggToRow(w: string, a: Agg): Row {
    const winrate = a.closed > 0 ? a.wins / a.closed : 0;
    return {
        wallet: w,
        closed: a.closed,
        wins: a.wins,
        winrate,
        wilson: wilsonLB(winrate, a.closed),
        realized: a.realizedClosed,
        openPnl: a.openPnl,
        pf: a.grossLoss > 0 ? a.grossWin / a.grossLoss : a.grossWin > 0 ? Infinity : 0,
        exp: a.closed > 0 ? a.realizedClosed / a.closed : 0,
        avgBuy: a.entries > 0 ? a.buySolSum / a.entries : 0,
        medHold: median(a.holds),
        nTokens: a.nTokens,
        sniperShare: a.closed > 0 ? a.snipedClosed / a.closed : 0,
        devPos: a.devPos,
    };
}

export interface Filters {
    minClosed: number;
    minTokens: number;
    minAvgBuy: number;
    minHoldSec: number;
    includeSnipers: boolean;
}

export function passesFilters(r: Row, f: Filters): boolean {
    if (r.closed < f.minClosed || r.nTokens < f.minTokens) return false;
    if (r.avgBuy < f.minAvgBuy) return false;
    if (r.medHold < f.minHoldSec) return false;
    if (!f.includeSnipers && r.sniperShare > 0.5) return false;
    return true;
}

export function wilsonLB(p: number, n: number, z = 1.96): number {
    if (n === 0) return 0;
    const z2 = z * z;
    const denom = 1 + z2 / n;
    const centre = p + z2 / (2 * n);
    const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
    return Math.max(0, (centre - margin) / denom);
}

export function median(xs: number[]): number {
    if (!xs.length) return 0;
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function spearman(xs: number[], ys: number[]): number {
    const n = xs.length;
    if (n < 3 || ys.length !== n) return NaN;
    const rank = (vs: number[]): number[] => {
        const idx = vs.map((v, i) => [v, i] as [number, number]).sort((a, b) => a[0] - b[0]);
        const out = new Array<number>(n);
        let i = 0;
        while (i < n) {
            let j = i;
            while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
            const avg = (i + j) / 2 + 1; // average rank for ties
            for (let k = i; k <= j; k++) out[idx[k][1]] = avg;
            i = j + 1;
        }
        return out;
    };
    const rx = rank(xs);
    const ry = rank(ys);
    const mean = (n + 1) / 2;
    let num = 0;
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < n; i++) {
        const a = rx[i] - mean;
        const b = ry[i] - mean;
        num += a * b;
        dx += a * a;
        dy += b * b;
    }
    return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : NaN;
}
