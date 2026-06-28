/**
 * Oracle Cockpit dashboard — a dependency-free web cockpit for the DEMO account.
 *
 * Two tabs, one screen:
 *   • Портфель — equity, PnL, win rate, open positions (live-marked), trades
 *   • Рынки    — live cross-category market scan with signals, edge, and the
 *                tradeable 🎯 opportunities the autopilot would act on
 *
 * Reads oracle_state.json + oracle_trades.csv and the live Polymarket APIs.
 * The heavy market scan is cached server-side (stale-while-revalidate).
 *
 * Run: npm run oracle:dash   (then open http://localhost:4100)
 */
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { ORACLE } from './config';
import { buildSnapshot } from './snapshot';

const PORT = parseInt(process.env.ORACLE_DASH_PORT || '4100', 10);
const CWD = process.cwd();
const STATE_FILE = path.join(CWD, 'oracle_state.json');
const TRADES_FILE = path.join(CWD, 'oracle_trades.csv');

interface Position {
    question: string;
    category: string;
    outcomeName: string;
    tokenId: string;
    shares: number;
    avgEntry: number;
    costBasis: number;
    openedAt: string;
}
interface State {
    startingBankroll: number;
    cash: number;
    positions: Position[];
    realizedPnl: number;
    closedCount: number;
    wins: number;
    losses: number;
}

// ---------- live price cache (portfolio mark-to-market) ----------
const priceCache = new Map<string, { price: number; ts: number }>();
const PRICE_TTL_MS = 15000;

const fetchMidpoint = (tokenId: string): Promise<number | null> => {
    const cached = priceCache.get(tokenId);
    if (cached && Date.now() - cached.ts < PRICE_TTL_MS) return Promise.resolve(cached.price);
    return new Promise((resolve) => {
        const url = `https://clob.polymarket.com/midpoint?token_id=${tokenId}`;
        const req = https.get(url, { timeout: 8000 }, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
                try {
                    const price = parseFloat(JSON.parse(data).mid);
                    if (!isNaN(price)) {
                        priceCache.set(tokenId, { price, ts: Date.now() });
                        resolve(price);
                    } else resolve(null);
                } catch {
                    resolve(null);
                }
            });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
            req.destroy();
            resolve(null);
        });
    });
};

const readState = (): State | null => {
    try {
        if (!fs.existsSync(STATE_FILE)) return null;
        return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch {
        return null;
    }
};

const parseCsvLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"' && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else if (ch === '"') inQuotes = false;
            else cur += ch;
        } else if (ch === '"') inQuotes = true;
        else if (ch === ',') {
            out.push(cur);
            cur = '';
        } else cur += ch;
    }
    out.push(cur);
    return out;
};

const readRecentTrades = (limit = 50): string[][] => {
    try {
        if (!fs.existsSync(TRADES_FILE)) return [];
        const lines = fs.readFileSync(TRADES_FILE, 'utf8').trim().split('\n');
        return lines.slice(1).map(parseCsvLine).reverse().slice(0, limit);
    } catch {
        return [];
    }
};

const buildStatePayload = async () => {
    const state = readState();
    if (!state) return { ok: false, error: 'oracle_state.json не найден. Запусти npm run oracle:auto или oracle:trade.' };

    const positions = state.positions || [];
    const tokens = [...new Set(positions.map((p) => p.tokenId))];
    const live = new Map<string, number | null>();
    await Promise.all(tokens.map(async (t) => live.set(t, await fetchMidpoint(t))));

    let openCost = 0;
    let openValue = 0;
    const enriched = positions.map((p) => {
        const mid = live.get(p.tokenId);
        const value = mid != null ? p.shares * mid : p.costBasis;
        openCost += p.costBasis;
        openValue += value;
        return {
            question: p.question,
            category: p.category,
            outcome: p.outcomeName,
            shares: p.shares,
            avgEntry: p.avgEntry,
            costBasis: p.costBasis,
            livePrice: mid,
            value,
            unrealized: value - p.costBasis,
            openedAt: p.openedAt,
        };
    });

    const equity = state.cash + openValue;
    const totalPnl = equity - state.startingBankroll;
    const closed = state.wins + state.losses;
    const winRate = closed > 0 ? (state.wins / closed) * 100 : 0;

    return {
        ok: true,
        updatedAt: new Date().toISOString(),
        startingBankroll: state.startingBankroll,
        cash: state.cash,
        openValue,
        openCost,
        equity,
        realizedPnl: state.realizedPnl,
        unrealized: openValue - openCost,
        totalPnl,
        totalPnlPercent: state.startingBankroll > 0 ? (totalPnl / state.startingBankroll) * 100 : 0,
        openPositions: enriched.length,
        closedCount: state.closedCount,
        wins: state.wins,
        losses: state.losses,
        winRate,
        positions: enriched,
        recentTrades: readRecentTrades(50),
    };
};

// ---------- markets scan cache (stale-while-revalidate) ----------
interface MarketRow {
    category: string;
    question: string;
    url: string;
    outcome: string;
    ask: number | null;
    bid: number | null;
    spreadPct: number | null;
    liquidity: number;
    volume24hr: number;
    hoursToEnd: number | null;
    prob: number | null;
    confidence: number | null;
    edge: number | null;
    tradeable: boolean;
    rationale: string;
}
let marketsCache: { rows: MarketRow[]; scanned: number; ts: number } | null = null;
let refreshing = false;
const MARKETS_TTL_MS = 45000;

const scanMarkets = async (): Promise<{ rows: MarketRow[]; scanned: number; ts: number }> => {
    const snap = await buildSnapshot();
    const rows: MarketRow[] = [];
    for (const bucket of snap.buckets) {
        for (const v of bucket.views) {
            const m = v.market;
            const idx = v.signal ? v.signal.outcomeIndex : 0;
            const tradeable = !!(
                v.signal &&
                v.edge !== null &&
                v.edge >= ORACLE.minEdge &&
                v.signal.confidence >= ORACLE.minConfidence
            );
            rows.push({
                category: m.category,
                question: m.question,
                url: m.url,
                outcome: m.outcomes[idx]?.name ?? 'Yes',
                ask: v.book?.bestAsk ?? null,
                bid: v.book?.bestBid ?? null,
                spreadPct: v.book?.spreadPct ?? null,
                liquidity: m.liquidity,
                volume24hr: m.volume24hr,
                hoursToEnd: m.hoursToEnd,
                prob: v.signal?.prob ?? null,
                confidence: v.signal?.confidence ?? null,
                edge: v.edge,
                tradeable,
                rationale: v.signal?.rationale ?? '',
            });
        }
    }
    return { rows, scanned: snap.scanned, ts: Date.now() };
};

const getMarkets = async () => {
    const fresh = marketsCache && Date.now() - marketsCache.ts < MARKETS_TTL_MS;
    if (fresh || (refreshing && marketsCache)) return marketsCache!;
    refreshing = true;
    try {
        marketsCache = await scanMarkets();
        return marketsCache;
    } finally {
        refreshing = false;
    }
};

const buildMarketsPayload = async () => {
    try {
        const m = await getMarkets();
        return {
            ok: true,
            updatedAt: new Date(m.ts).toISOString(),
            scanned: m.scanned,
            minEdge: ORACLE.minEdge,
            minConfidence: ORACLE.minConfidence,
            tradeable: m.rows.filter((r) => r.tradeable).length,
            rows: m.rows,
        };
    } catch (e) {
        return { ok: false, error: 'Не удалось отсканировать рынки: ' + String(e) };
    }
};

const HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Oracle Cockpit — Polymarket DEMO</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, Segoe UI, Roboto, sans-serif; background: #0b0e14; color: #e6e6e6; }
  header { padding: 18px 28px; border-bottom: 1px solid #1c2230; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
  header h1 { font-size: 18px; margin: 0; font-weight: 600; }
  .muted { color: #7d8694; font-size: 13px; }
  .wrap { padding: 22px 28px; max-width: 1200px; margin: 0 auto; }
  .tabs { display: flex; gap: 6px; padding: 0 28px; border-bottom: 1px solid #1c2230; }
  .tab { padding: 11px 18px; cursor: pointer; font-size: 14px; color: #9aa4b2; border-bottom: 2px solid transparent; }
  .tab.active { color: #fff; border-bottom-color: #6cb6ff; }
  .tab .dot { display:inline-block; min-width:18px; text-align:center; margin-left:6px; padding:0 6px; border-radius:999px; background:#15311f; color:#3fb950; font-size:11px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 14px; margin-bottom: 24px; }
  .card { background: #121723; border: 1px solid #1c2230; border-radius: 12px; padding: 15px 17px; }
  .card .label { font-size: 12px; color: #7d8694; text-transform: uppercase; letter-spacing: .04em; }
  .card .value { font-size: 23px; font-weight: 700; margin-top: 7px; }
  .pos { color: #3fb950; } .neg { color: #f85149; }
  h2 { font-size: 14px; color: #9aa4b2; text-transform: uppercase; letter-spacing: .04em; margin: 24px 0 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid #1c2230; }
  th { color: #7d8694; font-weight: 500; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  a { color: #6cb6ff; text-decoration: none; } a:hover { text-decoration: underline; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
  .pill.OPEN { background: #15311f; color: #3fb950; }
  .pill.CLOSE { background: #2b2030; color: #d29ee0; }
  .pill.SETTLE { background: #16263b; color: #6cb6ff; }
  .cat { display:inline-block; padding:1px 7px; border-radius:6px; font-size:11px; background:#1c2230; color:#9aa4b2; text-transform:capitalize; }
  tr.hot { background: #11210f; }
  .tgt { color:#3fb950; font-weight:700; }
  .empty { color: #7d8694; padding: 16px 0; }
  .err { background: #2b1416; border: 1px solid #f85149; color: #f8aaaa; padding: 14px 16px; border-radius: 10px; }
  .hide { display: none; }
</style>
</head>
<body>
<header>
  <h1>🔮 Oracle Cockpit <span class="muted">· предсказания на чём угодно · DEMO (виртуальные деньги, реальные филлы)</span></h1>
  <div class="muted" id="updated">загрузка…</div>
</header>
<div class="tabs">
  <div class="tab active" data-tab="portfolio" onclick="switchTab('portfolio')">Портфель</div>
  <div class="tab" data-tab="markets" onclick="switchTab('markets')">Рынки <span class="dot" id="tgtCount">·</span></div>
</div>
<div class="wrap">
  <div id="portfolio"><div class="muted">Загрузка портфеля…</div></div>
  <div id="markets" class="hide"><div class="muted">Сканирую рынки… (первый проход ~10с)</div></div>
</div>
<script>
const fmt = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sign = (n) => (n >= 0 ? 'pos' : 'neg');
const signStr = (n) => (n >= 0 ? '+' : '') + fmt(n);
const c = (n) => n == null ? '—' : Math.round(n * 100) + '¢';
const mag = (n) => n >= 1e6 ? '$' + (n/1e6).toFixed(1) + 'M' : n >= 1e3 ? '$' + Math.round(n/1e3) + 'k' : '$' + Math.round(n);

let active = 'portfolio';
function switchTab(t) {
  active = t;
  document.querySelectorAll('.tab').forEach(el => el.classList.toggle('active', el.dataset.tab === t));
  document.getElementById('portfolio').classList.toggle('hide', t !== 'portfolio');
  document.getElementById('markets').classList.toggle('hide', t !== 'markets');
}

async function loadPortfolio() {
  try {
    const d = await (await fetch('/api/state')).json();
    if (!d.ok) { document.getElementById('portfolio').innerHTML = '<div class="err">' + d.error + '</div>'; return; }
    document.getElementById('updated').textContent = 'обновлено ' + new Date(d.updatedAt).toLocaleTimeString('ru-RU');
    const cards = [
      ['Equity (всего)', fmt(d.equity), ''],
      ['Свободно (cash)', fmt(d.cash), ''],
      ['В позициях', fmt(d.openValue), ''],
      ['Общий P&L', signStr(d.totalPnl) + ' (' + (d.totalPnlPercent>=0?'+':'') + d.totalPnlPercent.toFixed(1) + '%)', sign(d.totalPnl)],
      ['Реализованный', signStr(d.realizedPnl), sign(d.realizedPnl)],
      ['Нереализ.', signStr(d.unrealized), sign(d.unrealized)],
      ['Win rate', d.winRate.toFixed(0) + '%', ''],
      ['Закрыто', d.closedCount + ' (' + d.wins + 'W / ' + d.losses + 'L)', ''],
    ];
    let html = '<div class="cards">';
    for (const [label, val, cls] of cards) html += '<div class="card"><div class="label">' + label + '</div><div class="value ' + cls + '">' + val + '</div></div>';
    html += '</div>';
    html += '<h2>Открытые позиции (' + d.positions.length + ')</h2>';
    if (!d.positions.length) html += '<div class="empty">Нет открытых позиций</div>';
    else {
      html += '<table><thead><tr><th>Рынок</th><th>Исход</th><th class="num">Токены</th><th class="num">Вход</th><th class="num">Цена</th><th class="num">Стоимость</th><th class="num">P&L</th></tr></thead><tbody>';
      for (const p of d.positions) {
        html += '<tr><td><span class="cat">' + p.category + '</span> ' + p.question + '</td><td>' + p.outcome + '</td><td class="num">' + p.shares.toFixed(0) + '</td><td class="num">' + c(p.avgEntry) + '</td><td class="num">' + c(p.livePrice) + '</td><td class="num">' + fmt(p.value) + '</td><td class="num ' + sign(p.unrealized) + '">' + signStr(p.unrealized) + '</td></tr>';
      }
      html += '</tbody></table>';
    }
    html += '<h2>Последние сделки</h2>';
    if (!d.recentTrades.length) html += '<div class="empty">Журнал пуст</div>';
    else {
      html += '<table><thead><tr><th>Время</th><th>Действие</th><th>Рынок</th><th>Исход</th><th class="num">Цена</th><th class="num">$</th><th class="num">P&L</th></tr></thead><tbody>';
      for (const row of d.recentTrades) {
        const action = row[1] || '';
        const pnl = row[9] || '';
        const pnlCls = pnl.startsWith('-') ? 'neg' : (pnl && pnl !== '0.00' ? 'pos' : '');
        const price = row[6] ? Math.round(parseFloat(row[6])*100)+'¢' : '';
        html += '<tr><td>' + (row[0]||'').slice(11,19) + '</td><td><span class="pill ' + action + '">' + action + '</span></td><td><span class="cat">' + (row[2]||'') + '</span> ' + (row[3]||'') + '</td><td>' + (row[4]||'') + '</td><td class="num">' + price + '</td><td class="num">' + (row[7]||'') + '</td><td class="num ' + pnlCls + '">' + pnl + '</td></tr>';
      }
      html += '</tbody></table>';
    }
    document.getElementById('portfolio').innerHTML = html;
  } catch (e) { document.getElementById('portfolio').innerHTML = '<div class="err">Ошибка: ' + e + '</div>'; }
}

async function loadMarkets() {
  try {
    const d = await (await fetch('/api/markets')).json();
    if (!d.ok) { document.getElementById('markets').innerHTML = '<div class="err">' + d.error + '</div>'; return; }
    document.getElementById('tgtCount').textContent = d.tradeable;
    const byCat = {};
    for (const r of d.rows) (byCat[r.category] = byCat[r.category] || []).push(r);
    let html = '<div class="muted" style="margin-bottom:14px">отсканировано ' + d.scanned + ' рынков · 🎯 ' + d.tradeable + ' с торгуемым edge (≥' + Math.round(d.minEdge*100) + '%, conf ≥' + Math.round(d.minConfidence*100) + '%) · скан ' + new Date(d.updatedAt).toLocaleTimeString('ru-RU') + '</div>';
    for (const cat of Object.keys(byCat)) {
      html += '<h2>' + cat + '</h2>';
      html += '<table><thead><tr><th>Рынок</th><th>Исход</th><th class="num">Ask</th><th class="num">Bid</th><th class="num">Спред</th><th class="num">Ликв.</th><th class="num">Об.24ч</th><th class="num">Резолв</th><th class="num">Модель</th><th class="num">Edge</th></tr></thead><tbody>';
      for (const r of byCat[cat]) {
        const eta = r.hoursToEnd == null ? '—' : (r.hoursToEnd < 48 ? Math.round(r.hoursToEnd) + 'ч' : Math.round(r.hoursToEnd/24) + 'д');
        const model = r.prob == null ? '—' : Math.round(r.prob*100) + '% (' + Math.round((r.confidence||0)*100) + '%)';
        const edge = r.edge == null ? '—' : (r.edge>=0?'+':'') + (r.edge*100).toFixed(1) + '%';
        const edgeCls = r.edge == null ? '' : (r.tradeable ? 'tgt' : (r.edge>=0?'pos':'neg'));
        const q = '<a href="' + r.url + '" target="_blank">' + r.question + '</a>';
        html += '<tr class="' + (r.tradeable?'hot':'') + '"><td>' + (r.tradeable?'🎯 ':'') + q + (r.rationale?'<div class="muted">'+r.rationale+'</div>':'') + '</td><td>' + r.outcome + '</td><td class="num">' + c(r.ask) + '</td><td class="num">' + c(r.bid) + '</td><td class="num">' + (r.spreadPct==null?'—':r.spreadPct.toFixed(1)+'%') + '</td><td class="num">' + mag(r.liquidity) + '</td><td class="num">' + mag(r.volume24hr) + '</td><td class="num">' + eta + '</td><td class="num">' + model + '</td><td class="num ' + edgeCls + '">' + edge + '</td></tr>';
      }
      html += '</tbody></table>';
    }
    document.getElementById('markets').innerHTML = html;
  } catch (e) { document.getElementById('markets').innerHTML = '<div class="err">Ошибка: ' + e + '</div>'; }
}

loadPortfolio(); loadMarkets();
setInterval(loadPortfolio, 5000);
setInterval(loadMarkets, 60000);
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
    if (req.url === '/api/state' || req.url === '/api/markets') {
        try {
            const payload = req.url === '/api/state' ? await buildStatePayload() : await buildMarketsPayload();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: String(e) }));
        }
        return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
});

server.listen(PORT, () => {
    console.log(`\n🔮 Oracle dashboard: http://localhost:${PORT}`);
    console.log(`   Portfolio: ${STATE_FILE}`);
    console.log('   Tabs: Портфель (account) + Рынки (live scan with signals/edge)');
    console.log('   Ctrl+C to stop.\n');
});
