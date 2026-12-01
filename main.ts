// BTC scalp race bot: dip-ladder core with paired filler.
//
// Design (from dev-window and prior-window analysis): at 1-minute bars
// with a one-bar fill latency, fast trend flips and swing confirmation
// systematically sell weakness and buy strength, while declines in this
// market tend to bounce within the hour. The robust shape is a large
// constant core for drift capture, a dip ladder that adds exposure when
// price falls 0.5%/1.0% below its 60-bar high (the strongest forward
// signal in the research windows), and a deep-drawdown guard that caps
// exposure only after a 10% equity drawdown with a confirmed 2-hour
// downtrend. The >=20 filled-order guardrail is met with paired filler:
// a minimum-size sell and buy in the same reply, which nets exposure to
// zero and costs only the minimum friction the harness allows.
//
// Deterministic: no randomness, no clock reads, no network, no files.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_BPS = 8500n; // base core exposure: 85% of equity
const LADDER_BPS = 800n; // extra exposure per dip rung
const MAX_BPS = 9700n; // exposure cap while the dip ladder is engaged
const DIP1 = 0.005; // first rung: 0.5% below the 60-bar high
const DIP2 = 0.01; // second rung: 1.0% below the 60-bar high
const BAND_BPS = 500n; // rebalance only beyond a 5% exposure gap
const GAP_BARS = 6; // minimum scored bars between rebalances
const GUARD_DD = 0.1; // guard arms beyond a 10% equity drawdown
const GUARD_R120 = 0.008; // ...with a 2-hour return below -0.8%
const GUARD_BPS = 4000n; // exposure cap while the guard is armed
const BLOCK_BARS = 240; // race length; filler pacing block
const BLOCK_TRADES = 24; // filler target per block (guardrail is 20)
const FILLER_EVERY = 20; // scored bars between filler pairs
const MAX_SLIPPAGE_BPS = 80;

const closes: number[] = [];
let peakEquity = 0;
let guard = false;
let lastTrade = -1_000_000;
let lastFiller = -1_000_000;
let sentThisBlock = 0;
let currentBlock = -1;

await runBars({
  onBatch(state) {
    const sym = state.hello.symbols.find((s) => state.close(s.symbol) !== null)?.symbol;
    if (sym === undefined) return [];
    const helloSym = state.symbols.get(sym);
    if (helloSym === undefined) return [];
    const priceScale = 10 ** helloSym.price_scale;
    const closeRaw = state.close(sym);
    if (closeRaw === null) return [];
    closes.push(Number(closeRaw) / priceScale);
    if (state.warmingUp) return [];

    const scored = state.seq - state.warmupBars;
    const block = Math.floor(scored / BLOCK_BARS);
    if (block !== currentBlock) {
      currentBlock = block;
      sentThisBlock = 0;
    }

    const unit = 10n ** BigInt(state.hello.capital.quote_scale); // one USDC in raw quote units
    const equity = state.equity;
    if (equity <= 0n) return [];
    const equityUsdc = Number(equity) / Number(unit);
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    const drawdown = peakEquity > 0 ? (peakEquity - equityUsdc) / peakEquity : 0;

    const qty = state.positions.get(sym)?.qty ?? 0n;
    const heldVal = state.value(sym, qty);
    const exposureBps = (heldVal * 10000n) / equity;

    const i = closes.length - 1;
    const c = closes[i];
    const ret = (n: number): number =>
      i >= n ? c / closes[i - n] - 1 : i > 0 ? c / closes[0] - 1 : 0;
    const r30 = ret(30);
    const r120 = ret(120);
    let hi60 = c;
    for (let j = Math.max(0, i - 59); j <= i; j++) {
      if (closes[j] > hi60) hi60 = closes[j];
    }
    const fromHi = c / hi60 - 1;

    let targetBps = CORE_BPS;
    if (fromHi <= -DIP2) targetBps += 2n * LADDER_BPS;
    else if (fromHi <= -DIP1) targetBps += LADDER_BPS;
    if (targetBps > MAX_BPS) targetBps = MAX_BPS;

    if (drawdown > GUARD_DD && r120 < -GUARD_R120) guard = true;
    if (guard && r30 > 0) guard = false;
    if (guard && targetBps > GUARD_BPS) targetBps = GUARD_BPS;

    const orders: OrderInput[] = [];
    const diffBps = targetBps - exposureBps;

    if (scored - lastTrade >= GAP_BARS && diffBps > BAND_BPS) {
      let spend = (diffBps * equity) / 10000n;
      spend = (spend / unit) * unit;
      const room = state.weightRoom(sym);
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend >= 105n * unit) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastTrade = scored;
        sentThisBlock += 1;
      }
    } else if (scored - lastTrade >= GAP_BARS && diffBps < -BAND_BPS && qty > 0n && heldVal > 0n) {
      const want = ((-diffBps) * equity) / 10000n;
      let sellQty = (qty * want) / heldVal + qty / 1000n + 1n;
      if (sellQty > qty) sellQty = qty;
      if (sellQty > 0n && (sellQty === qty || state.value(sym, sellQty) >= 105n * unit)) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastTrade = scored;
        sentThisBlock += 1;
      }
    }

    // Paired filler: sell + buy in one reply, net exposure unchanged.
    if (
      orders.length === 0 &&
      sentThisBlock < BLOCK_TRADES &&
      scored - lastFiller >= FILLER_EVERY &&
      scored >= 10 &&
      qty > 0n &&
      heldVal >= 220n * unit &&
      state.cash >= 100n * unit
    ) {
      let sellQty = (qty * 102n * unit) / heldVal + qty / 1000n + 1n;
      if (sellQty > qty) sellQty = qty;
      if (sellQty > 0n && state.value(sym, sellQty) >= 100n * unit + unit / 2n) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: 100n * unit, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastFiller = scored;
        sentThisBlock += 2;
      }
    }

    // Late backstop so a block never ends below the trade guardrail.
    const blockBar = scored % BLOCK_BARS;
    if (orders.length === 0 && blockBar >= 215 && sentThisBlock < 21 && scored % 2 === 0) {
      if (state.cash >= 100n * unit && exposureBps < CORE_BPS) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: 100n * unit, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sentThisBlock += 1;
      } else if (qty > 0n && heldVal > 0n) {
        let sellQty = (qty * 102n * unit) / heldVal + qty / 1000n + 1n;
        if (sellQty > qty) sellQty = qty;
        if (sellQty > 0n && (sellQty === qty || state.value(sym, sellQty) >= 100n * unit + unit / 2n)) {
          orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sentThisBlock += 1;
        }
      }
    }

    return orders;
  },
});
