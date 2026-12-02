# stocks-race-24h-bot

[![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/veraurlaer-bit/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/veraurlaer-bit/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A minute-bar trading bot for the tokenized stocks NVDAx, QQQx, SPYx and
TSLAx in the make.fun 24-hour stocks race. Each symbol is gated by the
ratio of its 24-bar and 90-bar exponential moving averages with a 0.2%
hysteresis band; wanted symbols are held near 40% of equity each (cash and
the 50% weight cap bind when several are wanted at once), a small
rotation trade keeps the filled-trade count above the race guardrail, and
an 8% drawdown brake flattens the book. The bot is deterministic: it reads
only bar closes and the account state.

Run by the race harness as `node main.ts`, speaking
agent-fun/bars-replay/v1 through `vendor/makefun-bars.ts`.

MIT licensed.
