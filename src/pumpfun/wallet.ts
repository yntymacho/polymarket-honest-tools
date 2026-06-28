/**
 * On-chain pump.fun history for a SINGLE wallet, by address.
 *
 * The scanner only sees wallets that traded inside the live collection
 * window. This tool answers "was THIS address actually good, and is it
 * still?" by backfilling its pump.fun trades straight from Solana RPC:
 * getSignaturesForAddress (paged) -> getTransaction (throttled, retried)
 * -> decode TradeEvents -> reconstruct positions per day.
 *
 * Free public RPCs rate-limit getTransaction and many DON'T serve old
 * slots, so deep history may be partial — the tool reports exactly how
 * many transactions it could and couldn't fetch, and never pretends a
 * gap is "no trades".
 *
 * Usage:
 *   npm run pump:wallet -- <ADDRESS>
 *   npm run pump:wallet -- <ADDRESS> --max-tx 1500 --rps 4
 */
import fs from 'fs';
import path from 'path';
import {
    DATA_DIR,
    State,
    aggToRow,
    aggregate,
    loadFiles,
    newState,
    numArg,
} from './lib';
import { extractPumpTrades, PumpTrade } from './pumpDecode';

const RPCS = [
    process.env.SOLANA_HTTP_URL || '',
    'https://api.mainnet-beta.solana.com',
].filter(Boolean);

const ADDR = process.argv.slice(2).find((a) => !a.startsWith('--') && a.length >= 32 && a.length <= 44);
const MAX_TX = numArg('max-tx', 1500);
const RPS = numArg('rps', 5); // getTransaction requests per second (throttle)

let rpcIdx = 0;
let calls = 0;
let rateLimitHits = 0;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function rpc(method: string, params: unknown[], tries = 6): Promise<any> {
    for (let attempt = 0; attempt < tries; attempt++) {
        const url = RPCS[rpcIdx % RPCS.length];
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            });
            calls++;
            if (res.status === 429) {
                rateLimitHits++;
                rpcIdx++;
                await sleep(Math.min(500 * 2 ** attempt, 8000));
                continue;
            }
            const j = await res.json();
            if (j.error) {
                if (j.error.code === 429 || /rate|many/i.test(j.error.message || '')) {
                    rateLimitHits++;
                    rpcIdx++;
                    await sleep(Math.min(500 * 2 ** attempt, 8000));
                    continue;
                }
                return { _error: j.error };
            }
            return j.result;
        } catch {
            rpcIdx++;
            await sleep(Math.min(400 * 2 ** attempt, 6000));
        }
    }
    return { _error: 'retries exhausted' };
}

async function getSignatures(addr: string): Promise<Array<{ signature: string; blockTime: number }>> {
    const all: Array<{ signature: string; blockTime: number }> = [];
    let before: string | undefined;
    while (all.length < MAX_TX) {
        const params: any[] = [addr, before ? { limit: 1000, before } : { limit: 1000 }];
        const r = await rpc('getSignaturesForAddress', params);
        if (!Array.isArray(r) || !r.length) break;
        for (const s of r) if (s.blockTime) all.push({ signature: s.signature, blockTime: s.blockTime });
        if (r.length < 1000) break;
        before = r[r.length - 1].signature;
        process.stdout.write(`  собрано подписей: ${all.length}\r`);
    }
    return all.slice(0, MAX_TX);
}

function dayKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

async function main(): Promise<void> {
    if (!ADDR) {
        console.error('Укажи адрес: npm run pump:wallet -- <ADDRESS>');
        process.exit(1);
    }
    console.log(`Кошелёк: ${ADDR}`);
    console.log('проход 1/2: сбор подписей (getSignaturesForAddress)...');
    const sigs = await getSignatures(ADDR);
    if (!sigs.length) {
        console.error('\nНет транзакций — пустой адрес или нерабочая нода.');
        process.exit(1);
    }
    const now = Date.now();
    const lastAct = Math.max(...sigs.map((s) => s.blockTime)) * 1000;
    const firstAct = Math.min(...sigs.map((s) => s.blockTime)) * 1000;
    console.log(
        `\nподписей: ${sigs.length} | диапазон: ${dayKey(firstAct)} … ${dayKey(lastAct)} | последняя активность: ${((now - lastAct) / 3600000).toFixed(1)} ч назад`
    );

    console.log(`проход 2/2: разбор транзакций (throttle ~${RPS}/с, public RPC может лимитировать)...`);
    const tmp = path.join(DATA_DIR, `_wallet_${ADDR.slice(0, 8)}.jsonl`);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const out = fs.createWriteStream(tmp, { flags: 'w' });
    const minGap = 1000 / Math.max(1, RPS);
    let fetched = 0;
    let failed = 0;
    let tradeRows = 0;
    let lastTick = 0;

    for (let i = 0; i < sigs.length; i++) {
        const start = Date.now();
        const tx = await rpc('getTransaction', [
            sigs[i].signature,
            { maxSupportedTransactionVersion: 0, encoding: 'json' },
        ]);
        if (!tx || tx._error || !tx.meta) {
            failed++;
        } else {
            fetched++;
            if (tx.meta.err == null) {
                const logs: string[] = tx.meta.logMessages || [];
                const bt = (tx.blockTime || sigs[i].blockTime) * 1000;
                const trades: PumpTrade[] = extractPumpTrades(logs, bt).filter((t) => t.w === ADDR);
                for (const t of trades) {
                    out.write(JSON.stringify(t) + '\n');
                    tradeRows++;
                }
            }
        }
        if (Date.now() - lastTick > 3000) {
            process.stdout.write(
                `  ${i + 1}/${sigs.length} тх | сделок: ${tradeRows} | не удалось: ${failed} | 429: ${rateLimitHits}\r`
            );
            lastTick = Date.now();
        }
        const elapsed = Date.now() - start;
        if (elapsed < minGap) await sleep(minGap - elapsed);
    }
    await new Promise<void>((r) => out.end(r));
    console.log(
        `\nразобрано тх: ${fetched}/${sigs.length} (не удалось ${failed}; обычно это старые слоты, недоступные на бесплатной ноде) | pump.fun сделок: ${tradeRows}`
    );
    if (!tradeRows) {
        console.error('Не нашёл pump.fun сделок этого кошелька в доступных транзакциях.');
        fs.unlinkSync(tmp);
        process.exit(0);
    }

    // overall + per-day reconstruction in one streaming pass
    const overall = newState();
    const days = [...new Set(fs.readFileSync(tmp, 'utf8').trim().split('\n').map((l) => dayKey(JSON.parse(l).t)))].sort();
    const dayStates = new Map<string, State>();
    for (const d of days) {
        const from = new Date(d + 'T00:00:00Z').getTime();
        dayStates.set(d, newState(from, from + 86400000));
    }
    await loadFiles([tmp], [overall, ...dayStates.values()]);

    const ov = [...aggregate(overall).wallets.values()][0];
    const r = ov ? aggToRow(ADDR, ov) : null;
    console.log(`\n=== Итог по pump.fun (восстановленная часть истории) ===`);
    if (r) {
        const fmt = (n: number, d = 2): string => (n >= 0 ? '+' : '') + n.toFixed(d);
        console.log(
            `закрытых сделок: ${r.closed} | winrate: ${(r.winrate * 100).toFixed(0)}% | realized PnL: ${fmt(r.realized)} SOL | PF: ${Number.isFinite(r.pf) ? r.pf.toFixed(2) : '∞'} | разных токенов: ${r.nTokens} | медиана удержания: ${r.medHold.toFixed(0)}с`
        );
        console.log(`открытые/незакрытые позиции (оценка): ${fmt(r.openPnl)} SOL`);
    }

    console.log(`\n=== По дням (видно ли «раньше круто → потом нет») ===`);
    const head = ['день'.padEnd(12), 'закрыто'.padStart(8), 'WR%'.padStart(5), 'PnL SOL'.padStart(9), 'токенов'.padStart(8)].join('  ');
    console.log(head);
    console.log('-'.repeat(head.length));
    for (const d of days) {
        const a = [...aggregate(dayStates.get(d) as State).wallets.values()][0];
        if (!a) continue;
        const dr = aggToRow(ADDR, a);
        if (dr.closed === 0 && dr.nTokens === 0) continue;
        console.log(
            [
                d.padEnd(12),
                String(dr.closed).padStart(8),
                (dr.closed ? dr.winrate * 100 : 0).toFixed(0).padStart(5),
                ((dr.realized >= 0 ? '+' : '') + dr.realized.toFixed(2)).padStart(9),
                String(dr.nTokens).padStart(8),
            ].join('  ')
        );
    }

    console.log(
        `\nПоследняя активность: ${((now - lastAct) / 3600000).toFixed(1)} ч назад. ` +
            (now - lastAct > 12 * 3600000 ? 'Кошелёк давно молчит — типичная картина «выдохся/вывел».' : 'Кошелёк ещё активен.')
    );
    console.log(
        '⚠ Восстановлена только та часть истории, что отдали бесплатные ноды (старые слоты часто недоступны).\n' +
            '  Для полного исторического PnL — gmgn.ai/sol/address/' + ADDR + '  (там индексатор считает всё).'
    );
    fs.unlinkSync(tmp);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
