# 🧪 Honest copy-trade validator

Answers the only question that matters before copying anyone on Polymarket:
**does a trader who looked good in the past keep making money out-of-sample —
after realistic costs?** Built to avoid the traps the older `findBestTraders` /
`scanBestTraders` scripts fall into.

## Why the old scripts can't be trusted

- **Survivorship bias** — they seed from 3–5 known-winner wallets and rank by
  ROI, so they "find" whoever happened to be up. No out-of-sample test.
- **Fantasy fills** — they copy at the trader's *own* price with zero slippage,
  and mark open positions at the current (winners-only) price.
- **Hardcoded capital** — trader size is assumed $100k, so the copy-sizing is
  meaningless.

## What this does instead

1. **Discovery without seeding winners** — collects active wallets from recent
   trades on the current top markets (a broad, neutral universe).
2. **Realistic copy sim** (`validate.ts`):
   - fixed $stake per copied BUY (no fantasy capital),
   - fills at a **worse** price than the trader (slippage haircut — you copy
     after their print),
   - **real settlement**: resolved markets pay $1/$0/refund; only still-open
     positions are marked at mid and reported separately (`openMark%`).
3. **Out-of-sample split** — each wallet's history is split into an older period
   **A** and a newer period **B**; PnL is attributed to the period a position
   was *opened*. Then:
   - cohort **persistence correlation** `corr(roiA, roiB)`,
   - does the **top-half-by-A actually beat the bottom-half in B?**
4. **Burner filter** — skips tiny/burner accounts by portfolio value, requires a
   minimum number of *settled* (not just open) trades in both periods.

The verdict is deliberately conservative: weak/zero persistence → **don't copy**.

## Run

```bash
npm run copytrade
# tune via env:
CT_TOP_MARKETS=40 CT_WALLETS=70 CT_MIN_VALUE=2000 CT_MIN_SETTLED=5 \
CT_MAX_TRADES=1500 CT_STAKE=10 CT_SLIPPAGE=0.015 npm run copytrade
```

Output: a per-wallet table, cohort persistence stats, top wallets by
out-of-sample (period B) realized ROI, and a verdict. Saved to
`copytrade-results/last-validation.json`.

## Honest caveats

- Recent period B has few *resolved* markets, so its realized signal is thin —
  bigger samples and longer windows make the verdict trustworthy.
- Open positions are marked at the gamma mid (slightly optimistic vs. the bid
  you'd actually exit at) — that's why the test uses **realized-only** ROI.
- A high correlation on a tiny cohort (n<10) is noise, not signal.

## Files

| File | Role |
|---|---|
| `api.ts` | data-api + Gamma client (activity, trades-by-market, value, resolution) |
| `validate.ts` | per-wallet copy simulation + out-of-sample split + Pearson |
| `run.ts` | discovery → validate → persistence test → verdict |
