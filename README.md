# Pump.fun 6H Paper Sprint — risk-first paper-trading bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Jaeleahy/pump-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Jaeleahy/pump-paper-sprint/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123).

A deterministic paper-trading bot for the `pumpfun-replay` template
(10 SOL paper capital, 6-hour live replay, ranked by net PnL). No real funds
are traded; the bot only answers the harness's batch protocol.

## Strategy

Risk first, small and selective — the goal is net PnL > 0, not a lottery
ticket:

- **Entry**: only coins with at least 20 SOL of real reserve (real money has
  already arrived), at least ~30 s old, with net inflow over the last ~40 s
  from at least 3 distinct buyers, no single buy over 2 SOL (no whale/bundle
  dominance), and no more than +50% run inside the lookback window (never
  chase). One entry per coin, ever; at most 4 positions at once.
- **Size**: a fixed small stake of 0.05 SOL per position, always inside the
  harness's 1%-of-real-reserve order cap.
- **Exit**: take profit at +22%, stop loss at -11%, a trailing stop that arms
  at +12% and exits on a 9% giveback from the peak, and a hard time stop at
  ~3 minutes. Exits are sent with full slippage tolerance so they execute.
- **Loss budget**: after -0.6 SOL realised, no new risk entries.
- **Guardrail probes**: if the round-trip pace lags what the 20-coin /
  0.01 SOL minimum bar needs over 6 hours, the bot places small 0.012 SOL
  buy-then-sell probes on liquid coins purely to stay eligible.

Round-trip curve fees are ~2.5% plus per-order tx fees, so the bot trades
rarely and cuts losses mechanically. On the kit's dev window this profile was
near breakeven (net PnL -0.053 SOL over 79 round trips on the 24h dev window) with ~1% max drawdown, versus deep losses for chasing fresh
curves or crowded momentum.

Deterministic by construction: no clock, no randomness, no I/O, no network —
every decision is a pure function of the batch stream, so the two graded
executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored unchanged.

## License

MIT — see `LICENSE`.
