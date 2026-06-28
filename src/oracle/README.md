# 🔮 Oracle Cockpit — Polymarket prediction-market trader (DEMO)

A **Claude-in-the-loop, demo-only** cockpit for trading **predictions on anything**
Polymarket lists — crypto, weather, politics, stocks, sports, the economy.

It's a "Frankenstein" that fuses three ideas:

1. **The bybit cockpit pattern** (`src/bybit/`) — snapshot → decide → execute → journal.
2. **FinceptTerminal-style free data connectors** — independent probability signals
   from CoinGecko (crypto) and open-meteo (weather) to find mispriced markets.
3. **Realistic paper fills** — every order is simulated by walking the **real**
   Polymarket CLOB order book, so slippage and liquidity behave like the live
   market. No private key, no wallet, **no money ever moves.**

## Why it's trustworthy (not a fantasy backtest)

- Fills walk the live order book level-by-level → real average price, real
  slippage, real partial fills when the book is thin.
- Signals report their **own confidence** and the policy only auto-bets when an
  independent estimate says an outcome is genuinely underpriced (edge = model
  probability − ask). When there's no edge, it does nothing — and says so.
- Settlement pays winning shares $1 and losing shares $0, exactly like Polymarket.

## Commands

```bash
npm run oracle:snapshot   # read-only briefing: top markets per category + signals + edge
npm run oracle:auto       # 24/7 autopilot (DEMO): scan → value-bet → manage → journal
npm run oracle:report     # track record: equity, PnL, win rate, open positions
npm run oracle:dash       # web dashboard at http://localhost:4100
npm run oracle:selftest   # deterministic money-math self-test (no network)

# discretionary / Claude-in-the-loop manual trade (fills on the live book):
npm run oracle:trade -- buy   <slug|conditionId> <outcome|index> <usdt>
npm run oracle:trade -- close <slug|conditionId> <outcome|index>
```

Example:

```bash
npm run oracle:trade -- buy nba-sas-nyk-2026-06-08 Spurs 30
npm run oracle:trade -- close nba-sas-nyk-2026-06-08 Spurs
```

## How the autopilot decides (each cycle)

1. **Settle** any held position whose market has resolved (pay $1 / $0).
2. **Manage** open positions — take-profit, stop-loss, signal-fade, pre-expiry close.
3. **Mark-to-market** equity from live bids; update the daily-loss kill-switch.
4. **Scan** markets across categories; for each, attach the real book + a signal.
5. **Open** when `signalProb − ask ≥ minEdge` and confidence ≥ `minConfidence`,
   sized by **fractional Kelly** capped by per-position / cash / exposure limits.

All of it is tunable live via `oracle-journal/oracle-policy.json` (reloaded each
cycle) and `ORACLE_*` env vars (see `.env.example`). Defaults are conservative.

## Signals (the data-connector half)

| Market type | Source | Estimate |
|---|---|---|
| crypto "reach $X by …" | CoinGecko spot | lognormal terminal-price probability |
| crypto daily up/down | CoinGecko 24h | weak momentum tilt (honest near-coinflip) |
| weather "high temp > X°" | open-meteo | forecast vs threshold, normal CDF |
| everything else | — | no signal → left to the human / Claude |

## Files

| File | Role |
|---|---|
| `config.ts` | env-driven config (demo-only by construction) |
| `gamma.ts` | Gamma API client: fetch/normalize/categorize markets, detect resolution |
| `clob.ts` | CLOB order book + realistic buy/sell fill simulation |
| `signals.ts` | free external-data probability estimates (CoinGecko, open-meteo) |
| `paper.ts` | virtual bankroll, positions, settlement, mark-to-market |
| `policy.ts` | pure `decide()` — value-betting rules + Kelly sizing |
| `snapshot.ts` | read-only cross-category briefing |
| `autopilot.ts` | the 24/7 demo loop |
| `trade.ts` | manual / discretionary demo trade |
| `report.ts` / `dashboard.ts` | track-record CLI / web view |
| `selftest.ts` | deterministic money-math checks |

> **Demo only.** There is deliberately no live-order code path. This cockpit
> never touches real funds.
