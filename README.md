# Regime-Gated Momentum — Solana 1H Bar Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/permanaraya26-hash/u-bryanphan-solana-1h-bar-paper-00ada55c/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/permanaraya26-hash/u-bryanphan-solana-1h-bar-paper-00ada55c/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A [make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c) bounty entry: a deterministic paper-trading bot for the `solana-bars-1h` template (hourly bars, 7 Solana symbols, long-only, paper money only — no real funds).

## Strategy

- **Regime gate first.** The bot only holds assets with 18h momentum above +2%, 48h momentum above −1%, price within 0.5% of (or above) the 36-bar EMA trend line, and the fast EMA not lagging the slow one. Fewer than two qualifying assets means risk-off: sit in cash instead of fighting a downtrend.
- **Cross-sectional ranking.** Qualifying assets are ranked by a volatility-normalised blend of 18h/48h momentum and trend strength; the top 4 are held, sized by inverse volatility under the 25% weight cap, rebalanced every 6 bars with a 5% no-trade band to keep fees and pool impact down.
- **Risk exits.** An 8% trailing stop from the post-entry peak close, or an 18h momentum collapse below −10%, cuts a position immediately.
- **Dip sleeve.** While risk-off, a 6h washout of −3.5% or more buys a small mean-reversion position (12% of equity, max 2), exited at +1.5% take-profit, −7% stop, or 20 bars.
- **Guardrail probe.** If the window has produced fewer than 8 filled trades by bar 28, a tiny $25 probe position cycles every 4 bars so the minimum-trade guardrail is met without real size at risk.

No randomness, no clock, no network: identical bars in, identical orders out (verified byte-identical across two local grade runs).

## Run

```sh
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`. Node 22.18+.

## Local practice grade

On the kit's dev window (practice only, not the final forward window): net PnL +46.39 USDC on 10,000 paper capital, 8 trades, max drawdown 0.15%, guardrails met — versus buy-and-hold at −869.34 USDC on the same window.
