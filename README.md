# makefun-pump-replay-dec16

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cryoras/makefun-pump-replay-dec16/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/cryoras/makefun-pump-replay-dec16/reward.svg)](https://make.fun)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`): [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun).

## Strategy

Small, selective, fast in-and-out trading, sized so curve fees (1.25% per side),
2-slot latency and the 1%-of-real-reserve order cap cannot compound into churn:

- **Sniper lottery**: launches aged <= 5 slots with 0.5-25 SOL real reserve, creator
  not sold, creator buy <= 3 SOL, at most 4 distinct early buyers. Stake 0.02 SOL,
  take profit +15%, stop -18%, max hold 20 slots, exit on creator sell.
- **Mature momentum**: curves aged >= 300 slots with 5-50 SOL real reserve, >= 2 SOL
  net inflow over the last 30 slots from >= 6 distinct buyers, price up 10-100% and
  near the window high, inflow accelerating. Initial 0.08 SOL, adds of 0.06 SOL only
  on a +3% price step, up to 0.20 SOL. Take profit +25%, stop -15%, max hold 400 slots.

Risk caps: at most 60 attempted mints (paced from 35 to 60 over the first 3 hours),
one entry per mint ever, at most 4 main positions, total exposure <= 1.2 SOL, no new
entries below 9.3 SOL equity. Guardrail round trips are covered by main trades, with
tiny 0.012 SOL probe round trips (max 30 attempts) only if completed trips lag pace.
Buys are never retried; sells retry with exponential slot backoff and are chunked
under the curve's real reserve so an exit cannot wedge in a reject loop.

Deterministic: no clock, environment or randomness; elapsed time comes from event
block times in the replay data.

## Layout

- `main.ts` entrypoint run by the grader (`node /bot/main.ts`)
- `strategy.ts` the strategy
- `vendor/makefun-bot.ts` the kit SDK shim, vendored byte for byte
- `BUILD-REPORT.md` offline research and dev-grade numbers

Paper money only; no real funds are traded.
