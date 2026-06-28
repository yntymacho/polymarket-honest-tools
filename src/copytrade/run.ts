import * as fs from 'fs';
import * as path from 'path';
import {
    fetchTopMarketConditionIds,
    fetchMarketTraders,
    fetchActivity,
    fetchResolution,
    fetchValue,
    sleep,
} from './api';
import { simulateCopyWallet, pearson, WalletResult, CopyConfig } from './validate';

/**
 * Honest copy-trade validator.
 *
 *   1. DISCOVER a broad set of active wallets from recent trades on the top
 *      markets (NOT seeded from known winners → no survivorship bias).
 *   2. For each, simulate a fixed-stake copy with realistic (worse) fills and
 *      real settlement, split into an older period A and newer period B.
 *   3. Ask the only honest question: does looking good in A predict B?
 *      — cohort persistence correlation (roiA vs roiB)
 *      — does the top-half-by-A actually beat the bottom-half in B?
 *
 * Run: npm run copytrade
 */

const num = (k: string, d: number): number => {
    const v = process.env[k];
    const n = v ? parseFloat(v) : NaN;
    return isFinite(n) ? n : d;
};

const CFG = {
    topMarkets: num('CT_TOP_MARKETS', 30),
    wallets: num('CT_WALLETS', 25),
    minTrades: num('CT_MIN_TRADES', 40),
    minEntriesPerPeriod: num('CT_MIN_ENTRIES', 8),
    // realized (settled) trades required in BOTH periods — excludes wallets
    // whose copy-PnL is mostly still-open marks (untrustworthy).
    minSettledPerPeriod: num('CT_MIN_SETTLED', 5),
    // skip burner / tiny accounts (the $22 "winners" are noise, not traders).
    minPortfolioValue: num('CT_MIN_VALUE', 2000),
    maxTradesPerWallet: num('CT_MAX_TRADES', 1000),
    concurrency: num('CT_CONCURRENCY', 3),
    copy: { stakeUsd: num('CT_STAKE', 10), slippage: num('CT_SLIPPAGE', 0.015) } as CopyConfig,
};

const mapLimit = async <T, R>(
    items: T[],
    limit: number,
    fn: (item: T, i: number) => Promise<R>
): Promise<R[]> => {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return out;
};

const discover = async (): Promise<string[]> => {
    console.log(`🔎 Discovering active wallets from top ${CFG.topMarkets} markets…`);
    const conds = await fetchTopMarketConditionIds(CFG.topMarkets);
    const breadth = new Map<string, number>();
    for (const c of conds) {
        const traders = await fetchMarketTraders(c, 200);
        const distinct = new Set(traders);
        for (const w of distinct) breadth.set(w, (breadth.get(w) || 0) + 1);
        await sleep(120);
    }
    // rank by how many distinct top-markets they traded (breadth = serious/active)
    const ranked = [...breadth.entries()]
        .filter(([w, n]) => w.startsWith('0x') && n >= 2)
        .sort((a, b) => b[1] - a[1])
        .map(([w]) => w);
    console.log(`   found ${breadth.size} wallets, ${ranked.length} seen in ≥2 markets`);
    return ranked.slice(0, CFG.wallets);
};

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const fmt = (n: number, d = 1): string => `${n >= 0 ? '+' : ''}${n.toFixed(d)}`;

const main = async (): Promise<void> => {
    console.log('\n🧪 HONEST COPY-TRADE VALIDATOR — Polymarket');
    console.log(`   stake $${CFG.copy.stakeUsd}/trade · slippage ${(CFG.copy.slippage * 100).toFixed(1)}¢ · out-of-sample A→B split\n`);

    const wallets = await discover();
    if (wallets.length === 0) {
        console.log('No wallets discovered.');
        return;
    }

    console.log(`\n📥 Validating ${wallets.length} wallets (fetch history + settle resolutions)…`);
    const raw = await mapLimit(wallets, CFG.concurrency, async (w, i) => {
        // cheap filter first: skip burner / tiny accounts
        const value = await fetchValue(w);
        if (value !== null && value < CFG.minPortfolioValue) {
            process.stdout.write(`   [${i + 1}/${wallets.length}] ${w.slice(0, 8)}… skip (portfolio $${value.toFixed(0)})\n`);
            return null;
        }
        const trades = await fetchActivity(w, CFG.maxTradesPerWallet);
        if (trades.length < CFG.minTrades) return null;
        const r = await simulateCopyWallet(w, trades, CFG.copy, fetchResolution);
        process.stdout.write(
            `   [${i + 1}/${wallets.length}] ${w.slice(0, 8)}… $${(value ?? 0).toFixed(0)}  trades ${r.nTrades}  A ${fmt(r.roiArealized)}%(${r.A.nSettled}s)  B ${fmt(r.roiBrealized)}%(${r.B.nSettled}s)\n`
        );
        return r;
    });

    const results = raw.filter(
        (r): r is WalletResult =>
            !!r &&
            r.A.nEntries >= CFG.minEntriesPerPeriod &&
            r.B.nEntries >= CFG.minEntriesPerPeriod &&
            r.A.nSettled >= CFG.minSettledPerPeriod &&
            r.B.nSettled >= CFG.minSettledPerPeriod
    );

    if (results.length < 4) {
        console.log(`\n⚠️  Only ${results.length} wallets had enough trades in BOTH periods — too few for a verdict. Increase CT_TOP_MARKETS / CT_WALLETS.`);
        return;
    }

    // ---- the honest tests ----
    const roiA = results.map((r) => r.roiArealized);
    const roiB = results.map((r) => r.roiBrealized);
    const corr = pearson(roiA, roiB);

    const sortedByA = [...results].sort((a, b) => b.roiArealized - a.roiArealized);
    const half = Math.floor(sortedByA.length / 2);
    const topHalfA = sortedByA.slice(0, half);
    const botHalfA = sortedByA.slice(half);
    const topHalfB = mean(topHalfA.map((r) => r.roiBrealized));
    const botHalfB = mean(botHalfA.map((r) => r.roiBrealized));

    console.log('\n' + '═'.repeat(74));
    console.log('  📊 OUT-OF-SAMPLE PERSISTENCE (does past predict future?)');
    console.log('═'.repeat(74));
    console.log(`  wallets with enough data in both periods: ${results.length}`);
    console.log(`  cohort mean realized copy-ROI:  A ${fmt(mean(roiA))}%   B ${fmt(mean(roiB))}%`);
    console.log(`  persistence corr(roiA, roiB):   ${isFinite(corr) ? corr.toFixed(2) : 'n/a'}`);
    console.log(`  top-half-by-A → their B:        ${fmt(topHalfB)}%`);
    console.log(`  bottom-half-by-A → their B:     ${fmt(botHalfB)}%`);
    console.log(`  edge of picking A-winners in B: ${fmt(topHalfB - botHalfB)} pts`);

    console.log('\n  Top 8 by OUT-OF-SAMPLE (period B) realized copy-ROI:');
    [...results]
        .sort((a, b) => b.roiBrealized - a.roiBrealized)
        .slice(0, 8)
        .forEach((r, i) => {
            console.log(
                `   ${i + 1}. ${r.wallet.slice(0, 10)}…  B ${fmt(r.roiBrealized).padStart(6)}% (A ${fmt(r.roiArealized).padStart(6)}%)  ` +
                    `entries A${r.A.nEntries}/B${r.B.nEntries}  openMark ${(r.openMarkShareB * 100).toFixed(0)}%  ` +
                    `polymarket.com/profile/${r.wallet}`
            );
        });

    // ---- verdict ----
    console.log('\n' + '═'.repeat(74));
    const edge = topHalfB - botHalfB;
    let verdict: string;
    if (!isFinite(corr) || (corr < 0.1 && edge < 2)) {
        verdict = '❌ NO copy edge: A does not predict B. Picking recent winners is luck here — do NOT copy.';
    } else if (corr < 0.3 || edge < 5) {
        verdict = '🟡 WEAK persistence. Marginal at best — only worth a forward PAPER test, not real money.';
    } else {
        verdict = '🟢 REAL persistence: A-winners keep winning in B. Worth forward paper-copying the top wallets.';
    }
    console.log('  VERDICT: ' + verdict);
    console.log('  (B is out-of-sample. Realized-only ROI shown; open positions excluded from the test.)');
    console.log('═'.repeat(74) + '\n');

    // optional: portfolio value of the top names (whales vs sharps)
    const top3 = [...results].sort((a, b) => b.roiBrealized - a.roiBrealized).slice(0, 3);
    for (const r of top3) {
        const v = await fetchValue(r.wallet);
        console.log(`   ${r.wallet.slice(0, 10)}…  portfolio value ${v !== null ? '$' + v.toFixed(0) : 'n/a'}`);
    }

    const dir = path.join(process.cwd(), 'copytrade-results');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'last-validation.json');
    fs.writeFileSync(
        file,
        JSON.stringify({ generatedAt: new Date().toISOString(), config: CFG, corr, topHalfB, botHalfB, results }, null, 2),
        'utf8'
    );
    console.log(`   saved → ${file}\n`);
};

main().catch((e) => {
    console.error('\n✗ copytrade validation failed:', e?.message || e);
    process.exit(1);
});
