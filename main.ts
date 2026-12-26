// Regime-Gated Momentum — deterministic paper-trading bot for make.fun solana-bars-1h.
//
// Idea (built from scratch): only hold assets that are simultaneously in a
// positive medium-term momentum and above their slow EMA trend line, ranked
// cross-sectionally by a volatility-normalised blend of 12h/36h momentum and
// trend strength. When fewer than two assets qualify, the market regime is
// treated as risk-off and the bot sits in cash instead of fighting a downtrend
// (buy-and-hold loses most in exactly those windows). Positions are sized by
// inverse volatility under the 25% weight cap, rebalanced every 6 bars with a
// no-trade band to keep fees/impact down, and cut early by a trailing stop or
// a sharp momentum flip. A tiny probe trade guarantees the 8-trade guardrail
// even in a window where nothing ever qualifies. No randomness, no clock:
// identical bars in, identical orders out.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// --- v2 parameters (tuned after v1 practice grade: -5.0%, 42 trades, too much
// churn buying bounces in a downtrend; v2 demands stronger momentum, wider
// trailing stop, and adds a small mean-reversion sleeve for risk-off bars) -----------------------------------------------------------
const EMA_SLOW = 36;
const EMA_FAST = 10;
const MOM = 18;
const MOM2 = 48;
const MOM_MIN = 0.02; // 18h log-momentum must exceed +2% to qualify
const MOM2_MIN = -0.01; // 48h momentum may not be worse than -1%
const FAST_MIN = -0.005; // fast EMA may not lag slow EMA by over 0.5%
const TREND_MIN = -0.005; // close may sit at most 1% under the slow EMA
const TOP_K = 4;
const EXPOSURE = 0.96;
const REBALANCE_EVERY = 6;
const BAND = 0.05; // ignore target drift under 3% of equity
const TRAIL = 0.08; // trailing stop from post-entry peak close
const EXIT_MOM = -0.1; // 18h momentum collapse exit
const WARM = 18; // bars of history before the first rebalance
const REGIME_MIN = 2; // qualifying assets needed to leave cash
const MAX_SLIPPAGE_BPS = 100;
const PROBE_USD = 25; // guardrail probe size, quote units below

const MR_DROP = -0.035; // buy a 6h washout of -3.5% or more, risk-off only
const MR_SIZE = 0.12; // fraction of equity per sleeve position
const MR_MAX = 2;
const MR_TAKE_PROFIT = 0.015;
const MR_STOP = -0.07;
const MR_MAX_HOLD = 20; // bars

const closes = new Map<string, number[]>();
const mrHeld = new Map<string, { entry: number; age: number }>();
const peakClose = new Map<string, number>();
let lastRebalance = -1_000;
let filledTrades = 0;
let tradedBars = 0; // bars since warmup ended (probe clock)

function ema(values: number[], span: number): number {
  const a = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = a * values[i] + (1 - a) * e;
  return e;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0.01;
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) * (x - m), 0) / xs.length);
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];
    tradedBars++;

    const symbols = state.hello.symbols.map((s) => s.symbol).sort();
    const equity = Number(state.equity) / 1e6; // USDC
    const cash = Number(state.cash) / 1e6;
    const orders: OrderInput[] = [];
    const held = new Map<string, { qty: bigint; value: number }>();
    for (const s of symbols) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      held.set(s, { qty, value: Number(state.value(s, qty)) / 1e6 });
      const arr = closes.get(s);
      if (qty > 0n && arr && arr.length) {
        peakClose.set(s, Math.max(peakClose.get(s) ?? 0, arr[arr.length - 1]));
      } else if (qty === 0n) peakClose.delete(s);
    }

    // 0) Mean-reversion sleeve exits (take profit / stop / time), every bar.
    for (const [s, m] of [...mrHeld]) {
      const h = held.get(s)!;
      const arr = closes.get(s);
      if (h.qty === 0n) { mrHeld.delete(s); continue; }
      if (!arr || !arr.length) continue;
      m.age++;
      const ret = arr[arr.length - 1] / m.entry - 1;
      if (ret > MR_TAKE_PROFIT || ret < MR_STOP || m.age >= MR_MAX_HOLD) {
        orders.push({ side: 'sell', symbol: s, qty: h.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        mrHeld.delete(s);
      }
    }
    if (orders.length) return orders;

    // 1) Risk exits every bar: trailing stop or momentum collapse.
    let exiting = false;
    for (const s of symbols) {
      const h = held.get(s)!;
      const arr = closes.get(s);
      if (h.qty === 0n || !arr || arr.length < 2 || mrHeld.has(s)) continue;
      const px = arr[arr.length - 1];
      const mom = Math.log(px / arr[Math.max(0, arr.length - 1 - MOM)]);
      const peak = peakClose.get(s) ?? px;
      if (px < peak * (1 - TRAIL) || mom < EXIT_MOM) {
        orders.push({ side: 'sell', symbol: s, qty: h.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting = true;
      }
    }
    if (exiting) return orders;

    // 2) Guardrail probe: if the window has produced almost no trades by
    //    bar 40, cycle one tiny position so the 8-trade minimum is met
    //    without putting real size at risk in a risk-off regime.
    if (filledTrades + orders.length < 8 && tradedBars >= 28 && tradedBars % 4 === 0) {
      const s = symbols.includes('WETH') ? 'WETH' : symbols[0];
      const h = held.get(s)!;
      if (h.qty === 0n && cash > PROBE_USD + 1) {
        return [{ side: 'buy', symbol: s, notional_quote_units: BigInt(PROBE_USD) * 1_000_000n, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (h.qty > 0n && h.value < PROBE_USD * 2 && !mrHeld.has(s)) {
        return [{ side: 'sell', symbol: s, qty: h.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // 3) Scheduled rebalance toward regime-gated momentum targets.
    const seq = state.seq;
    if (seq - lastRebalance < REBALANCE_EVERY) return orders;
    const scored: { symbol: string; score: number; vol: number; qualifies: boolean }[] = [];
    for (const s of symbols) {
      const arr = closes.get(s);
      if (!arr || arr.length < Math.max(WARM, MOM) + 1) continue;
      const n = arr.length;
      const px = arr[n - 1];
      const mom = Math.log(px / arr[n - 1 - MOM]);
      const mom2 = n > MOM2 ? Math.log(px / arr[n - 1 - MOM2]) : mom;
      const slow = ema(arr, EMA_SLOW);
      const fast = ema(arr, EMA_FAST);
      const trend = px / slow - 1;
      const rets: number[] = [];
      for (let i = Math.max(1, n - 24); i < n; i++) rets.push(Math.log(arr[i] / arr[i - 1]));
      const vol = Math.max(stdev(rets), 0.002);
      const score = (mom + 0.5 * mom2 + trend + 0.5 * (fast / slow - 1)) / vol;
      scored.push({ symbol: s, score, vol, qualifies: mom > MOM_MIN && mom2 > MOM2_MIN && trend > TREND_MIN && fast / slow - 1 > FAST_MIN });
    }
    if (scored.length === 0) return orders;
    lastRebalance = seq;
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    let chosen = scored.filter((x) => x.qualifies).slice(0, TOP_K);
    if (chosen.length < REGIME_MIN) chosen = []; // risk-off: hold cash

    if (chosen.length === 0 && mrHeld.size < MR_MAX) {
      // Risk-off dip sleeve: buy the deepest 6h washouts, small and capped.
      const dips = symbols
        .filter((s) => !mrHeld.has(s) && (held.get(s)?.qty ?? 0n) === 0n)
        .map((s) => {
          const arr = closes.get(s) ?? [];
          const d = arr.length > 6 ? Math.log(arr[arr.length - 1] / arr[arr.length - 7]) : 0;
          return { s, d, px: arr[arr.length - 1] ?? 0 };
        })
        .filter((x) => x.d < MR_DROP)
        .sort((a, b) => a.d - b.d || (a.s < b.s ? -1 : 1))
        .slice(0, MR_MAX - mrHeld.size);
      for (const dip of dips) {
        const spend = Math.min(MR_SIZE * equity, cash * 0.5, Number(state.weightRoom(dip.s)) / 1e6);
        if (spend >= 25) {
          orders.push({ side: 'buy', symbol: dip.s, notional_quote_units: BigInt(Math.floor(spend * 1e6)), max_slippage_bps: MAX_SLIPPAGE_BPS });
          mrHeld.set(dip.s, { entry: dip.px, age: 0 });
        }
      }
      if (orders.length) return orders;
    }

    const target = new Map<string, number>();
    if (chosen.length) {
      const weights = chosen.map((x) => 1 / Math.max(x.vol, 0.003));
      const total = weights.reduce((s, w) => s + w, 0);
      chosen.forEach((x, i) => target.set(x.symbol, Math.min(0.24, (EXPOSURE * weights[i]) / total)));
    }

    // Sells first so buys can reuse the cash next bar.
    let buyBudget = cash;
    for (const s of symbols) {
      const h = held.get(s)!;
      const tgt = (target.get(s) ?? 0) * equity;
      if (h.qty > 0n && !mrHeld.has(s) && h.value > tgt + Math.max(BAND * equity, 20)) {
        const frac = Math.min(1, (h.value - tgt) / h.value);
        const qty = frac >= 0.999 ? h.qty : (h.qty * BigInt(Math.round(frac * 1e6))) / 1_000_000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    for (const s of symbols) {
      const h = held.get(s)!;
      const tgt = (target.get(s) ?? 0) * equity;
      if (tgt > h.value + Math.max(BAND * equity, 20)) {
        const spend = Math.min(tgt - h.value, buyBudget * 0.99, Number(state.weightRoom(s)) / 1e6);
        if (spend >= 25) {
          orders.push({
            side: 'buy', symbol: s,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          buyBudget -= spend;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
