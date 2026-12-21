# Breadth-Scaled Momentum Rotation

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Oksidasi13/sol-1h-bar-dec21/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Oksidasi13/sol-1h-bar-dec21/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for the Solana 1H Bar Paper Sprint on
make.fun. It speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout
(`hello`, then one `batch` of hourly bars at a time, answered with one reply
of `orders` per batch) using only the Node standard library.

## Strategy

- Scores every symbol by volatility-normalised momentum: 6h/12h/24h returns
  plus a 12-vs-36 EMA trend term, with a penalty for an overheated RSI and
  for prices stretched far above the fast trend.
- Holds only the top four strong scores that are at/above their slow trend
  (or rebounding sharply through the fast EMA), with weights proportional to
  score and capped at 24% each; weight freed by the cap is redistributed to
  uncapped picks so total exposure reaches its target.
- Scales total exposure by market breadth — the share of symbols above their
  36h EMA and the median 24h return — raised to the 1.5 power with no floor,
  so it is near-fully invested only in a broad uptrend and light or in cash
  when the tape falls.
- Rebalances toward target weights every 12 tradable bars, ignoring deltas too
  small to survive fees, with a buy-only top-up halfway through each cycle so
  sell proceeds are redeployed without waiting a full cycle; between
  rebalances each position is guarded by a -2.5% hard stop, a -3% trailing
  stop, and a half take-profit at +6%.
- With no warm-up history it starts from a broad basket and rotates once the
  momentum scores have enough bars behind them.

No clock, randomness, environment or network is read: the same bar stream
always produces the same orders.
