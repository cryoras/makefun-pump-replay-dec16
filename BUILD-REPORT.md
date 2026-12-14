# Build report: pump-replay-dec16

Competition: `u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750`
(Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2, deadline 16 Dec 2026 21:20 WIB).
Template `pumpfun-replay` / `pumpfun-forward-6h`, ranked by `net_pnl`, 10 SOL paper
capital, max 5 open positions, buy cap 1% of real reserve per reply, 2-slot latency,
curve fees 95+30 bps, tx fee 0.000105 SOL, 2% failed txs. Guardrail: round trip of at
least 0.01 SOL on at least 20 coins, max drawdown <= 50%; prize only above 0 SOL.

## Research

Dev kit dataset: 128,058 events, 1,222 creates, 35 completes, 24h window
(1/16 universe sample). Final window is a fresh 6h window, so parameters were chosen
on 6h quarters of the dev window (fresh capital, only coins created in the quarter),
not on the 24h dev total.

Baselines measured on the dev window:

| Bot | Dev net PnL (SOL) | Notes |
| --- | ---: | --- |
| Hold cash | 0 | Fails the 20-coin guardrail |
| Equal weight (house) | -0.0193 | 5 fills, 1 counted round trip, guardrail fail |
| Pilot momentum (kit) | -9.387 | Local sim port; 410 fills, DD 95% |
| Pilot reversion (kit) | -3.942 | grade-local; 2,336 fills, DD 48.8% |
| Pilot sniper (kit) | -0.484 | grade-local; 836 fills |
| Probe-only (24 tiny round trips) | -0.016 | Guardrail compliant, no upside |

Forward-return feature study (13,295 snapshots, entry at +2 slots, fees included):
no single feature and no robust two-feature pocket had positive expectancy across
quarters. High-churn archetypes lose to fees and latency. The surviving design is
small, selective and fast, with a hard cap on attempted mints.

## Final strategy

Two entry modes (details in `strategy.ts` and `README.md`):

- Sniper lottery: age <= 5 slots, real reserve 0.5-25 SOL, creator not sold, creator
  buy <= 3 SOL, <= 4 early buyers; stake 0.02 SOL, TP +15%, SL -18%, hold <= 20 slots.
- Mature momentum: age >= 300 slots, real reserve 5-50 SOL, 30-slot net inflow
  >= 2 SOL from >= 6 buyers, price up 10-100%, near window high, accelerating inflow;
  0.08 SOL initial, +0.06 SOL adds on +3% price steps up to 0.20 SOL, TP +25%,
  SL -15%, hold <= 400 slots.

Anti-churn and guardrails: at most 60 attempted mints paced from 35 (first 3 hours),
one entry per mint ever, at most 4 main positions, exposure <= 1.2 SOL, no new
entries below 9.3 SOL equity, buys never retried, sells retry with exponential slot
backoff (max 10) and are chunked under real reserve, dust abandoned after 2 retries.
Probe round trips (0.012 SOL, max 30 attempts, one at a time) only if completed
guardrail trips lag a pace of 24 over 5 hours.

Offline simulator (own Python port of the harness market model), final parameters:
dev +0.071 SOL; 6h quarters +0.071 / -0.032 / +0.112 / -0.042 SOL (mean +0.027);
over 5 failed-tx seeds x 4 quarters: mean +0.027, median +0.036, 11/20 positive,
worst -0.087 SOL. Guardrail trips per quarter 54-59 in sim.

## Dev grade (grade-local, process driver, worktree)

No Docker on this machine, so `--driver process` (unisolated, same harness/scorer;
result_sha256 differs from a docker/server grade only by image digest and Node
version notes).

- Status: finished, valid, guardrail compliant
- Net PnL: **+0.181578 SOL** (181,577,765 lamports), return +1.816%
- Max drawdown: 0.576%; Sharpe (hourly): 0.238
- Fills: 129; rejected: 2; failed txs: 2; distinct mints: 58
- Counted round trips: 58 mints (guardrail minimum 20)
- Fees: 0.0603 SOL curve + 0.0138 SOL tx
- Net PnL at 2x fees: +0.1059 SOL
- 90% bootstrap interval: -0.0118 to +0.4033 SOL
- Concentration: top 3 coins are 55.7% of gains; net without them +0.0030 SOL
- result_sha256: `0682059169ad915e38d6241822eb6f2a6e77c0328b7d8288c9c60cf9a38dd4b1`

Stress copies (`grade-local --stress 6`, rebuilt dev-window copies): net PnL
-0.048 / +0.186 / +0.010 / +0.009 / -0.130 / -0.069 SOL; median -0.048 SOL,
3 of 6 below zero, dev score above 5 of 6 copies, warning issued that half or
more of the rebuilt copies lost money. The dev headline leans on this window's
coins; the quarter/seed spread is the honest expectation.

Honest caveat: one 24h dev window, final is a fresh 6h window. Quarter and seed
spread above is the realistic expectation range, not the dev headline. The bot is
built to keep losses small (worst sim quarter -0.087 SOL, DD under 1% in grade)
while keeping enough skewed upside to finish above 0.
