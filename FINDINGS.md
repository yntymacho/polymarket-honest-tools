# Polymarket — honest findings & what's actually built

This repo set out to find a **real money edge** on Polymarket. Below is the
honest record of what was tested and what was concluded — written to the same
bar the project insisted on throughout: *trustworthy results over inflated P&L.*

## TL;DR

> Two serious, honestly-executed avenues — a calibrated **weather** model and
> **copy-trading** — both came up **empty or negative after realistic costs**.
> Where the data is accessible and the markets are liquid, Polymarket is
> efficient, and the apparent edges evaporate under real execution
> (bid-ask spread, slippage, thin books). **No reliable retail edge was found.**
>
> The real, lasting value here is the **tooling** (honest cockpit, dashboard,
> calibration pipeline, copy-trade validator) — and the fact that it
> *correctly tells you not to bet real money*.

## 1. Weather edge — investigated exhaustively, no alpha

Built a full pipeline (`weather/`, across several sessions): per-city forecast
calibration over **46 cities**, a CNN forecast-error model, a held-out quality
gate, and honest market-making backtests.

- Calibration beats the naive formula on **Brier** (−20–28% held-out); the CNN
  beats the calibration by a further +13%. **But none of it clears the bid-ask
  spread** versus the real CLOB ask → 0 tradeable edges after costs.
- The one structural edge (intraday "floor" — the daily high only rises) is
  **killed by the 12:00Z market close** for Europe/Americas (markets close
  before the daily high is set).
- Early-only market-making showed the *only* positive signal
  (+0.02–0.03 / $1) but on a ~1-week sample = likely noise, never confirmed.

**Verdict: no reliable weather alpha.** The pipeline works and honestly
concludes "don't trade." (Full detail in the weather-project notes.)

## 2. Copy-trading — built an honest validator, negative after slippage

`src/copytrade/` — a from-first-principles validator that avoids the traps of
the older `findBestTraders` / `scanBestTraders` scripts (survivorship bias,
fantasy fills, hardcoded capital). It discovers a neutral universe of active
wallets, simulates a fixed-stake copy with **worse-than-trader fills** and
**real settlement**, splits history into an older period **A** and newer **B**,
and asks: *does looking good in A predict B (out-of-sample)?*

Run on 40 top markets → 70 discovered wallets:

- **~50 of 70 were burner/tiny accounts** (< $2k portfolio) — the "active"
  population is mostly bots/dust, not copyable traders.
- Most real-size wallets had **0 settled trades** (positions still open) → copy
  PnL undefined in the window.
- The wallets with enough settled history had a cohort mean realized copy-ROI of
  **A −2.8% / B −2.5%** — copying them **loses money after slippage**, in both
  periods. The apparent "winners" were dominated by unrealized open marks
  (openMark 107–472%).

**Verdict: no demonstrable copy edge** in this honest test. You can't reliably
get the sharp wallets' fills, and the broad active population isn't profitable
to copy.

## 3. What IS built and genuinely useful

| Module | What it is |
|---|---|
| `src/oracle/` | **Oracle Cockpit** — DEMO prediction-market trader. Real order-book fill simulation, free-data signals (CoinGecko / open-meteo + weather calibration), fractional-Kelly value betting, paper engine, journal. `npm run oracle:snapshot \| oracle:auto \| oracle:report \| oracle:trade \| oracle:selftest` |
| `src/oracle/dashboard.ts` | Web cockpit (`npm run oracle:dash`, :4100) — portfolio + live market scan with signals/edge. `start-oracle-dash.bat` keeps it up. |
| `src/copytrade/` | **Honest copy-trade validator** — out-of-sample persistence test with realistic fills. `npm run copytrade` |
| `weather/` | Calibration + CNN forecast pipeline (separate; concludes "no edge"). |
| `src/scripts/` | Original copy-trading bot scripts (find/scan traders, simulate). Useful but biased — prefer `copytrade` for validation. |

All of it is **demo / read-only by design** — no module touches real funds.

## 4. Honest caveats (what this does NOT prove)

- It doesn't prove *no* copyable trader exists anywhere — only that the
  discoverable, real-size, settled-history population isn't profitable to copy
  after slippage. A cleaner test on fully-resolved older windows could enlarge
  the cohort, but the prior (and the weather result) point the same way.
- Markets *can* be beaten by genuine private information, latency, or
  capital-heavy market-making — none of which a free-data retail bot has.

## Bottom line

The trustworthy answer is the valuable one: **don't bet real money chasing a
free edge here.** Keep the tooling for learning, demo trading, and honest
research — it's good, and it won't lie to you about P&L.

---

## Update 2026-06-12: Telegram signal-seller test ("POLY INTEL" bot)

Built a demo copier (gramjs listener -> parser -> real-book fills) for a paid
Telegram signal bot, validated it three independent ways, then deleted the
module per decision below. Key numbers, preserved for the record:

- **Backtest of the bot's own signal history** (41 opens, 34 resolved, 1 day):
  copying $5/signal at the signal's own quoted price = **-4.4% of turnover**;
  with a realistic 3-5c late entry = -9% to -12%. Every filter scenario
  (dedup, "Winrate>=90%" labels, liquidity) stayed negative; the bot's own
  quality labels were *anti*-predictive (-18.4%).
- **Cherry-picking proven numerically**: the bot sent 24/24 "closed in profit"
  messages while 38% of its real signals lost.
- **Source wallets** (from the bot's own profile links) are HFT/arb bots
  (1.5-3k trades/day, frequently buying BOTH outcomes of one market; e.g.
  swisstony +$8.8M all-time). Their edge is speed+arb — physically not
  copyable via Telegram messages.
- **Live demo** (11h, 15 trades, $800 deployed): equity -20% mark-to-market,
  matching the backtest's expectation.

**Verdict: subscription-funnel, not alpha. Copying loses money even with
perfect fills. Module deleted; one day and $0 real money spent finding out.**

---

## Update 2026-06-26: Path A — stale-quote sniping as a sharp taker (CRYPTO = dead)

New thesis: stop competing with the market maker, instead pick off his *stale*
quotes when Polymarket lags a faster external feed. Vertical tested first:
**crypto** — daily "Bitcoin/Ethereum Up or Down" markets resolve on Binance
BTC/USDT spot, so Binance WS is the *exact* free reference feed (cleanest possible
measurement). Tooling in `src/snipe/` (all read-only, no key, no orders):

- `collect.ts` (`npm run snipe:collect`) — passive dual-feed collector (PM CLOB
  book + Binance spot) on one monotonic clock → JSONL in `snipe-journal/`.
- `analyze.ts` (`snipe:analyze`) — lead-lag + reaction-delay.
- `sim.ts` (`snipe:sim`) — economic snipe simulator: fair value = where PM itself
  reprices to (no model), honest order-vs-cancel race, mark at fixed horizon,
  net of the 0.072·p(1−p)/sh crypto taker fee (1.8% peak).

Measured on the Ashburn (US-east) VPS — **2.4 ms TCP RTT to Polymarket's CLOB**,
i.e. the *optimistic* co-located latency, far better than retail. Collected ~22 h
incl. the June-26 16:00Z resolution window.

- **Lead-lag corr weak (~0.07)**; reaction-delay had a tail (median 180 ms, p90
  ~2 s) which *looked* promising — but the economic sim killed it.
- **Sim (most optimistic settings): negative at exploitable frequency.** ETH 3 bps
  trigger −4.2% (CI95 entirely below 0, n=153, win 17%); BTC 3 bps −0.3…−0.6%.
  Every "positive" cell was a high trigger (8–12 bps) with n=2–14 and CI spanning
  0 = noise, not edge.
- **Key insight: latency is NOT the bottleneck.** Fills barely drop from 2 ms to
  50 ms — I *can* grab the stale quotes; they simply aren't mispriced enough to
  beat spread + 1.8% fee + adverse selection. Same wall as MM/copy-trade: RN1's
  edge is infrastructure + inventory, not a copyable information lag.

**Verdict: Path A on crypto is dead.** $0 spent. Moving the same harness to
**sports (World Cup 2026)** — liquid live match markets ($1–9M/market), discrete
goal gaps (vs crypto's smooth function), and a lower **0.75%** taker fee. The open
question there is purely the *feed race* (can a cheap feed learn of a goal before
PM reprices) — assessed before any spend.

---

## Update 2026-06-27: Path A sports — free feed (ESPN) too slow, dead

Built `src/snipe/sportcollect.ts` (PM live-match book + ESPN fifa.world scoreboard
poll) and `sportanalyze.ts`. Collected the full World Cup 2026 slate of 2026-06-26
(6 matches, ~21 goals). For each isolated goal with a real moneyline move, compared
when ESPN reported the score vs when PM's book repriced (50%-transition), both on one
monotonic clock:

- **5/5 clean goals: PM repriced 43–100 s BEFORE ESPN showed the goal** (median
  Δt = −53 s). Jumps were large and correct (Spain +25¢ in a tight game, France
  +13¢, Senegal +12¢).
- This is the *inverse* of the Path A thesis: PM does not lag — **PM is ~1 minute
  AHEAD of the free public feed.** ESPN's scoreboard is a media product, hopelessly
  slow for sniping.

**Verdict: free-feed sports sniping is dead.** Beating PM needs a feed faster than
PM (already near-real-time) — a paid pro feed (Betfair stream, ~£299) — which is
exactly the infrastructure RN1 has: the same wall. Recommendation: don't spend; PM
is demonstrably fast and efficient on these markets. $0 spent. (n=5, one blowout-heavy
night; direction unanimous and consistent with how ESPN scoreboards behave. A v1
analyzer gave window-contamination artifacts on goals <2 min apart — fixed with
isolation + robust baselines before drawing this conclusion.)

### Path A overall
Stale-quote sniping tested on its two cheap verticals — **crypto** (PM reprices
spot in ms; economics, not latency, is the wall) and **sports** (PM is ~1 min ahead
of the free feed). Both dead without paid pro infrastructure. Consistent with every
prior result: on liquid Polymarket markets the edge belongs to fast, capitalized,
diversified market-makers — not a free-data retail taker.
