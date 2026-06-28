import { ORACLE } from './config';
import { fetchMarketByCondition, settlementPriceFor } from './gamma';
import { fetchBook, simulateBuy, simulateSell } from './clob';
import { computeSignal } from './signals';
import { buildSnapshot } from './snapshot';
import { loadPolicy, decide, DecisionInput, RuntimeState, policyFilePath } from './policy';
import {
    loadState,
    saveState,
    applyBuy,
    applyClose,
    applySettlement,
    findPosition,
    openExposure,
} from './paper';
import { appendJournal, logHeartbeat } from './journal';
import { mapLimit, sleep, fmtUsd, fmtMag } from './util';
import { OracleMarket, OracleState, Position } from './types';

/**
 * 24/7 Oracle autopilot — runs the value-betting method as a continuous loop
 * over Polymarket prediction markets across categories. DEMO ONLY: every fill
 * is simulated against the real order book, no money ever moves, and there is
 * no live-order code path at all.
 *
 *   npm run oracle:auto
 *
 * Each cycle: settle resolved positions → manage open ones (TP/SL/fade/expiry)
 * → scan for new edges → size by fractional Kelly → journal everything.
 */

let running = true;
process.on('SIGINT', () => {
    console.log('\n⏹  Stopping Oracle autopilot. State is saved each cycle; positions persist.');
    running = false;
});

const todayUtc = (): string => new Date().toISOString().slice(0, 10);

/** Settle + manage open positions. Mutates state; returns marks (tokenId→bid). */
const settleAndManage = async (
    state: OracleState,
    policy: ReturnType<typeof loadPolicy>,
    nowIso: string
): Promise<Map<string, number>> => {
    const marks = new Map<string, number>();
    if (state.positions.length === 0) return marks;

    // group held positions by market so we fetch each market once
    const byCondition = new Map<string, Position[]>();
    for (const p of state.positions) {
        const arr = byCondition.get(p.conditionId) || [];
        arr.push(p);
        byCondition.set(p.conditionId, arr);
    }

    for (const [conditionId, positions] of byCondition) {
        const market = await fetchMarketByCondition(conditionId).catch(() => null);
        if (!market) continue;

        // 1) settlement: once the market is closed, settle every held outcome
        // at its resolved price (1 / 0 / ~0.5 refund) so nothing gets stuck open.
        if (market.closed) {
            for (const pos of positions) {
                if (!findPosition(state, pos.id)) continue;
                const px = settlementPriceFor(market, pos.outcomeIndex) ?? pos.avgEntry;
                const pnl = applySettlement(state, pos, px);
                appendJournal({
                    timeIso: nowIso,
                    action: 'SETTLE',
                    category: pos.category,
                    question: pos.question,
                    outcome: pos.outcomeName,
                    shares: pos.shares,
                    price: px,
                    pnl,
                    cashAfter: state.cash,
                    reason: `resolved — settled at ${(px * 100).toFixed(0)}¢/share`,
                });
                console.log(`💰 SETTLE ${pnl >= 0 ? 'WON ' : 'LOST'} ${pos.outcomeName} @ ${(px * 100).toFixed(0)}¢ — ${pos.question.slice(0, 46)} (${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)})`);
            }
            continue;
        }

        // 2) manage: TP / SL / fade / pre-expiry for each held outcome.
        const signal = await computeSignal(market).catch(() => null);
        for (const pos of positions) {
            if (!findPosition(state, pos.id)) continue;
            const book = await fetchBook(pos.tokenId).catch(() => null);
            if (book?.bestBid != null) marks.set(pos.tokenId, book.bestBid);

            const input: DecisionInput = {
                market,
                signal: signal && signal.outcomeIndex === pos.outcomeIndex ? signal : null,
                entryBook: null,
                position: pos,
                positionBid: book?.bestBid ?? null,
            };
            const action = decide(input, policy, {
                bankroll: 0,
                cash: state.cash,
                openExposure: 0,
                openCount: state.positions.length,
                tradesToday: state.tradesToday,
                killSwitch: false,
            });

            if (action.type === 'CLOSE' && book) {
                const fill = simulateSell(book, pos.shares);
                if (fill.shares <= 0) {
                    console.log(`⚠️  cannot exit ${pos.outcomeName} — no bids`);
                    continue;
                }
                const pnl = applyClose(state, pos, fill);
                appendJournal({
                    timeIso: nowIso,
                    action: 'CLOSE',
                    category: pos.category,
                    question: pos.question,
                    outcome: pos.outcomeName,
                    shares: fill.shares,
                    price: fill.avgPrice,
                    usdt: fill.notional,
                    slippagePct: pos.avgEntry ? (fill.slippage / pos.avgEntry) * 100 : 0,
                    pnl,
                    cashAfter: state.cash,
                    reason: action.reason,
                });
                console.log(`🔻 CLOSE ${pos.outcomeName} @ ${fill.avgPrice.toFixed(2)} — ${action.reason} (${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)})`);
            }
        }
    }
    return marks;
};

/** Equity = cash + Σ shares × current bid (fallback to avg entry). */
const computeEquity = (state: OracleState, marks: Map<string, number>): number => {
    let total = state.cash;
    for (const p of state.positions) {
        const bid = marks.get(p.tokenId);
        total += p.shares * (bid !== undefined ? bid : p.avgEntry);
    }
    return total;
};

const scanForEntries = async (
    state: OracleState,
    policy: ReturnType<typeof loadPolicy>,
    equity: number,
    killSwitch: boolean,
    nowIso: string
): Promise<number> => {
    const snap = await buildSnapshot();
    let opened = 0;

    for (const bucket of snap.buckets) {
        for (const view of bucket.views) {
            if (!running) break;
            const m: OracleMarket = view.market;
            // skip markets we already hold (any outcome)
            if (state.positions.some((p) => p.conditionId === m.conditionId)) continue;

            const input: DecisionInput = {
                market: m,
                signal: view.signal,
                entryBook: view.book,
                position: null,
                positionBid: null,
            };
            const rt: RuntimeState = {
                bankroll: equity,
                cash: state.cash,
                openExposure: openExposure(state),
                openCount: state.positions.length,
                tradesToday: state.tradesToday,
                killSwitch,
            };
            const action = decide(input, policy, rt);
            if (action.type !== 'OPEN' || !view.book || !view.signal) continue;

            const fill = simulateBuy(view.book, action.usdt);
            if (fill.shares <= 0) continue;

            // Honest slippage guard: the quoted edge is vs best ask, but a thin book
            // makes you pay a much worse average. Only trade if the edge SURVIVES the
            // real fill price, the book isn't too thin (fill ≤ 2× best ask), and the
            // size wasn't a partial fill. This kills tail-bucket "edges" on books too
            // thin to honour them (the recurring weather trap).
            const slipCap = Number(process.env.ORACLE_MAX_SLIP_MULT || 2);
            const realizedEdge = view.signal.prob - fill.avgPrice;
            const bestAsk = view.book.bestAsk ?? fill.avgPrice;
            if (fill.partial || realizedEdge < policy.minEdge || fill.avgPrice > bestAsk * slipCap) {
                console.log(
                    `⏭️  SKIP ${m.question.slice(0, 44)} — fill ${fill.avgPrice.toFixed(2)} vs ask ${bestAsk.toFixed(2)} ` +
                        `(realized edge ${(realizedEdge * 100).toFixed(0)}%${fill.partial ? ', partial' : ''})`
                );
                continue;
            }

            const pos = applyBuy(state, m, action.outcomeIndex, fill);
            opened++;
            appendJournal({
                timeIso: nowIso,
                action: 'OPEN',
                category: m.category,
                question: m.question,
                outcome: pos.outcomeName,
                shares: fill.shares,
                price: fill.avgPrice,
                usdt: fill.notional + fill.fee,
                slippagePct: view.book.bestAsk ? (fill.slippage / view.book.bestAsk) * 100 : 0,
                pnl: 0,
                cashAfter: state.cash,
                reason: action.reason,
            });
            console.log(`🟢 OPEN  ${pos.outcomeName} ×${fill.shares.toFixed(0)} @ ${fill.avgPrice.toFixed(2)} (${fmtUsd(fill.notional)}) — ${m.question.slice(0, 48)}`);
            console.log(`        ${action.reason}`);
        }
    }
    return opened;
};

const main = async (): Promise<void> => {
    const maxCycles = parseInt(process.env.ORACLE_MAX_CYCLES || '0', 10);
    let cycleCount = 0;

    const p0 = loadPolicy();
    console.log('\n=============================================');
    console.log('  🔮 ORACLE AUTOPILOT — Polymarket (DEMO / paper)');
    console.log(`  categories: ${ORACLE.categories.join(' ')}`);
    console.log(`  bankroll start ${fmtUsd(ORACLE.startingBankroll)}  poll ${ORACLE.pollSeconds}s  maxOpen ${p0.maxConcurrentPositions}`);
    console.log(`  edge≥${(p0.minEdge * 100).toFixed(0)}%  conf≥${(p0.minConfidence * 100).toFixed(0)}%  kelly×${p0.kellyFraction}  maxPos ${fmtUsd(p0.maxPositionUsdt)}`);
    console.log(`  policy: ${policyFilePath}`);
    console.log('  Ctrl+C to stop. All fills are simulated against the real book.');
    console.log('=============================================\n');

    while (running) {
        const cycleStart = Date.now();
        try {
            const policy = loadPolicy();
            const state = loadState();
            const nowIso = new Date().toISOString();

            // settle + manage exits first (realizes cash / closes)
            const marks = await settleAndManage(state, policy, nowIso);
            // Persist immediately: settlements/closes are already journaled, so
            // if the network-heavy scan below throws we must not replay them.
            saveState(state);

            // mark-to-market equity
            const equity = computeEquity(state, marks);

            // day boundary + daily-loss kill switch
            const day = todayUtc();
            if (day !== state.currentDay) {
                state.currentDay = day;
                state.dayStartEquity = equity;
                state.tradesToday = 0;
                console.log(`📅 New day ${day}. Start equity ${fmtUsd(equity)}`);
            }
            const dailyPnLPct = state.dayStartEquity
                ? ((equity - state.dayStartEquity) / state.dayStartEquity) * 100
                : 0;
            const killSwitch = dailyPnLPct <= -ORACLE.dailyMaxLossPct;

            // scan for new entries
            let opened = 0;
            if (!killSwitch && running) {
                opened = await scanForEntries(state, policy, equity, killSwitch, nowIso);
            }

            saveState(state);

            const totalPnl = equity - state.startingBankroll;
            const closed = state.wins + state.losses;
            const winRate = closed > 0 ? (state.wins / closed) * 100 : 0;
            const summary =
                `equity ${fmtUsd(equity)} (${totalPnl >= 0 ? '+' : ''}${fmtUsd(totalPnl)}, day ${dailyPnLPct >= 0 ? '+' : ''}${dailyPnLPct.toFixed(2)}%) | ` +
                `cash ${fmtUsd(state.cash)} | open ${state.positions.length} (${fmtMag(openExposure(state))}) | ` +
                `closed ${closed} (${state.wins}W/${state.losses}L ${winRate.toFixed(0)}%) | +${opened} this cycle${killSwitch ? ' | KILL' : ''}`;
            logHeartbeat(nowIso, summary);
            console.log(`· ${nowIso.slice(11, 19)}  ${summary}`);
        } catch (err) {
            const msg = (err as Error)?.message || String(err);
            console.log(`⚠️  cycle error: ${msg}`);
            try {
                logHeartbeat(new Date().toISOString(), `ERROR: ${msg}`);
            } catch {
                /* ignore */
            }
        }

        cycleCount++;
        if (maxCycles > 0 && cycleCount >= maxCycles) {
            console.log(`Reached ORACLE_MAX_CYCLES=${maxCycles}, exiting.`);
            break;
        }

        const elapsed = Date.now() - cycleStart;
        const wait = Math.max(2000, ORACLE.pollSeconds * 1000 - elapsed);
        let waited = 0;
        while (running && waited < wait) {
            const step = Math.min(500, wait - waited);
            await sleep(step);
            waited += step;
        }
    }

    console.log('Oracle autopilot stopped.');
    process.exit(0);
};

main().catch((e) => {
    console.error('\n✗ autopilot fatal:', e?.message || e);
    process.exit(1);
});
