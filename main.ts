// Dip-and-ride scalper for cbBTC on 1-minute bars (bars-replay/v1).
//
// Idea: cbBTC jitters minute to minute inside a slow drift, so buy a
// sharp dip in small $100 slices, ride the bounce, and bleed out $100 a
// bar when the ride is over. Long only, one order per bar, deterministic:
// every decision comes from the bars seen so far and the account, nothing
// else. Tuned on this competition's dev window (24h ending 2026-12-01
// 18:00 UTC): +286 bps drift, 617 bps range, frequent 20-30 bps dips.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One slice is $100 = 100_000_000 micro-USDC.
const SLICE = 100_000_000n;
const MIN_NOTIONAL = 1_000_000n;
const MAX_SLIP = 150;
const TOTAL_BARS = 1440;
// No fresh entries in the last hour of the window.
const LAST_ENTRY_SEQ = TOTAL_BARS - 60;

// Core tier: ride a strong dip with up to ten $100 slices.
const CORE_SLICES = 10;
const CORE_HOLD_BARS = 240;
const CORE_TP_BPS = 250n;
const CORE_TRAIL_BPS = 150n;

// Scout tier: while flat, a small probe on a mild dip or a rising trend,
// capped at three slices and a short hold. It stops entirely once the
// guardrail is met (20 fills), so it never pays churn tax after that.
const SCOUT_SLICES = 3;
const SCOUT_HOLD_BARS = 30;
const SCOUT_TP_BPS = 100n;
const SCOUT_TRAIL_BPS = 60n;
const SCOUT_IDLE_BARS = 40;
const SCOUT_STOP_FILLS = 20;

// While accumulating, keep buying slices while the dip persists or the
// price stays near the first entry.
const ACCUM_BARS = 12;
const ACCUM_WITHIN_BPS = 25n;

// Shared ride-ender: a steep slide over 10 or 60 bars kills any ride.
const SLIDE_BPS = 120n;

// --- run state (all derived from bars + fills, so replays are identical) ---
const closes: bigint[] = [];
let mode: 'flat' | 'core' | 'scout' = 'flat';
let entrySeq = 0;
let firstEntryClose = 0n;
let peakClose = 0n;
// Running average of the closes on which buys were decided.
let buyCloseSum = 0n;
let buyCount = 0;
let slicesBought = 0;
let exiting = false;
let filledOrders = 0;
let lastFlatSeq = -40;

// Return over the last n bars, in bps, or null when history is short.
function retBps(n: number): bigint | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - n]!;
  if (then === 0n) return null;
  return ((now - then) * 10000n) / then;
}

// A strong dip: the trigger for a core entry.
function strongDip(): boolean {
  const r5 = retBps(5);
  const r3 = retBps(3);
  const r1 = retBps(1);
  if (r5 !== null && r5 <= -30n) return true;
  if (r3 !== null && r3 <= -25n) return true;
  if (r1 !== null && r1 <= -25n) return true;
  return false;
}

// A mild dip: enough for a small scout probe, not a core ride.
function mildDip(): boolean {
  const r3 = retBps(3);
  return r3 !== null && r3 <= -15n;
}

// A strong rising trend over the last hour.
function risingTrend(): boolean {
  const r60 = retBps(60);
  return r60 !== null && r60 >= 50n;
}

// The scout only runs while flat and idle, and stops once 20 orders
// have filled anywhere (the guardrail is met, no more churn).
function scoutAllowed(seq: number): boolean {
  return filledOrders < SCOUT_STOP_FILLS && seq - lastFlatSeq >= SCOUT_IDLE_BARS;
}

// Average entry close of the current ride.
function avgEntryClose(): bigint {
  return buyCount === 0 ? firstEntryClose : buyCloseSum / BigInt(buyCount);
}

// How many base units $100 buys at this close (rounded up, so the sell
// is always worth at least $100 unless it empties the position).
function qtyForSlice(state: BarsState, close: bigint): bigint {
  const meta = state.symbols.get(SYMBOL);
  if (meta === undefined) return 0n;
  const scale = BigInt(meta.qty_scale + meta.price_scale);
  const quote = BigInt(state.hello.capital.quote_scale);
  const num = SLICE * 10n ** scale;
  const den = close * 10n ** quote;
  return (num + den - 1n) / den;
}

function buySlice(state: BarsState): OrderInput[] {
  const spend = state.cash < SLICE ? state.cash : SLICE;
  if (spend < MIN_NOTIONAL) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP }];
}

function sellSlice(state: BarsState, close: bigint): OrderInput[] {
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held <= 0n) return [];
  const qty = qtyForSlice(state, close);
  const sellQty = qty >= held ? held : qty;
  return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIP }];
}

function noteBuy(close: bigint): void {
  buyCloseSum += close;
  buyCount += 1;
  slicesBought += 1;
}

function startRide(tier: 'core' | 'scout', seq: number, close: bigint): void {
  mode = tier;
  entrySeq = seq;
  firstEntryClose = close;
  peakClose = close;
  buyCloseSum = 0n;
  buyCount = 0;
  slicesBought = 0;
  exiting = false;
  noteBuy(close);
}

// Should the current ride end now? Take profit, trailing stop, steep
// slide, or the hold cap running out.
function rideOver(state: BarsState, seq: number, close: bigint): boolean {
  const avg = avgEntryClose();
  const tp = mode === 'core' ? CORE_TP_BPS : SCOUT_TP_BPS;
  const trail = mode === 'core' ? CORE_TRAIL_BPS : SCOUT_TRAIL_BPS;
  const holdCap = mode === 'core' ? CORE_HOLD_BARS : SCOUT_HOLD_BARS;
  if (close >= (avg * (10000n + tp)) / 10000n) return true;
  if (peakClose > avg && close <= (peakClose * (10000n - trail)) / 10000n) return true;
  const r10 = retBps(10);
  if (r10 !== null && r10 <= -SLIDE_BPS) return true;
  const r60 = retBps(60);
  if (r60 !== null && r60 <= -SLIDE_BPS) return true;
  if (seq - entrySeq >= holdCap) return true;
  return false;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null || state.warmingUp) return [];
  closes.push(close);
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledOrders += 1;
  }
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;

  if (held > 0n) {
    if (close > peakClose) peakClose = close;
    if (!exiting && rideOver(state, state.seq, close)) exiting = true;
    if (exiting) return sellSlice(state, close);
    // Accumulate: in the first bars after entry, keep adding $100 slices
    // while the dip is still there or the price hugs the first entry.
    const cap = mode === 'core' ? CORE_SLICES : SCOUT_SLICES;
    const nearEntry = close <= (firstEntryClose * (10000n + ACCUM_WITHIN_BPS)) / 10000n;
    if (state.seq - entrySeq <= ACCUM_BARS && slicesBought < cap && (strongDip() || nearEntry)) {
      const orders = buySlice(state);
      if (orders.length > 0) noteBuy(close);
      return orders;
    }
    return [];
  }

  // Flat: the ride just ended (or never started).
  if (mode !== 'flat') {
    mode = 'flat';
    slicesBought = 0;
    exiting = false;
    lastFlatSeq = state.seq;
  }
  if (state.seq >= LAST_ENTRY_SEQ) return [];

  // Core entry on a strong dip.
  if (strongDip()) {
    const orders = buySlice(state);
    if (orders.length > 0) startRide('core', state.seq, close);
    return orders;
  }
  // Scout probe while flat and idle: a mild dip, or a rising 60-bar trend.
  if (scoutAllowed(state.seq) && (mildDip() || risingTrend())) {
    const orders = buySlice(state);
    if (orders.length > 0) startRide('scout', state.seq, close);
    return orders;
  }
  return [];
}

await runBars({ onBatch });
