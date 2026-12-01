# BTC scalp race bot

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg) ![rank](https://make.fun/badge/btc-race-4h-20261201-1000/alpha-working/btc-race-4h-20261201-1000/rank.svg) ![reward](https://make.fun/badge/btc-race-4h-20261201-1000/alpha-working/btc-race-4h-20261201-1000/reward.svg)

Dip-ladder core trading bot for the make.fun BTC 4-hour scalp race on
1-minute bars (bars-replay/v1). It holds an 85% core position for drift
capture, adds exposure in two rungs when price falls 0.5% and 1.0% below
its 60-bar high, caps exposure at 40% only after a 10% equity drawdown
with a confirmed 2-hour downtrend, and meets the trade-count bar with
paired minimum-size sell/buy filler that nets exposure to zero.
Deterministic: no randomness, no clock reads, no network.

Entry point: `main.ts` (protocol shim vendored at `vendor/makefun-bars.ts`).
