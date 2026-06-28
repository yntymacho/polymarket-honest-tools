# Honest Polymarket & On-Chain Research Tooling

> Prediction-market and on-chain trading tools built to one rule:
> **trustworthy results over inflated P&L.** They simulate real fills, real
> fees, and real settlement — and they'll tell you when there's *no edge*,
> instead of selling you one.

![mode: demo / read-only](https://img.shields.io/badge/mode-demo%20%2F%20read--only-blue)
![touches real funds: no](https://img.shields.io/badge/touches%20real%20funds-no-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-Node%2022-3178c6)

Most "copy the top Polymarket wallet" and "pump.fun alpha" tools quietly assume
fantasy fills, survivorship-biased leaderboards, and unrealized open marks. This
repo does the opposite: it's a from-first-principles **validator** that asks the
only question that matters — *does the apparent edge survive realistic execution
and hold out-of-sample?*

Spoiler from the honest record below: usually it doesn't. That's the point.

---

## What's inside

| Module | What it does |
|---|---|
| **`src/copytrade/`** | Copy-trade validator. Discovers a neutral universe of active wallets, simulates fixed-stake copying with **worse-than-trader fills** + real settlement, splits history into period **A** (older) and **B** (newer), and tests whether looking good in A predicts B. |
| **`src/pumpfun/`** | On-chain wallet scanner. Solana `logsSubscribe` collector + ranker for pump.fun wallets (no API key — decodes anchor events straight from tx logs). Survivorship-aware win-rate scoring, not raw "whale bought" alerts. |
| **`src/oracle/`** | Oracle Cockpit (demo). Paper prediction-market trader: real order-book fill simulation, free-data signals, fractional-Kelly value betting, journal. No module touches real funds. |

Each module has its own README. The honest research write-up is in
[`FINDINGS.md`](./FINDINGS.md).

---

## The honest findings (this is the point)

These tools were pointed at real markets. Here's what they actually concluded —
preserved verbatim, negative results included:

**Copy-trading** — 40 top markets → 70 discovered wallets:
- **~50 of 70 were burner/dust accounts** (< $2k) — the "active" population is
  mostly bots, not copyable traders.
- Wallets with enough settled history had a cohort realized copy-ROI of
  **A −2.8% / B −2.5%** — copying loses money after slippage in *both* periods.
- The apparent "winners" were dominated by **unrealized open marks** (107–472%) —
  exactly the trap naive leaderboards fall into.

**Telegram signal seller ("90% winrate" bot)** — backtested its own signal history:
- Copying at the bot's *own* quoted prices = **−4.4% of turnover**; with a
  realistic 3–5c late entry, **−9% to −12%**.
- It posted 24/24 "closed in profit" messages while **38% of its real signals
  lost.** Source wallets were HFT/arb bots — not copyable via Telegram.

**Stale-quote sniping** — measured from a co-located VPS (**2.4 ms RTT** to the
CLOB):
- Negative at exploitable frequency (ETH 3 bps trigger **−4.2%**, CI95 below 0).
- **Latency is not the bottleneck** — you *can* grab the stale quotes; they
  simply aren't mispriced enough to beat spread + fees + adverse selection.

> The lasting value isn't a money printer — it's tooling that **correctly tells
> you not to bet**, and shows its work.

---

## How the validator avoids the usual traps

| Common tool | This validator |
|---|---|
| Leaderboard PnL incl. open positions | **Only settled trades** count |
| Assumes you get the trader's price | **Worse-than-trader fills** (slippage modeled) |
| Survivorship-biased "top wallets" | **Neutral active-wallet universe** discovery |
| One in-sample backtest | **Out-of-sample A→B persistence** test |

---

## Quickstart

```bash
npm install
cp .env.example .env       # optional — every module has sane defaults, no key needed

npm run copytrade          # honest out-of-sample copy-trade validation
npm run pump:collect       # on-chain pump.fun collector (Ctrl+C to stop)
npm run pump:analyze       # then rank the collected wallets
npm run oracle:report      # demo cockpit snapshot
```

All modules are **demo / read-only by design** — no order placement, no key
custody, no real funds.

---

## Work with me

I build custom crypto/trading **data + automation** tools — scrapers, copy-trade
& alert bots, signal parsers, and honest backtests. If you run a Polymarket /
Solana tool and need the data layer done right (and validated, not hyped):

Remote — Slovakia (EU). **[Open a GitHub issue](../../issues)** or DM me on
GitHub ([@yntymacho](https://github.com/yntymacho)) for a fixed-price data
snapshot, a copy-list sanity-check, or a custom scraper/alert bot.

---

## Caveats (what this does *not* claim)

- It doesn't prove *no* copyable trader exists — only that the discoverable,
  real-size, settled population isn't profitable to copy after slippage.
- Markets *can* be beaten by genuine private info, latency, or capital-heavy
  market-making — none of which a free-data retail bot has.
- `FINDINGS.md` is the honest research record; a couple of exploratory
  experiments it references (a calibrated weather model, latency sniping on a
  co-located VPS) lived in a separate private research repo and are summarized
  here rather than shipped as code.

*Built for learning, demo trading, and honest research. It won't lie to you
about P&L.*
