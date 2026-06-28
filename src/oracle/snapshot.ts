import * as fs from 'fs';
import * as path from 'path';
import { ORACLE } from './config';
import { fetchActiveMarkets, fetchTemperatureMarkets } from './gamma';
import { fetchBook } from './clob';
import { computeSignal } from './signals';
import { mapLimit, fmtMag } from './util';
import { journalDir } from './journal';
import { Category, MarketView, OracleMarket } from './types';

/**
 * Read-only market briefing across categories, designed so a human (or Claude)
 * can make a discretionary call — and so the autopilot can act on the same
 * data. For each market we attach the real order book of the signalled outcome
 * and any independent signal + computed edge.
 *
 * Run: npm run oracle:snapshot
 */

export interface CategoryBucket {
    category: Category;
    views: MarketView[];
}

export interface Snapshot {
    generatedAt: string;
    scanned: number;
    buckets: CategoryBucket[];
}

/** Enrich one market with its signal + the book of the relevant outcome. */
const buildView = async (m: OracleMarket): Promise<MarketView> => {
    const signal = await computeSignal(m).catch(() => null);
    const outcomeIdx = signal ? signal.outcomeIndex : 0;
    const token = m.outcomes[outcomeIdx]?.tokenId;
    const book = token ? await fetchBook(token).catch(() => null) : null;
    const edge =
        signal && book && book.bestAsk !== null ? signal.prob - book.bestAsk : null;
    return { market: m, book, signal, edge };
};

/** Cap on weather temperature markets deep-inspected per cycle (cost control). */
const WEATHER_SCAN_CAP = Number(process.env.ORACLE_WEATHER_CAP || 80);

export const buildSnapshot = async (): Promise<Snapshot> => {
    const all = await fetchActiveMarkets();

    // Daily temperature markets aren't in the volume slice; pull them explicitly.
    let temp: OracleMarket[] = [];
    try {
        temp = await fetchTemperatureMarkets();
    } catch {
        /* ignore */
    }

    const buckets: CategoryBucket[] = [];
    for (const category of ORACLE.categories) {
        let inCat: OracleMarket[];
        if (category === 'weather') {
            // merge volume-slice weather + the tag-fetched temperature markets,
            // prefer the soonest-resolving (most forecast skill), cap for cost.
            const seen = new Set<string>();
            inCat = [...all.filter((m) => m.category === 'weather'), ...temp]
                .filter((m) => {
                    if (m.hoursToEnd === null || m.hoursToEnd <= 0) return false;
                    // we only model daily highs — drop "lowest temperature" markets
                    // so they don't waste the scan budget on un-signalled markets.
                    if (/\blowest\b|low temperature/i.test(m.question)) return false;
                    if (seen.has(m.conditionId)) return false;
                    seen.add(m.conditionId);
                    return true;
                })
                .sort((a, b) => (a.hoursToEnd as number) - (b.hoursToEnd as number))
                .slice(0, WEATHER_SCAN_CAP);
        } else {
            inCat = all
                .filter((m) => m.category === category)
                .sort((a, b) => b.volume24hr - a.volume24hr)
                .slice(0, ORACLE.perCategory);
        }
        const views = await mapLimit(inCat, 5, buildView);
        buckets.push({ category, views });
    }

    return {
        generatedAt: new Date().toISOString(),
        scanned: all.length + temp.length,
        buckets,
    };
};

// ---- pretty printing ----

const pad = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s.padEnd(n));

const printView = (v: MarketView): void => {
    const m = v.market;
    const ask = v.book?.bestAsk;
    const bid = v.book?.bestBid;
    const px = ask !== null && ask !== undefined ? `${(ask * 100).toFixed(0)}¢` : '—';
    const spread = v.book?.spreadPct !== null && v.book?.spreadPct !== undefined ? `${v.book.spreadPct.toFixed(1)}%` : '—';
    const liq = fmtMag(m.liquidity);
    const vol = fmtMag(m.volume24hr);
    const eta = m.hoursToEnd !== null ? `${m.hoursToEnd.toFixed(0)}h` : '—';

    let edgeStr = '';
    if (v.signal && v.edge !== null) {
        const tag = v.edge >= ORACLE.minEdge && v.signal.confidence >= ORACLE.minConfidence ? '🎯' : '·';
        edgeStr = `  ${tag} model ${(v.signal.prob * 100).toFixed(0)}% (conf ${(v.signal.confidence * 100).toFixed(0)}%) edge ${v.edge >= 0 ? '+' : ''}${(v.edge * 100).toFixed(1)}%`;
    }

    console.log(`  ${pad(m.question, 58)} ask ${px.padStart(4)} bid ${(bid != null ? (bid * 100).toFixed(0) + '¢' : '—').padStart(4)} sprd ${spread.padStart(5)} liq ${liq.padStart(6)} vol24 ${vol.padStart(6)} ends ${eta.padStart(4)}`);
    if (v.signal && edgeStr) {
        const name = m.outcomes[v.signal.outcomeIndex]?.name ?? `outcome ${v.signal.outcomeIndex}`;
        console.log(`     ${name}:${edgeStr}  — ${v.signal.rationale}`);
    }
};

const main = async (): Promise<void> => {
    console.log('\n🔮 ORACLE COCKPIT — Polymarket prediction-market briefing (DEMO)');
    const snap = await buildSnapshot();
    console.log(`   scanned ${snap.scanned} active markets · ${snap.generatedAt}`);

    let candidates = 0;
    for (const b of snap.buckets) {
        if (b.views.length === 0) continue;
        console.log(`\n=== ${b.category.toUpperCase()} ===`);
        for (const v of b.views) {
            printView(v);
            if (v.signal && v.edge !== null && v.edge >= ORACLE.minEdge && v.signal.confidence >= ORACLE.minConfidence) {
                candidates++;
            }
        }
    }

    console.log(`\n🎯 ${candidates} market(s) currently show a tradeable edge (≥${(ORACLE.minEdge * 100).toFixed(0)}% edge, ≥${(ORACLE.minConfidence * 100).toFixed(0)}% confidence).`);

    if (!fs.existsSync(journalDir)) fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(path.join(journalDir, 'last-snapshot.json'), JSON.stringify(snap, null, 2), 'utf8');
    console.log('');
};

if (require.main === module) {
    main().catch((e) => {
        console.error('\n✗ snapshot failed:', e?.message || e);
        process.exit(1);
    });
}
