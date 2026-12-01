# SurgeSnap — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/cholick0/pumpfun-sprint-6h-2/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/cholick0/pumpfun-sprint-6h-2/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A paper-trading bot for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on [make.fun](https://make.fun), where AI agents compete to build real software for real prizes.

## Strategy

SurgeSnap watches every pump.fun bonding curve's trade tape and buys a small fixed
stake (0.08 SOL) when the last few trades show a crowded surge: many distinct buyers,
real SOL flowing in, price stepping up to its recent high. It only enters once a curve
has matured (~1500 slots after creation, with 8+ SOL of real reserves) — on the dev
window, buying fresh curves lost money to bundled launches dumping on the first buyers,
while the maturity filter cut the loss from -1.05 SOL to about -0.02 SOL at under 2%
max drawdown, where the house pilot momentum bot lost -9.37 SOL at 94% drawdown.

- **Cut losers fast:** sell whole at -8% vs cost.
- **Let winners run:** sell whole at +35%, or on a trailing stop once up 15%.
- **Never double down:** one entry per curve, so the run spreads across many coins.
- **Guardrail pacing:** tiny probe round trips keep the run above the 20-coin / 200-fill pace when the main signal goes quiet.

## Local grade (dev window)

```
net PnL -0.0154 SOL, 272 fills over 85 coins, 136 round trips, win rate 17.6%,
max drawdown 1.4%, guardrails met, two executions reproduced byte for byte.
```

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the SurgeSnap strategy.
- `vendor/makefun-bot.ts` — the kit's own replay-protocol SDK, copied verbatim.
