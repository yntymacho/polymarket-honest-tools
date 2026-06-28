/**
 * pump.fun trade collector (on-chain firehose).
 * Subscribes to the pump.fun bonding-curve program via Solana RPC
 * logsSubscribe and decodes anchor events (CreateEvent / TradeEvent /
 * CompleteEvent) straight from transaction logs. Captures EVERY pump.fun
 * SOL-paired trade — no API key required. Records JSONL into
 * data/pumpfun/trades-YYYY-MM-DD.jsonl; rank wallets with analyze.ts.
 *
 * Default RPC is a free public node; set SOLANA_WS_URL to your own
 * (Helius/QuickNode free tier) if the public one throttles. Ctrl+C to stop.
 */
import fs from 'fs';
import path from 'path';

const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const RPC_URLS = [
    process.env.SOLANA_WS_URL || '',
    'wss://solana-rpc.publicnode.com',
    'wss://api.mainnet-beta.solana.com',
].filter(Boolean);
const DATA_DIR = path.join(process.cwd(), 'data', 'pumpfun');
const WATCHDOG_SEC = 90;
const SEEN_SIGS_CAP = 20000;

// anchor event discriminators: sha256("event:<Name>")[0..8]
const DISC_TRADE = Buffer.from([189, 219, 127, 211, 78, 230, 97, 238]);
const DISC_CREATE = Buffer.from([27, 114, 169, 77, 222, 235, 99, 118]);
const DISC_COMPLETE = Buffer.from([95, 114, 97, 156, 212, 46, 152, 8]);

const WSImpl: typeof globalThis extends { WebSocket: infer T } ? T : any = (globalThis as any)
    .WebSocket;

// ---- base58 (pubkey encoding, no deps) ----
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

// ---- JSONL writer: daily rotation keyed on the local clock (forward-only) ----
let stream: fs.WriteStream | null = null;
let streamDay = '';
let shuttingDown = false;
let written = 0;
let trades = 0;
let creates = 0;
let nonSolSkipped = 0; // USDC-paired curves: legacy sol fields are zeroed
let dupSkipped = 0;
let truncatedLogs = 0;

function write(rec: Record<string, unknown>): void {
    if (shuttingDown) return;
    const day = new Date().toISOString().slice(0, 10);
    if (!stream || day !== streamDay) {
        if (stream) stream.end();
        fs.mkdirSync(DATA_DIR, { recursive: true });
        streamDay = day;
        const s = fs.createWriteStream(path.join(DATA_DIR, `trades-${day}.jsonl`), { flags: 'a' });
        s.on('error', (e) => {
            console.error(`[${new Date().toLocaleTimeString()}] ошибка записи файла:`, e.message);
            if (stream === s) stream = null; // re-create on next write
        });
        stream = s;
    }
    stream.write(JSON.stringify(rec) + '\n');
    written++;
}

// ---- event decoding ----
interface Rec {
    t: number;
    e: 'b' | 's' | 'c' | 'm';
    m: string;
    w?: string;
    sol?: number;
    tok?: number;
    mc?: number;
    sym?: string;
}

function readPubkey(b: Buffer, o: number): string {
    return base58(b.subarray(o, o + 32));
}
function readU64(b: Buffer, o: number): number {
    return Number(b.readBigUInt64LE(o));
}

function decodeEvent(b64: string): Rec | null {
    let b: Buffer;
    try {
        b = Buffer.from(b64, 'base64');
    } catch {
        return null;
    }
    if (b.length < 8) return null;
    const disc = b.subarray(0, 8);

    if (disc.equals(DISC_TRADE)) {
        // mint(32) solAmount(u64) tokenAmount(u64) isBuy(u8) user(32) timestamp(i64) vSol(u64) vTok(u64)
        if (b.length < 8 + 32 + 8 + 8 + 1 + 32 + 8 + 16) return null;
        let o = 8;
        const mint = readPubkey(b, o);
        o += 32;
        const sol = readU64(b, o) / 1e9;
        o += 8;
        const tok = readU64(b, o) / 1e6;
        o += 8;
        const isBuy = b[o] === 1;
        o += 1;
        const user = readPubkey(b, o);
        o += 32;
        let ts = Number(b.readBigInt64LE(o)) * 1000;
        o += 8;
        const vSol = readU64(b, o) / 1e9;
        o += 8;
        const vTok = readU64(b, o) / 1e6;
        // USDC-paired curves zero the legacy SOL fields — not comparable, skip
        if (!(sol > 0) || !(vSol > 0) || !(tok > 0)) {
            nonSolSkipped++;
            return null;
        }
        const now = Date.now();
        if (!(ts > 1.4e12) || ts > now + 600000) ts = now; // sanity: untrusted i64
        const mc = vTok > 0 ? (vSol / vTok) * 1e9 : 0; // 1B supply
        return { t: ts, e: isBuy ? 'b' : 's', m: mint, w: user, sol, tok, mc };
    }
    if (disc.equals(DISC_CREATE)) {
        // name(str) symbol(str) uri(str) mint(32) bondingCurve(32) user(32)
        try {
            let o = 8;
            const nameLen = b.readUInt32LE(o);
            o += 4 + nameLen;
            const symLen = b.readUInt32LE(o);
            const sym = b.subarray(o + 4, o + 4 + symLen).toString('utf8');
            o += 4 + symLen;
            const uriLen = b.readUInt32LE(o);
            o += 4 + uriLen;
            const mint = readPubkey(b, o);
            o += 64; // skip bondingCurve
            const creator = readPubkey(b, o);
            return { t: 0, e: 'c', m: mint, w: creator, sym }; // t backfilled from same-tx trade
        } catch {
            return null;
        }
    }
    if (disc.equals(DISC_COMPLETE)) {
        // user(32) mint(32) ...
        if (b.length < 8 + 64) return null;
        return { t: Date.now(), e: 'm', m: readPubkey(b, 40) };
    }
    return null;
}

// ---- per-transaction handling: program-stack attribution + signature dedup ----
const seenSigs = new Set<string>();
const seenQueue: string[] = [];
const RE_INVOKE = /^Program (\w{32,44}) invoke \[\d+\]$/;
const RE_END = /^Program (\w{32,44}) (success$|failed)/;

function handleTx(v: { signature?: string; err?: unknown; logs?: string[] }): void {
    if (v.err) return;
    const sig = v.signature;
    if (sig) {
        if (seenSigs.has(sig)) {
            dupSkipped++;
            return;
        }
        seenSigs.add(sig);
        seenQueue.push(sig);
        if (seenQueue.length > SEEN_SIGS_CAP) seenSigs.delete(seenQueue.shift() as string);
    }
    const stack: string[] = [];
    const events: Rec[] = [];
    for (const line of v.logs || []) {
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
        if (line === 'Log truncated') {
            truncatedLogs++;
            continue;
        }
        // only decode events emitted inside the pump.fun program frame:
        // anchor discriminators are name-only and collide across programs
        if (line.startsWith('Program data: ') && stack[stack.length - 1] === PUMP_PROGRAM) {
            const ev = decodeEvent(line.slice(14));
            if (ev) events.push(ev);
        }
    }
    if (!events.length) return;
    // creates carry no on-chain timestamp — borrow it from a same-tx trade (dev buy)
    let minTradeTs = 0;
    for (const ev of events) {
        if ((ev.e === 'b' || ev.e === 's') && (minTradeTs === 0 || ev.t < minTradeTs)) {
            minTradeTs = ev.t;
        }
    }
    for (const ev of events) {
        if (ev.e === 'c') ev.t = minTradeTs || Date.now();
        if (ev.e === 'b' || ev.e === 's') trades++;
        if (ev.e === 'c') creates++;
        write(ev as unknown as Record<string, unknown>);
    }
}

// ---- websocket with crash-proof reconnect ----
let ws: InstanceType<typeof WSImpl> | null = null;
let lastMsgAt = Date.now();
let connectStartedAt = Date.now();
let backoffMs = 1000;
let rpcIdx = 0;
let connects = 0;
let reconnectPending = false;

function scheduleReconnect(reason: string): void {
    if (shuttingDown || reconnectPending) return;
    reconnectPending = true;
    rpcIdx++;
    console.log(
        `[${new Date().toLocaleTimeString()}] ${reason} — реконнект через ${backoffMs / 1000}с`
    );
    setTimeout(() => {
        reconnectPending = false;
        connect();
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30000);
}

function connect(): void {
    if (shuttingDown) return;
    if (!WSImpl) {
        console.error('Нужен Node >= 21 (встроенный WebSocket). Сейчас:', process.version);
        process.exit(1);
    }
    const url = RPC_URLS[rpcIdx % RPC_URLS.length];
    connects++;
    connectStartedAt = Date.now();
    console.log(`[${new Date().toLocaleTimeString()}] подключаюсь к ${url} (#${connects})`);
    const prev = ws;
    const sock = new WSImpl(url);
    ws = sock;
    if (prev) {
        try {
            prev.onclose = null;
            prev.onerror = null;
            prev.onmessage = null;
            prev.close();
        } catch {
            /* noop */
        }
    }
    sock.onopen = () => {
        if (sock !== ws) return;
        sock.send(
            JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'logsSubscribe',
                params: [{ mentions: [PUMP_PROGRAM] }, { commitment: 'confirmed' }],
            })
        );
    };
    sock.onmessage = (ev: { data: unknown }) => {
        if (sock !== ws) return;
        lastMsgAt = Date.now();
        try {
            const msg = JSON.parse(String(ev.data));
            if (msg.id === 1) {
                if (msg.error) {
                    console.log(`подписка отклонена: ${JSON.stringify(msg.error)}`);
                    scheduleReconnect('нода не даёт logsSubscribe');
                } else {
                    backoffMs = 1000; // reset only on confirmed subscription
                    console.log(
                        `[${new Date().toLocaleTimeString()}] подписка активна (id ${msg.result})`
                    );
                }
                return;
            }
            const v = msg?.params?.result?.value;
            if (v) handleTx(v);
        } catch (e) {
            // one bad message must never kill days of collection
            console.error('ошибка обработки сообщения:', (e as Error).message);
        }
    };
    // undici fires only 'error' (never 'close') on pre-establishment failures —
    // both handlers must schedule the reconnect
    sock.onclose = () => {
        if (sock !== ws) return;
        scheduleReconnect('соединение закрыто');
    };
    sock.onerror = () => {
        if (sock !== ws) return;
        scheduleReconnect('ошибка соединения');
    };
}

setInterval(() => {
    try {
        if (Date.now() - Math.max(lastMsgAt, connectStartedAt) > WATCHDOG_SEC * 1000) {
            scheduleReconnect(`тишина > ${WATCHDOG_SEC}с`);
        }
        const extras: string[] = [];
        if (nonSolSkipped) extras.push(`USDC-пар пропущено: ${nonSolSkipped.toLocaleString()}`);
        if (dupSkipped) extras.push(`дублей: ${dupSkipped.toLocaleString()}`);
        if (truncatedLogs) extras.push(`обрезанных логов: ${truncatedLogs.toLocaleString()}`);
        console.log(
            `[${new Date().toLocaleTimeString()}] записано: ${written.toLocaleString()} (сделок: ${trades.toLocaleString()}, токенов: ${creates.toLocaleString()})` +
                ` | файл: ${streamDay ? `trades-${streamDay}.jsonl` : '(ещё нет данных)'}` +
                (extras.length ? ` | ${extras.join(', ')}` : '')
        );
    } catch (e) {
        console.error('ошибка статуса:', (e as Error).message);
    }
}, 60000);

process.on('SIGINT', () => {
    shuttingDown = true;
    console.log(`\nстоп. всего записано событий: ${written.toLocaleString()}`);
    try {
        if (ws) ws.close();
    } catch {
        /* noop */
    }
    if (stream) {
        stream.end(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
    } else {
        process.exit(0);
    }
});

console.log('Коллектор pump.fun: слушаю все сделки программы бондинг-кривых он-чейн...');
console.log(`Данные: ${DATA_DIR}\\trades-YYYY-MM-DD.jsonl  (Ctrl+C — остановить)`);
connect();
