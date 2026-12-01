// BTC scalp race bot, iteration 2: sliced core entry + strength-timed pairs.
//
// Design (from dev-window structure): most 1-minute bars move less than the
// round-trip cost, so directional scalping does not pay. What pays here is
// (a) holding the core drift and (b) paying as little execution cost as
// possible for the trades the guardrail requires. A single 1,000 USDC buy
// pays roughly 14 bps of constant-product impact; ten 100 USDC slices pay
// roughly a tenth of that in total, because impact grows with size. The
// entry is therefore sliced. The remaining required trades are generated
// as minimum-size sell/buyback pairs, front-loaded into the first scored
// bars so any 240-bar window clears the 20-trade minimum, timed to sell
// into short-term strength (5-bar return non-negative) and to buy back
// once price is no longer above the sell reference (or after a short
// timeout). A 12% equity drawdown cut exits the core and re-enters only
// after the 30-bar return turns positive again.
//
// Deterministic: no randomness, no clock reads, no network, no env.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const RAMP_SLICES = 10; // 100 USDC entry slices
const PAIRS = 7; // sell/buyback pairs after the ramp
const PAIR_GAP = 18; // scored bars between pair windows
const PAIR_WINDOW = 8; // bars a pair may wait for strength
const BUYBACK_WAIT = 5; // bars a buyback may wait for a non-higher price
const DD_CUT = 0.12;
const MAX_SLIPPAGE_BPS = 90;

const closes: number[] = [];
let peakEquity = 0;
let slices = 0;
let pairsDone = 0;
let pendingBuy = false;
let sellRef = 0;
let buyWait = 0;
let cut = false;

await runBars({
  onBatch(state) {
    const sym = state.hello.symbols.find((s) => state.close(s.symbol) !== null)?.symbol;
    if (sym === undefined) return [];
    const closeRaw = state.close(sym);
    if (closeRaw === null) return [];
    closes.push(Number(closeRaw));
    if (state.warmingUp) return [];

    const scored = state.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale); // one USDC
    const minNotional = 100n * unit;
    const slice = 110n * unit;

    const equityUsdc = Number(state.equity) / Number(unit);
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    const drawdown = peakEquity > 0 ? (peakEquity - equityUsdc) / peakEquity : 0;

    const qty = state.positions.get(sym)?.qty ?? 0n;
    const posVal = state.value(sym, qty);
    const exposure = state.equity > 0n ? Number(posVal) / Number(state.equity) : 0;

    const ret = (n: number): number =>
      closes.length > n ? closes[closes.length - 1] / closes[closes.length - 1 - n] - 1 : 0;

    if (drawdown > DD_CUT && qty > 0n) {
      cut = true;
      pendingBuy = false;
      return [{ side: 'sell', symbol: sym, qty, max_slippage_bps: 120 }];
    }
    if (cut) {
      if (closes.length > 30 && ret(30) > 0) {
        cut = false;
        slices = 0;
      } else {
        return [];
      }
    }

    // Sliced core entry (also tops up if a slice was rejected). The top-up
    // must not run while a pair buyback is pending: it would spend the
    // buyback cash and stall the pair schedule.
    if (!pendingBuy && (slices < RAMP_SLICES || (scored < 30 && exposure < 0.9)) && exposure < 0.985) {
      if (state.cash >= minNotional) {
        slices++;
        return [{ side: 'buy', symbol: sym, notional_quote_units: minNotional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (pendingBuy) {
      buyWait++;
      if (closes[closes.length - 1] > sellRef && buyWait <= BUYBACK_WAIT) return [];
      let amt = state.cash < slice ? state.cash : slice;
      amt = (amt / unit) * unit;
      if (amt >= minNotional) {
        pendingBuy = false;
        buyWait = 0;
        return [{ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (pairsDone >= PAIRS || qty === 0n) return [];
    const sched = 14 + pairsDone * PAIR_GAP;
    if (scored < sched || scored > sched + PAIR_WINDOW) return [];
    if (closes.length > 5 && ret(5) < 0 && scored < sched + PAIR_WINDOW) return [];

    const sellQty = (qty * slice) / posVal;
    if (sellQty > 0n && state.value(sym, sellQty) >= 105n * unit) {
      pairsDone++;
      pendingBuy = true;
      buyWait = 0;
      sellRef = closes[closes.length - 1];
      return [{ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
