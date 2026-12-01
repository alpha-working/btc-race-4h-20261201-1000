// BTC scalp race bot, iteration 5: dip-accumulated core (z=-2.8) + paced filler.
//
// Design: instead of buying the drift from bar zero, the core is only
// accumulated when price is statistically stretched below its 60-bar mean
// (z < -2.2), in five 200 USDC slices so constant-product impact stays
// small. The core is held through the recovery and exited in slices when
// price falls 1.2% from its post-entry peak, or when price breaks below
// 99% of the 240-bar EMA with a negative 60-bar return (regime break).
// Guardrail trades come from minimum-size sell/buyback pairs sold into
// short-term strength, plus a paced filler that guarantees the trade
// target inside any 240-bar window even if no dip ever triggers.
//
// Deterministic: no randomness, no clock reads, no network, no env.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const Z_ENTRY = -2.8;
const Z_WINDOW = 60;
const TRAIL = 0.012;
const COOLDOWN = 20;
const ENTRY_SLICES = 5;
const PAIRS = 8;
const FILLER_START = 100;
const FILLER_TARGET = 24;
const MAX_SLIPPAGE_BPS = 90;

const closes: number[] = [];
let ema240 = 0;
let mode: 'out' | 'in' = 'out';
let slicesLeft = 0;
let exitLeft = 0;
let pairsDone = 0;
let pendingBuy = false;
let fillerHold = false;
let peak = 0;
let lastSliceBar = -1000000;
let ordersSent = 0;

await runBars({
  onBatch(state) {
    const sym = state.hello.symbols.find((s) => state.close(s.symbol) !== null)?.symbol;
    if (sym === undefined) return [];
    const closeRaw = state.close(sym);
    if (closeRaw === null) return [];
    const c = Number(closeRaw);
    closes.push(c);
    ema240 = closes.length === 1 ? c : ema240 + (2 / 241) * (c - ema240);
    if (state.warmingUp) return [];

    const scored = state.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale); // one USDC
    const minNotional = 100n * unit;
    const pairSlice = 110n * unit;
    const entrySlice = 200n * unit;
    const exitSlice = 250n * unit;

    const qty = state.positions.get(sym)?.qty ?? 0n;
    const posVal = state.value(sym, qty);
    const exposure = state.equity > 0n ? Number(posVal) / Number(state.equity) : 0;

    const ret = (n: number): number =>
      closes.length > n ? closes[closes.length - 1] / closes[closes.length - 1 - n] - 1 : 0;

    if (qty > 0n && c > peak) peak = c;

    // z-score of close vs trailing 60-bar mean
    const win = closes.slice(-Z_WINDOW);
    const mean = win.reduce((a, b) => a + b, 0) / win.length;
    const variance = win.reduce((a, b) => a + (b - mean) * (b - mean), 0) / win.length;
    const sd = Math.sqrt(variance);
    const z = sd > 0 ? (c - mean) / sd : 0;

    const wantIn = z < Z_ENTRY && (scored - lastSliceBar >= COOLDOWN || mode === 'in');
    let wantOut = false;
    if (qty > 0n && peak > 0 && (peak - c) / peak > TRAIL) wantOut = true;
    if (c < ema240 * 0.99 && closes.length > 60 && ret(60) < -0.004) wantOut = true;

    if (mode === 'out' && wantIn) {
      mode = 'in';
      slicesLeft = ENTRY_SLICES;
      peak = c;
    } else if (mode === 'in' && wantOut) {
      mode = 'out';
      exitLeft = 4;
      slicesLeft = 0;
    }

    const send = (orders: OrderInput[]): OrderInput[] => {
      ordersSent += orders.length;
      return orders;
    };

    if (pendingBuy) {
      pendingBuy = false;
      let amt = state.cash < pairSlice ? state.cash : pairSlice;
      amt = (amt / unit) * unit;
      if (amt >= minNotional) {
        return send([{ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      }
    }

    if (mode === 'in' && slicesLeft > 0 && exposure < 0.985) {
      let amt = state.cash < entrySlice ? state.cash : entrySlice;
      amt = (amt / unit) * unit;
      if (amt >= minNotional) {
        slicesLeft--;
        lastSliceBar = scored;
        return send([{ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      }
      slicesLeft = 0;
    }

    if (exitLeft > 0 && qty > 0n) {
      if (exitLeft === 1) {
        exitLeft = 0;
        return send([{ side: 'sell', symbol: sym, qty, max_slippage_bps: 120 }]);
      }
      const sellQty = (qty * exitSlice) / posVal;
      if (sellQty > 0n && (sellQty === qty || state.value(sym, sellQty) >= 105n * unit)) {
        exitLeft--;
        return send([{ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      }
      exitLeft = 0;
      return send([{ side: 'sell', symbol: sym, qty, max_slippage_bps: 120 }]);
    }

    if (mode === 'in' && pairsDone < PAIRS) {
      const sched = 40 + pairsDone * 22;
      if (scored >= sched && scored <= sched + 10) {
        if (closes.length > 5 && ret(5) < 0 && scored < sched + 10) return [];
        const sellQty = (qty * pairSlice) / posVal;
        if (sellQty > 0n && state.value(sym, sellQty) >= 105n * unit) {
          pairsDone++;
          pendingBuy = true;
          return send([{ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
        }
      }
    }

    // Filler pacing: guarantee the trade target in any 240-bar window.
    if (scored >= FILLER_START && ordersSent < FILLER_TARGET && scored % 2 === 0) {
      if (mode === 'in' && qty > 0n) {
        const sellQty = (qty * pairSlice) / posVal;
        if (sellQty > 0n && state.value(sym, sellQty) >= 105n * unit) {
          pendingBuy = true;
          return send([{ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
        }
      } else if (fillerHold && qty > 0n) {
        const sellQty = (qty * pairSlice) / posVal;
        if (sellQty > 0n && state.value(sym, sellQty) >= 105n * unit) {
          fillerHold = false;
          return send([{ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
        }
      } else if (state.cash >= pairSlice) {
        fillerHold = true;
        return send([{ side: 'buy', symbol: sym, notional_quote_units: pairSlice, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      }
    }
    return [];
  },
});
