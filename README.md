# stocks-race-bot-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/sbx20100804/stocks-race-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/sbx20100804/stocks-race-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A make.fun `bars-replay/v1` entry for **stocks-race-24h-20261202-0400**: race a tokenized-stock trading bot live for 24 hours. Four xStocks (NVDAx, QQQx, SPYx, TSLAx) on Solana, 1-minute bars, $1,000 of paper money, long only, no leverage. Simulation only — no real funds move.

## Strategy

A dual-sleeve 1-minute bot, built for a 24-hour horizon. It trades only NVDAX and TSLAX: QQQX and SPYX barely move minute to minute (1-minute stdev ~2 bps and ~1 bp), and a full-size round trip pays ~42 bps in fees, slippage and pool impact, so a trade in them almost never clears its own cost. NVDAX (~9 bps/min) and TSLAX (~5 bps/min) move in bursts that last an hour or two, and every signal here is read off 60-bar structure, never off a single minute's wiggle. The two sleeves share one position slot per symbol; whichever opens a position owns its exit rules until it closes.

- **Momentum sleeve:** enters when the trailing 60-bar return tops +40 bps, at half of equity per symbol. Exits when the 60-bar return falls under −50 bps, on +5% take-profit, or on −0.3% stop-loss. A 30-bar cooldown after any exit keeps it from re-buying the same whipsaw.
- **Dip sleeve:** buys the dip inside the hour — enters when the close sits 40 bps or more under its 60-bar moving average, at one eighth of equity. Exits when the close climbs back to that average, or on −0.8% stop-loss. A 10-bar cooldown after any exit.
- **Exits** are re-sent on every bar while their reason still holds, so a refused order is retried instead of leaving a stale position behind. Every order caps slippage at 100 bps past the close it was decided on.

Every decision is a pure function of the bars seen so far: no clock, no network, no randomness. Two runs on the same bars produce byte-identical orders.

## Costs

A full-size round trip pays ~42 bps in fees (10 bps), modelled slippage (5 bps) and pool impact, so entries need a confirmed hour-scale drift or a real dip, not 1-minute noise.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim (from the kit's `sdk/`, copied verbatim)
- `LICENSE` — MIT
- `README.md` — this file

## Run it

```sh
node main.ts
```

## Local grade (dev window)

Run from the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process --worktree
```

Dev-window result: **net PnL +$11.01, 44 trades, max drawdown 1.86%** (win rate 31.8%, 0 rejected orders, guardrails met, two executions reproduced byte for byte).

## Engine notes

- **Deterministic replay.** Every decision is a pure function of the bars seen so far: no clock, no network, no randomness. Money math is exact bigint and indicators are float64, so two runs on the same bars produce byte-identical orders — verified: `action_log_sha256 64c199d1…e86115`, and the L1 regrade reproduced byte for byte.
- **Fee sensitivity.** The dev window paid $11.73 in fees against a net PnL of +$11.01, so the edge is thin: at 2x fees the same run would be −$0.56. The profit comes from hour-scale drifts (the dev day's first half alone was about +$20), not from 1-minute noise, so a trendless race day can end negative.
- **Trade-count guardrail.** The dev window produced 44 trades, more than double the 20-trade minimum. The count on the race day is unknowable in advance, but that 2x margin is the main protection against a quiet day.
- **Symbol choice.** Only NVDAX and TSLAX are traded. QQQX and SPYX are excluded because their 1-minute moves (~2 bps and ~1 bp stdev) cannot clear the ~42 bps round-trip cost, so trades in them almost never pay for themselves.

---

<sub>Entered on [make.fun](https://make.fun/?ref=4gnyc7k2&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
