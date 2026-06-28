import { simulateBuy, simulateSell } from './clob';
import { freshState, applyBuy, applyClose, applySettlement } from './paper';
import { kellyStake } from './policy';
import { OracleMarket, OrderBook } from './types';

/**
 * Deterministic self-test of the money math — the part that makes the demo
 * trustworthy. No network: a synthetic order book is walked and every result
 * is checked against hand-computed values.
 *
 * Run: npm run oracle:selftest
 */

let failures = 0;
const approx = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;
const check = (name: string, got: number, want: number, eps = 1e-4): void => {
    const ok = approx(got, want, eps);
    console.log(`  ${ok ? '✅' : '❌'} ${name}: got ${got.toFixed(6)}  want ${want.toFixed(6)}`);
    if (!ok) failures++;
};

const book: OrderBook = {
    tokenId: 'T',
    asks: [
        { price: 0.3, size: 50 },
        { price: 0.32, size: 100 },
        { price: 0.35, size: 200 },
    ],
    bids: [
        { price: 0.4, size: 60 },
        { price: 0.38, size: 100 },
    ],
    bestAsk: 0.3,
    bestBid: 0.4,
    mid: 0.35,
    spreadPct: ((0.4 - 0.3) / 0.35) * 100,
};

const market: OracleMarket = {
    id: '1',
    conditionId: '0xtest',
    slug: 'test-market',
    question: 'Test?',
    description: '',
    category: 'other',
    outcomes: [
        { index: 0, name: 'Yes', tokenId: 'T', price: 0.3 },
        { index: 1, name: 'No', tokenId: 'U', price: 0.7 },
    ],
    endDate: null,
    hoursToEnd: 100,
    liquidity: 100000,
    volume24hr: 50000,
    enableOrderBook: true,
    acceptingOrders: true,
    restricted: false,
    closed: false,
    tickSize: 0.01,
    minOrderSize: 5,
    url: '',
};

console.log('\n🧪 ORACLE self-test (deterministic)\n');

// --- 1. BUY fill walks the book ---
console.log('simulateBuy($30):');
const buy = simulateBuy(book, 30);
// L0: 0.30×50 = $15 → 50 sh; L1: $15 more / 0.32 = 46.875 sh → 96.875 sh, $30
check('shares', buy.shares, 96.875);
check('avgPrice', buy.avgPrice, 30 / 96.875);
check('notional', buy.notional, 30);
check('partial(0=false)', buy.partial ? 1 : 0, 0);

// --- 2. SELL fill walks the bids ---
console.log('simulateSell(96.875 sh):');
const sell = simulateSell(book, buy.shares);
// L0: 60×0.40 = $24; L1: 36.875×0.38 = $14.0125 → $38.0125
check('proceeds', sell.notional, 38.0125);
check('avgPrice', sell.avgPrice, 38.0125 / 96.875);

// --- 3. State: buy → settle WIN ---
console.log('lifecycle: buy $30 → settle WIN:');
const sWin = freshState();
applyBuy(sWin, market, 0, buy);
check('cash after buy', sWin.cash, 970);
check('costBasis', sWin.positions[0].costBasis, 30);
const pnlWin = applySettlement(sWin, sWin.positions[0], 1);
check('payout pnl (WIN)', pnlWin, 66.875); // 96.875×$1 − $30
check('cash after settle', sWin.cash, 1066.875);
check('wins', sWin.wins, 1);
check('open positions', sWin.positions.length, 0);

// --- 4. State: buy → settle LOSS ---
console.log('lifecycle: buy $30 → settle LOSS:');
const sLoss = freshState();
applyBuy(sLoss, market, 0, buy);
const pnlLoss = applySettlement(sLoss, sLoss.positions[0], 0);
check('payout pnl (LOSS)', pnlLoss, -30);
check('cash after loss', sLoss.cash, 970);
check('losses', sLoss.losses, 1);

// --- 5. State: buy → close via book ---
console.log('lifecycle: buy $30 → close on bids:');
const sClose = freshState();
applyBuy(sClose, market, 0, buy);
const pnlClose = applyClose(sClose, sClose.positions[0], sell);
check('close pnl', pnlClose, 38.0125 - 30);
check('cash after close', sClose.cash, 970 + 38.0125);
check('closed count', sClose.closedCount, 1);

// --- 6. Partial close across cycles: win/loss must use WHOLE-trade PnL ---
// Final slice is +profit but the trade is a net loss → must book a LOSS.
console.log('partial close: final slice +, trade net − → LOSS:');
const sPart = freshState();
applyBuy(sPart, market, 0, buy); // 96.875 sh, cost $30
const thin1: OrderBook = { ...book, bids: [{ price: 0.1, size: 80 }], bestBid: 0.1 };
applyClose(sPart, sPart.positions[0], simulateSell(thin1, 96.875)); // sells 80 @ .10 (partial)
const thin2: OrderBook = { ...book, bids: [{ price: 0.5, size: 100 }], bestBid: 0.5 };
applyClose(sPart, sPart.positions[0], simulateSell(thin2, 16.875)); // sells last 16.875 @ .50
check('realized total', sPart.realizedPnl, 8.0 + 8.4375 - 30); // proceeds − cost = −13.5625
check('losses (whole-trade)', sPart.losses, 1);
check('wins (not the +slice)', sPart.wins, 0);
check('all closed', sPart.positions.length, 0);

// --- 7. 50/50 refund settlement pays shares × 0.5 ---
console.log('settle at 50¢ refund:');
const sRefund = freshState();
applyBuy(sRefund, market, 0, buy);
const pnlRefund = applySettlement(sRefund, sRefund.positions[0], 0.5);
check('refund pnl', pnlRefund, 96.875 * 0.5 - 30); // +18.4375
check('cash after refund', sRefund.cash, 970 + 96.875 * 0.5);

// --- 8. Kelly sizing sanity ---
console.log('kelly stake (bankroll 1000, q=0.6, a=0.4, frac=0.25, conf=1):');
// full Kelly = (0.6−0.4)/(1−0.4) = 0.3333; ×0.25×1 ×1000 = $83.33
check('stake', kellyStake(1000, 0.6, 0.4, 0.25, 1), (1 / 3) * 0.25 * 1000);
check('stake no edge → 0', kellyStake(1000, 0.4, 0.4, 0.25, 1), 0);

console.log(`\n${failures === 0 ? '✅ ALL CHECKS PASSED' : `❌ ${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
