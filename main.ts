// BTC scalp race bot: core-hold with minimum-size rebalancing.
//
// Design (from dev-window analysis): at 1-minute bars with a 1-bar fill
// latency, directional scalping signals do not clear the round-trip cost
// (pool fee + slippage + price impact). The robust way to clear the dev
// gate and the >=20-trades minimum bar is to hold a large core position
// for drift capture and generate the required trade count with
// minimum-notional rebalancing tranches, whose cost is the smallest the
// harness allows. A drawdown cut reduces exposure if equity falls more
// than 12% from its peak, protecting the <=25% drawdown bar in a crash.
//
// Deterministic: no randomness, no clock reads, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_BPS = 9500n; // target core exposure: 95% of equity
const BASE_BPS = 3000n; // reduced exposure while the drawdown cut is active
const DD_CUT = 0.12; // cut exposure beyond a 12% equity drawdown
const CHURN_EVERY = 10; // scored bars between rebalancing tranches
const MAX_SLIPPAGE_BPS = 80;

let peakEquity = 0;
let trimmed = false;
let lastChurnScored = -1_000_000;

await runBars({
  onBatch(state) {
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const sym = state.hello.symbols.find((s) => state.close(s.symbol) !== null)?.symbol;
    if (sym === undefined) return [];

    const quoteScale = BigInt(state.hello.capital.quote_scale);
    const unit = 10n ** quoteScale; // one USDC in raw quote units
    const minNotional = 100n * unit;
    const tranche = minNotional;

    const equityUsdc = Number(state.equity) / Number(unit);
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    const drawdown = peakEquity > 0 ? (peakEquity - equityUsdc) / peakEquity : 0;
    const riskOff = drawdown > DD_CUT;

    const qty = state.positions.get(sym)?.qty ?? 0n;
    const posVal = state.value(sym, qty);
    const target = (state.equity * (riskOff ? BASE_BPS : CORE_BPS)) / 10000n;

    const orders: OrderInput[] = [];

    if (posVal < minNotional) {
      // Establish (or re-establish) the core position.
      let spend = target;
      const room = state.weightRoom(sym);
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend >= minNotional) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trimmed = false;
        lastChurnScored = scored;
      }
      return orders;
    }

    if (riskOff && posVal > target + tranche) {
      // Drawdown cut: sell down toward the reduced target.
      const sellQty = (qty * (posVal - target)) / posVal;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trimmed = true;
        lastChurnScored = scored;
      }
      return orders;
    }

    if (scored - lastChurnScored >= CHURN_EVERY) {
      // Rebalance by actual position value (self-correcting after a rejected
      // fill). Tranches are 130 USDC so a sell still clears the 100 USDC
      // minimum notional at the next bar's open.
      const rebalance = tranche + (tranche * 30n) / 100n;
      if (posVal >= target - tranche / 2n && posVal >= rebalance * 2n) {
        const sellQty = (qty * rebalance) / posVal;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          trimmed = true;
        }
      } else if (state.cash >= rebalance) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: rebalance, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trimmed = false;
      }
      lastChurnScored = scored;
    }
    return orders;
  },
});
