# BTC scalp race bot

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg) ![rank](https://make.fun/badge/btc-race-4h-20261201-1000/alpha-working/btc-race-4h-20261201-1000/rank.svg) ![reward](https://make.fun/badge/btc-race-4h-20261201-1000/alpha-working/btc-race-4h-20261201-1000/reward.svg)

Core-hold trading bot for the make.fun BTC 4-hour scalp race on 1-minute
bars (bars-replay/v1). It holds a 95% core position for drift capture,
rebalances with minimum-notional tranches to meet the trade-count bar at
the lowest cost the harness allows, and cuts exposure if equity drawdown
exceeds 12%. Deterministic: no randomness, no clock reads, no network.

Entry point: `main.ts` (protocol shim vendored at `vendor/makefun-bars.ts`).
