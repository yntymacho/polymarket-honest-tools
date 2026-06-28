/**
 * Standalone pump.fun anchor-event decoder, shared by wallet.ts (on-chain
 * backfill of a single address). The live collector has its own inlined
 * copy; this module mirrors the TradeEvent path plus the program-frame
 * attribution needed when decoding raw transaction logs.
 */
const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

// sha256("event:TradeEvent")[0..8]
const DISC_TRADE = Buffer.from([189, 219, 127, 211, 78, 230, 97, 238]);

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_ZERO = BigInt(0);
const B58_BASE = BigInt(58);
function base58(buf: Buffer): string {
    let n = BigInt('0x' + buf.toString('hex'));
    let out = '';
    while (n > B58_ZERO) {
        out = B58[Number(n % B58_BASE)] + out;
        n /= B58_BASE;
    }
    for (let i = 0; i < buf.length && buf[i] === 0; i++) out = '1' + out;
    return out;
}

export interface PumpTrade {
    t: number; // ms (on-chain block time)
    e: 'b' | 's';
    m: string; // mint
    w: string; // user
    sol: number;
    tok: number;
    mc: number;
}

function decodeTrade(b64: string): Omit<PumpTrade, 't'> | null {
    let b: Buffer;
    try {
        b = Buffer.from(b64, 'base64');
    } catch {
        return null;
    }
    if (b.length < 8 + 32 + 8 + 8 + 1 + 32 + 8 + 16) return null;
    if (!b.subarray(0, 8).equals(DISC_TRADE)) return null;
    let o = 8;
    const mint = base58(b.subarray(o, o + 32));
    o += 32;
    const sol = Number(b.readBigUInt64LE(o)) / 1e9;
    o += 8;
    const tok = Number(b.readBigUInt64LE(o)) / 1e6;
    o += 8;
    const isBuy = b[o] === 1;
    o += 1;
    const user = base58(b.subarray(o, o + 32));
    o += 32 + 8; // skip user + timestamp (we use block time from the tx)
    const vSol = Number(b.readBigUInt64LE(o)) / 1e9;
    o += 8;
    const vTok = Number(b.readBigUInt64LE(o)) / 1e6;
    if (!(sol > 0) || !(vSol > 0) || !(tok > 0)) return null; // USDC-paired / artifact
    return { e: isBuy ? 'b' : 's', m: mint, w: user, sol, tok, mc: vTok > 0 ? (vSol / vTok) * 1e9 : 0 };
}

/**
 * Extract pump.fun trades from a transaction's log messages, attributing
 * each "Program data:" line to the program whose invocation frame it sits
 * in (anchor discriminators collide across programs). blockTimeMs is the
 * tx block time used for every trade in this tx.
 */
export function extractPumpTrades(logs: string[], blockTimeMs: number): PumpTrade[] {
    const RE_INVOKE = /^Program (\w{32,44}) invoke \[\d+\]$/;
    const RE_END = /^Program \w{32,44} (success$|failed)/;
    const stack: string[] = [];
    const out: PumpTrade[] = [];
    for (const line of logs) {
        if (typeof line !== 'string') continue;
        const inv = RE_INVOKE.exec(line);
        if (inv) {
            stack.push(inv[1]);
            continue;
        }
        if (RE_END.test(line)) {
            stack.pop();
            continue;
        }
        if (line.startsWith('Program data: ') && stack[stack.length - 1] === PUMP_PROGRAM) {
            const t = decodeTrade(line.slice(14));
            if (t) out.push({ ...t, t: blockTimeMs });
        }
    }
    return out;
}

export { PUMP_PROGRAM };
