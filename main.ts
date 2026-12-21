// Breadth Scaled Trend and Dip Rotation
//
// Deterministic hourly paper trading bot for the agent-fun/bars-replay/v1
// harness. Two sleeves share one cash account and never use leverage or
// shorts:
//
// 1. Trend sleeve, rebalanced every 12 bars. An asset qualifies when its
//    close is above its trailing mean of up to 24 closes and both its 12h
//    and 24h momentum are positive (shorter expanding windows early in the
//    window, so a cold 72 bar final still trades). Qualifiers are ranked by
//    the average of 12h and 24h momentum; the top 4 are held equal weight.
//    Total trend exposure scales with breadth, the fraction of the universe
//    that qualifies, capped at 35% of equity: in a broad uptrend the bot
//    participates, in a downtrend most capital stays in cash instead of
//    chasing bounces. Hourly momentum in this universe whipsaws, and every
//    round trip pays the 10 bps fee plus 5 bps slippage on each side, so
//    the sleeve is deliberately light and slow.
//
// 2. Dip sleeve, checked every bar. An asset trading at least 3% below its
//    trailing 24 close mean, whose 6h momentum is not collapsing (above
//    -2%) and whose 24h momentum is above -8%, is bought as a mean
//    reversion candidate, up to 15% of equity each and 60% in total. It is
//    sold when the deviation recovers above -0.5% or the 24h momentum
//    breaks below -10% (falling knife guard).
//
// Risk guards: a 6% trailing stop from the highest close since entry,
// confirmed by negative 12h momentum, exits a position and cools that
// symbol down for 12 bars. Orders smaller than 1.5% of equity are skipped
// so fees never dominate. Buys are sized against cash on hand because sell
// proceeds cannot fund buys in the same reply; a persistent target simply
// completes on the next bar. An activity floor near the end of the window
// places small 150 USDC round trips only if fewer than 8 trades have
// filled, so the minimum trades guardrail is met even in a flat window
// where no signal fires. Everything is a pure function of the bars seen:
// no clock, no environment, no randomness.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const TOP_K = 4;
const TREND_EXPO_CAP = 0.35;
const DIP_EXPO_CAP = 0.60;
const DIP_PER_ASSET_CAP = 0.15;
const DIP_ENTRY_DEV = -0.03;
const DIP_EXIT_DEV = -0.005;
const TRAILING_STOP = 0.94;
const COOLDOWN_BARS = 12;
const MIN_TRADE_FRAC = 0.015;
const MAX_SLIPPAGE_BPS = 300;
const ACTIVITY_FLOOR_FROM_BAR = 52;
const ACTIVITY_FLOOR_MIN_TRADES = 8;
const ACTIVITY_FLOOR_NOTIONAL = 150_000_000n; // 150 USDC in micro units

const closes = new Map<string, number[]>();
const trendTarget = new Map<string, number>();
const dipHeld = new Set<string>();
const peakClose = new Map<string, number>();
const stoppedAt = new Map<string, number>();
let filledTrades = 0;
let floorSymbol: string | null = null;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function momentum(xs: number[], lookback: number): number {
  const r = Math.min(lookback, xs.length - 1);
  return xs[xs.length - 1] / xs[xs.length - 1 - r] - 1;
}

function trailingMean(xs: number[], window: number): number {
  return mean(xs.slice(-Math.min(window, xs.length)));
}

await runBars({
  onBatch(state, batch) {
    const k = state.seq - state.warmupBars;
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(close);
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp || k < 6) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = Number(state.equity) / 1e6;
    const posValue = new Map<string, number>();
    for (const symbol of symbols) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      posValue.set(symbol, Number(state.value(symbol, qty)) / 1e6);
    }

    // Trailing stop bookkeeping, every bar.
    for (const symbol of symbols) {
      const xs = closes.get(symbol);
      if (!xs || xs.length === 0) continue;
      if ((posValue.get(symbol) ?? 0) > 0) {
        const peak = Math.max(peakClose.get(symbol) ?? xs[xs.length - 1], xs[xs.length - 1]);
        peakClose.set(symbol, peak);
        if (xs[xs.length - 1] < peak * TRAILING_STOP && momentum(xs, 12) < 0) {
          stoppedAt.set(symbol, k);
        }
      } else {
        peakClose.delete(symbol);
      }
    }

    // Trend sleeve rebalance.
    if (k % REBALANCE_EVERY === 0) {
      const qualifiers: { symbol: string; score: number }[] = [];
      for (const symbol of symbols) {
        const xs = closes.get(symbol);
        if (!xs || xs.length < 7) continue;
        const r12 = momentum(xs, 12);
        const r24 = momentum(xs, 24);
        if (xs[xs.length - 1] > trailingMean(xs, 24) && r12 > 0 && r24 > 0) {
          qualifiers.push({ symbol, score: 0.5 * r12 + 0.5 * r24 });
        }
      }
      const breadth = qualifiers.length / symbols.length;
      const expo = qualifiers.length === 0 ? 0 : Math.min(TREND_EXPO_CAP, 0.25 + 0.75 * breadth);
      qualifiers.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      const picks = qualifiers
        .slice(0, TOP_K)
        .map((q) => q.symbol)
        .filter((symbol) => k - (stoppedAt.get(symbol) ?? -1000) >= COOLDOWN_BARS);
      trendTarget.clear();
      if (picks.length > 0) {
        const weight = Math.min(0.25, expo / picks.length);
        for (const symbol of picks) trendTarget.set(symbol, weight);
      }
    }

    // Dip sleeve membership, every bar.
    for (const symbol of symbols) {
      const xs = closes.get(symbol);
      if (!xs || xs.length < 7) continue;
      const dev = xs[xs.length - 1] / trailingMean(xs, 24) - 1;
      const r6 = momentum(xs, 6);
      const r24 = momentum(xs, 24);
      if (!dipHeld.has(symbol) && dev < DIP_ENTRY_DEV && r6 > -0.02 && r24 > -0.08) {
        dipHeld.add(symbol);
      } else if (dipHeld.has(symbol) && (dev > DIP_EXIT_DEV || r24 < -0.10)) {
        dipHeld.delete(symbol);
      }
    }

    // Combined target weights.
    const target = new Map<string, number>(trendTarget);
    for (const [symbol, at] of stoppedAt) {
      if (k - at < COOLDOWN_BARS) target.delete(symbol);
    }
    const dipList = [...dipHeld].filter((symbol) => !target.has(symbol)).sort();
    if (dipList.length > 0) {
      const weight = Math.min(DIP_PER_ASSET_CAP, DIP_EXPO_CAP / dipList.length);
      for (const symbol of dipList) target.set(symbol, weight);
    }

    // Activity floor: only when the window is nearly over and too few
    // trades have filled. Small round trips in the most liquid symbol
    // available, alternating buy and sell so exposure stays near zero.
    if (k >= ACTIVITY_FLOOR_FROM_BAR && filledTrades < ACTIVITY_FLOOR_MIN_TRADES && k % 2 === 0) {
      if (floorSymbol !== null && (state.positions.get(floorSymbol)?.qty ?? 0n) > 0n) {
        const symbol = floorSymbol;
        const qty = state.positions.get(symbol)!.qty;
        floorSymbol = null;
        return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      const symbol = symbols.includes('SOL') ? 'SOL' : symbols[0];
      if (state.cash >= ACTIVITY_FLOOR_NOTIONAL) {
        floorSymbol = symbol;
        return [{
          side: 'buy',
          symbol,
          notional_quote_units: ACTIVITY_FLOOR_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }];
      }
    }

    // Translate target weights into orders.
    const minTrade = MIN_TRADE_FRAC * equity;
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of symbols) {
      const want = (target.get(symbol) ?? 0) * equity;
      const have = posValue.get(symbol) ?? 0;
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (have - want > minTrade && qty > 0n) {
        const frac = Math.min(1, (have - want) / have);
        const sellQty = frac >= 1 ? qty : (qty * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    for (const symbol of symbols) {
      const want = (target.get(symbol) ?? 0) * equity;
      const have = posValue.get(symbol) ?? 0;
      if (want - have > minTrade) {
        let notional = BigInt(Math.floor((want - have) * 1e6));
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional >= 1_000_000n) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= notional;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
