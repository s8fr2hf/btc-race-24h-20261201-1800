// Dip-and-ride scalper for the BTC 24h race (bars-replay/v1).
// Long only, $1,000 starting cash, $100 slices, at most one order per bar.
// Deterministic: every decision comes from the bars seen so far plus the
// account. No clock, no network, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 in micro-USDC
const MAX_SLIPPAGE_BPS = 150;
const TOTAL_BARS = 1440;
const NO_ENTRY_TAIL = 60; // no new entries in the last 60 bars

// Core tier: buys the dip, rides the recovery.
const CORE_MAX_SLICES = 10;
const CORE_DIP_5B = -30n; // 5-bar return <= -30 bps
const CORE_DIP_3B = -25n; // 3-bar return <= -25 bps
const CORE_DIP_1B = -25n; // 1-bar return <= -25 bps
const CORE_TP_BPS = 250n; // take profit +250 bps from average buy close
const CORE_TRAIL_BPS = 150n; // trailing stop 150 bps below peak close
const CORE_HOLD_CAP = 240; // bars
const CORE_ADD_WINDOW = 12; // bars after first entry
const CORE_ADD_BAND_BPS = 25n; // price within 25 bps of first entry close

// Scout tier: small probes on a mild dip or a rising trend, while flat.
const SCOUT_MAX_SLICES = 3;
const SCOUT_DIP_3B = -15n; // 3-bar return <= -15 bps
const SCOUT_TREND_5B = 30n; // 5-bar return >= +30 bps
const SCOUT_IDLE_MIN = 40; // bars flat before a scout probe
const SCOUT_TP_BPS = 100n;
const SCOUT_TRAIL_BPS = 60n;
const SCOUT_HOLD_CAP = 30; // bars
const SCOUT_ADD_WINDOW = 12; // bars after first scout entry
const SCOUT_FILL_STOP = 20; // scouting stops entirely once 20 fills are reached

// Shared ride-ender: exit everything on a sharp slide.
const RIDE_END_10B = -150n; // 10-bar return <= -150 bps
const RIDE_END_60B = -150n; // 60-bar return <= -150 bps

type Mode = 'flat' | 'core' | 'scout';

const closes: bigint[] = [];
let mode: Mode = 'flat';
let exiting = false;
let slicesHeld = 0;
let totalFills = 0;
let firstEntrySeq = -1;
let firstEntryClose = 0n;
let peakClose = 0n;
let avgBuyNum = 0n; // sum of fill price * qty
let avgBuyDen = 0n; // sum of qty
let idleBars = 0;

function avgBuyClose(): bigint {
  return avgBuyDen === 0n ? 0n : avgBuyNum / avgBuyDen;
}

// Return over the last n bars, in bps, or null when not enough history.
function retBps(n: number): bigint | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  if (then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

function absBps(a: bigint, b: bigint): bigint {
  const diff = a >= b ? a - b : b - a;
  return b === 0n ? 0n : (diff * 10000n) / b;
}

// Quantity of the symbol worth `value` quote units at `price`.
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || price === 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (value * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** quoteScale);
}

function buyOrder(): OrderInput {
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOneSlice(state: BarsState): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty === 0n) return null;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  // Last slice: empty the position so nothing is left stranded.
  if (slicesHeld <= 1) {
    return { side: 'sell', symbol: SYMBOL, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  let qty = qtyForValue(state, SLICE, close);
  if (qty <= 0n) return null;
  if (qty > pos.qty) qty = pos.qty;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function coreDip(): boolean {
  const r5 = retBps(5);
  const r3 = retBps(3);
  const r1 = retBps(1);
  return (
    (r5 !== null && r5 <= CORE_DIP_5B) ||
    (r3 !== null && r3 <= CORE_DIP_3B) ||
    (r1 !== null && r1 <= CORE_DIP_1B)
  );
}

function scoutSignal(): boolean {
  const r3 = retBps(3);
  const r5 = retBps(5);
  return (r3 !== null && r3 <= SCOUT_DIP_3B) || (r5 !== null && r5 >= SCOUT_TREND_5B);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold in the fills of the orders decided on the previous batch.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
    totalFills++;
    if (fill.side === 'buy') {
      const price = BigInt(fill.price);
      const qty = BigInt(fill.qty);
      if (slicesHeld === 0) {
        firstEntrySeq = state.seq;
        firstEntryClose = price;
        peakClose = price;
        avgBuyNum = price * qty;
        avgBuyDen = qty;
      } else {
        avgBuyNum += price * qty;
        avgBuyDen += qty;
      }
      slicesHeld++;
    } else {
      slicesHeld--;
      if (slicesHeld <= 0) {
        slicesHeld = 0;
        mode = 'flat';
        exiting = false;
        idleBars = 0;
        firstEntrySeq = -1;
        firstEntryClose = 0n;
        peakClose = 0n;
        avgBuyNum = 0n;
        avgBuyDen = 0n;
      }
    }
  }

  const close = state.close(SYMBOL);
  if (close === null) return [];
  closes.push(close);
  if (slicesHeld > 0 && close > peakClose) peakClose = close;
  if (mode === 'flat') idleBars++;

  if (state.warmingUp) return [];
  const lastBar = state.seq >= TOTAL_BARS - 1;

  // --- exits ---------------------------------------------------------------
  if (slicesHeld > 0) {
    const r10 = retBps(10);
    const r60 = retBps(60);
    const rideEnds =
      (r10 !== null && r10 <= RIDE_END_10B) || (r60 !== null && r60 <= RIDE_END_60B);
    const heldBars = state.seq - firstEntrySeq;
    const avg = avgBuyClose();
    let tp = false;
    let trail = false;
    let capped = false;
    if (mode === 'core') {
      tp = avg > 0n && close * 10000n >= avg * (10000n + CORE_TP_BPS);
      trail = close * 10000n <= peakClose * (10000n - CORE_TRAIL_BPS);
      capped = heldBars >= CORE_HOLD_CAP;
    } else if (mode === 'scout') {
      tp = avg > 0n && close * 10000n >= avg * (10000n + SCOUT_TP_BPS);
      trail = close * 10000n <= peakClose * (10000n - SCOUT_TRAIL_BPS);
      capped = heldBars >= SCOUT_HOLD_CAP;
    }
    if (rideEnds || tp || trail || capped) exiting = true;
    if (exiting) {
      const sell = sellOneSlice(state);
      return sell === null ? [] : [sell];
    }
  }

  // --- entries -------------------------------------------------------------
  if (lastBar || state.seq >= TOTAL_BARS - NO_ENTRY_TAIL) return [];
  if (state.cash < SLICE) return [];

  // Adding to an open position.
  if (mode === 'core' && slicesHeld > 0 && slicesHeld < CORE_MAX_SLICES) {
    const withinWindow = state.seq - firstEntrySeq <= CORE_ADD_WINDOW;
    const nearEntry = absBps(close, firstEntryClose) <= CORE_ADD_BAND_BPS;
    if (withinWindow && nearEntry) return [buyOrder()];
    return [];
  }
  if (mode === 'scout' && slicesHeld > 0 && slicesHeld < SCOUT_MAX_SLICES) {
    if (state.seq - firstEntrySeq <= SCOUT_ADD_WINDOW && scoutSignal()) return [buyOrder()];
    return [];
  }

  // Opening a fresh position.
  if (mode === 'flat' && slicesHeld === 0) {
    if (coreDip()) {
      mode = 'core';
      return [buyOrder()];
    }
    if (idleBars >= SCOUT_IDLE_MIN && totalFills < SCOUT_FILL_STOP && scoutSignal()) {
      mode = 'scout';
      return [buyOrder()];
    }
  }
  return [];
}

await runBars({ onBatch });
