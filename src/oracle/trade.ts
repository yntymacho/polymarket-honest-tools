import { fetchMarketBySlug, fetchMarketByCondition } from './gamma';
import { fetchBook, simulateBuy, simulateSell } from './clob';
import { loadState, saveState, applyBuy, applyClose, findPosition, posId } from './paper';
import { appendJournal } from './journal';
import { fmtUsd } from './util';
import { OracleMarket } from './types';

/**
 * Manual / discretionary DEMO trade — the Claude-in-the-loop path. Read the
 * snapshot, form a view, then open or close a paper position that fills
 * against the REAL Polymarket order book (real slippage, no real money).
 *
 *   npm run oracle:trade -- buy   <slug|conditionId> <outcome|index> <usdt>
 *   npm run oracle:trade -- close <slug|conditionId> <outcome|index>
 *
 * Examples:
 *   npm run oracle:trade -- buy will-the-fed... "No change" 25
 *   npm run oracle:trade -- close 0xabc... 0
 */

const resolveMarket = async (ref: string): Promise<OracleMarket | null> => {
    if (ref.startsWith('0x')) return fetchMarketByCondition(ref);
    return fetchMarketBySlug(ref);
};

const resolveOutcome = (m: OracleMarket, sel: string): number => {
    const asIndex = Number(sel);
    if (Number.isInteger(asIndex) && m.outcomes[asIndex]) return asIndex;
    const idx = m.outcomes.findIndex((o) => o.name.toLowerCase().includes(sel.toLowerCase()));
    return idx;
};

const main = async (): Promise<void> => {
    const [op, ref, sel, amountStr] = process.argv.slice(2);
    if (!op || !ref || (op === 'buy' && (!sel || !amountStr)) || (op === 'close' && !sel)) {
        console.log('Usage:');
        console.log('  npm run oracle:trade -- buy   <slug|conditionId> <outcome|index> <usdt>');
        console.log('  npm run oracle:trade -- close <slug|conditionId> <outcome|index>');
        process.exit(1);
    }

    const market = await resolveMarket(ref);
    if (!market) {
        console.error(`✗ market not found: ${ref}`);
        process.exit(1);
    }
    const outcomeIndex = resolveOutcome(market, sel);
    if (outcomeIndex < 0) {
        console.error(`✗ outcome "${sel}" not found. Outcomes: ${market.outcomes.map((o, i) => `${i}:${o.name}`).join(', ')}`);
        process.exit(1);
    }
    const outcome = market.outcomes[outcomeIndex];
    const book = await fetchBook(outcome.tokenId);
    const state = loadState();
    const nowIso = new Date().toISOString();

    console.log(`\n🔮 ${market.question}`);
    console.log(`   outcome ${outcomeIndex}: ${outcome.name}  |  book bid ${book.bestBid ?? '—'} / ask ${book.bestAsk ?? '—'}  |  ${market.url}`);

    if (op === 'buy') {
        const usdt = parseFloat(amountStr);
        if (!(usdt > 0)) {
            console.error('✗ amount must be > 0');
            process.exit(1);
        }
        if (usdt > state.cash) {
            console.error(`✗ insufficient demo cash: need ${fmtUsd(usdt)}, have ${fmtUsd(state.cash)}`);
            process.exit(1);
        }
        const fill = simulateBuy(book, usdt);
        if (fill.shares <= 0) {
            console.error('✗ no ask liquidity to fill against');
            process.exit(1);
        }
        const pos = applyBuy(state, market, outcomeIndex, fill);
        appendJournal({
            timeIso: nowIso,
            action: 'OPEN',
            category: market.category,
            question: market.question,
            outcome: outcome.name,
            shares: fill.shares,
            price: fill.avgPrice,
            usdt: fill.notional + fill.fee,
            slippagePct: book.bestAsk ? (fill.slippage / book.bestAsk) * 100 : 0,
            pnl: 0,
            cashAfter: state.cash,
            reason: 'discretionary (manual) demo entry',
        });
        saveState(state);
        console.log(`\n🟢 BOUGHT ${fill.shares.toFixed(1)} sh @ avg ${(fill.avgPrice * 100).toFixed(1)}¢  (cost ${fmtUsd(fill.notional)}${fill.partial ? ', PARTIAL fill' : ''})`);
        console.log(`   slippage ${(fill.slippage * 100).toFixed(2)}¢/sh vs best ask  |  position ${pos.shares.toFixed(1)} sh @ ${(pos.avgEntry * 100).toFixed(1)}¢  |  cash ${fmtUsd(state.cash)}\n`);
    } else if (op === 'close') {
        const id = posId(market.conditionId, outcomeIndex);
        const pos = findPosition(state, id);
        if (!pos) {
            console.error(`✗ no open position on ${id}`);
            process.exit(1);
        }
        const fill = simulateSell(book, pos.shares);
        if (fill.shares <= 0) {
            console.error('✗ no bid liquidity to sell into');
            process.exit(1);
        }
        const pnl = applyClose(state, pos, fill);
        appendJournal({
            timeIso: nowIso,
            action: 'CLOSE',
            category: market.category,
            question: market.question,
            outcome: outcome.name,
            shares: fill.shares,
            price: fill.avgPrice,
            usdt: fill.notional,
            slippagePct: pos.avgEntry ? (fill.slippage / pos.avgEntry) * 100 : 0,
            pnl,
            cashAfter: state.cash,
            reason: 'discretionary (manual) demo close',
        });
        saveState(state);
        console.log(`\n🔻 SOLD ${fill.shares.toFixed(1)} sh @ avg ${(fill.avgPrice * 100).toFixed(1)}¢  →  PnL ${pnl >= 0 ? '+' : ''}${fmtUsd(pnl)}  |  cash ${fmtUsd(state.cash)}\n`);
    } else {
        console.error(`✗ unknown op "${op}" (use buy|close)`);
        process.exit(1);
    }
};

main().catch((e) => {
    console.error('✗ trade failed:', e?.message || e);
    process.exit(1);
});
