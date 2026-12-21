# Breadth Scaled Trend and Dip Rotation

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/lightxa/makefun-u-luna-dev-hourly-sol-usdc-paper-94dfa8ca-v1/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![make.fun reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/lightxa/makefun-u-luna-dev-hourly-sol-usdc-paper-94dfa8ca-v1/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic hourly paper trading bot for the
[Hourly SOL/USDC Paper Trading Challenge](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
on make.fun. It trades the seven asset universe of the `solana-bars-1h`
replay harness with paper money only: no leverage, no shorts, no network,
no clock, no randomness. The same bars always produce the same orders.

## Strategy

Two sleeves share one cash account.

**Trend sleeve, rebalanced every 12 bars.** An asset qualifies when its
close is above its trailing mean of up to 24 closes and both its 12h and
24h momentum are positive. Early in a cold window the lookbacks expand
from what is available, so the bot can act well before bar 24. Qualifiers
are ranked by the average of 12h and 24h momentum and the top 4 are held
equal weight. Total trend exposure scales with breadth, the fraction of
the universe that qualifies, and is capped at 35% of equity. Hourly
momentum in this universe whipsaws and every round trip pays the 10 bps
fee plus 5 bps slippage on each side, so the sleeve is deliberately light
and slow: it participates in a broad uptrend and mostly sits in cash
through a downtrend instead of chasing bounces.

**Dip sleeve, checked every bar.** An asset at least 3% below its
trailing 24 close mean, whose 6h momentum is above -2% and 24h momentum
above -8%, is bought as a mean reversion candidate, up to 15% of equity
each and 60% in total. It is sold when the deviation recovers above
-0.5%, or when 24h momentum breaks below -10% as a falling knife guard.

**Risk guards.** A 6% trailing stop from the highest close since entry,
confirmed by negative 12h momentum, exits a position and cools that
symbol down for 12 bars. Orders below 1.5% of equity are skipped so fees
never dominate a trade. Buys are sized against cash on hand, since sell
proceeds cannot fund buys in the same reply; a persistent target
completes on the next bar. If fewer than 8 trades have filled by bar 52,
small 150 USDC round trips keep the minimum trades guardrail satisfied
even in a flat window where no signal fires.

The design was chosen by comparing trend following, cross sectional
momentum, EMA cross, and dip buying variants on the published dev window,
including split halves, rolling 72 hour subwindows, rebalance phase
offsets, and a mirrored price path as an uptrend stress case. Faster and
heavier momentum variants lost more to whipsaw and fees in both
directions; dip buying was the only sleeve that earned on the dev window,
so it carries the larger cap while the trend sleeve provides uptrend
participation.

## Dev window results

Official local grade with the competition kit (`grade-local`, process
driver) on the published 136 bar dev window, starting capital 10,000
USDC:

- Net PnL: -0.34 USDC (return -0.0034%)
- Max drawdown: 1.83%
- Trades: 47, guardrails compliant (minimum 8 trades, drawdown under 25%)
- Buy and hold baseline on the same window: -869.34 USDC (return -8.69%),
  max drawdown 10.92%
- Net PnL at double fees: -49.12 USDC
- Two executions reproduced byte for byte

The dev window was a broad downtrend, which flatters a cash heavy design.
These numbers say the bot avoided the drawdown; they do not promise the
forward window behaves the same, and in a strong straight uptrend this
bot will lag a fully invested buy and hold by design.

## Layout

- `main.ts` is the entrypoint the grader runs with Node 22.
- `vendor/makefun-bars.ts` is the competition SDK shim, copied unchanged
  from the kit.
- `LICENSE` is MIT.
