# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/s8fr2hf/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/s8fr2hf/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A dip-and-ride scalper for the BTC 24-hour bars race. It buys sharp cbBTC dips in $100 slices (up to $1,000) and holds for the multi-hour move — take profit +250 bps, a 150 bps trailing stop, steep-slide and 240-bar hold-cap exits — with a small scout tier that probes mild dips and strong trends until 20 fills are in, then stops paying its churn tax. No new entries in the last 60 bars, so a late dip is never flattened before it can bounce. Deterministic: every decision comes from the bars and the account only, no clock, no randomness, at most one order per bar. Dev window: +30.85 USDC on 91 trades, max drawdown 0.92%.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot ../btc-race-24h-20261201-1800 --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=hwnj64tj&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
