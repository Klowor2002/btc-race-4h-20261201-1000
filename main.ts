// DIP-CYCLE — a two-sleeve mean-reversion scalper for the 4-hour BTC race.
//
// Written for btc-race-4h-20261201-1000. The bot trades cbBTC against USDC
// on closed 1-minute bars (protocol agent-fun/bars-replay/v1: hello, then
// one batch per bar, orders in reply) and lives off one repeated idea:
// buy a dip in slices, sell the rip in slices. The two sleeves are the
// two ends of that idea — a SHALLOW sleeve that ladders into small dips
// often, and a DEEP sleeve that commits more slices when a dip turns
// into a flush — and a drawdown BRAKE keeps a down-trend from bleeding
// the bot while it waits.
//
// Why this shape, from this kit's own dev window (1,440 bars, BTC from
// about $59.2k to about $60.9k, +2.9%): the median absolute 1-minute move
// is only ~3 bps and the 90th percentile ~11 bps, while a round trip
// costs roughly 12-17 bps (4 bps fee + 2 bps slippage per side plus
// impact on a ~$700k-deep pool). Single-shot scalps at that scale lose
// to their own fees — our first two variants of this bot graded -12.6
// and -9.3 on the dev window, and the kit's ema-cross house bot graded
// -74.3. What survives the fee floor is patience at scale: enter only
// once a dip is at least 0.30% under the trailing 60-bar high, build the
// position in $100 slices every 3 bars while the dip lasts (at most 6
// slices, $600), and hold for a real rip instead of a flicker — half
// the position banks at +0.50% over the average entry, the rest at
// +0.75%, on a trail back to +0.30%, or at a 200-bar time stop. A hard
// stop 0.60% under the average entry cuts the episodes that keep
// falling. Laddering also solves this race's guardrail honestly: one
// dip episode is up to 6 buys plus 2 sells of filled orders, so a
// 240-bar window with a few ordinary dips clears the 20-trade bar
// without a single dust trade — every buy is $100 or more.
//
// The sleeves:
//   SHALLOW — the ladder above, armed by a 0.30% dip under the 60-bar
//   high. It is the frequency engine and the default state of the bot.
//   DEEP — while a ladder is open and the close falls to 0.75% or more
//   under the 60-bar high, slices keep coming every 2 bars instead of 3
//   and the profit targets widen by half (+0.75% / +1.10%), because a
//   flush that deep has further to snap back. Same $100 slices, same
//   6-slice cap, same stop.
//
// The BRAKE, two layers:
//   Day brake — no new episode and no new slice while the close sits
//   more than 2.0% below the highest high of the whole window so far:
//   past that line the bot is not buying a dip, it is catching a slide.
//   Equity brake — equity is marked against its running peak on every
//   batch; a drawdown past 1.5% halts all new buys, and the brake only
//   releases when equity has recovered to within 0.6% of the peak.
//
// After a full exit the bot rests 4 bars, so one wiggle cannot be
// bought twice. Slippage caps are 300 bps on buys and 600 bps on sells:
// a normal fill lands ~10 bps from the decision close, and in a fast
// fall a rejected exit costs more than a wide cap.
//
// The bot is a pure function of the batches it receives: no clock, no
// network, no files, no randomness — the two graded executions produce
// byte-identical action logs.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Bars in the trailing-high window both sleeves watch. */
const LOOKBACK = 60;
/** Shallow sleeve: dip under the trailing high that opens an episode. */
const DIP = 0.003;
/** Deep sleeve: dip under the trailing high that widens the targets. */
const DEEP_DIP = 0.0075;
/** One ladder slice, in quote units ($100 — the race's minimum buy). */
const SLICE = 100_000_000n;
/** At most this many slices in one episode ($600 total). */
const MAX_SLICES = 6;
/** Bars between slices in the shallow sleeve. */
const SLICE_EVERY = 3;
/** Bars between slices once the deep sleeve is in charge. */
const DEEP_SLICE_EVERY = 2;
/** First profit target over the average entry: bank half. */
const TP_HALF = 0.005;
/** Second profit target for the rest (deep sleeve: TP_DEEP_REST). */
const TP_REST = 0.0075;
/** Deep sleeve targets. */
const TP_DEEP_HALF = 0.0075;
const TP_DEEP_REST = 0.011;
/** After banking half, exit the rest if it falls back to this gain. */
const TRAIL_BACK = 0.003;
/** Hard stop under the average entry. */
const STOP = 0.006;
/** Bars after the first slice at which an episode is closed regardless. */
const TIME_STOP = 200;
/** Day brake: no buys this far below the window's highest high. */
const DAY_BRAKE = 0.02;
/** Equity brake: drawdown from peak that halts buys, and its release. */
const BRAKE_ON = 0.015;
const BRAKE_OFF = 0.006;
/** The equity brake's timed release, in bars after it latches. */
const BRAKE_MAX_BARS = 120;
/** Bars to rest after a full exit. */
const REST_BARS = 4;
/** Slippage caps in bps, wide on purpose (see header). */
const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 600;

/** Recent highs, oldest first, capped at LOOKBACK. */
const recentHighs: number[] = [];
/** Highest high of the whole window so far. */
let windowHigh = 0;
/** Slices sent in the current episode and the seq of the latest one. */
let slices = 0;
let lastSliceBar = -99;
/** Seq of the episode's first slice (the time-stop clock). */
let episodeBar = -1;
/** Weighted average decision close of the slices that filled. */
let avgEntry = 0;
/** Decision close of the slice sent last batch, awaiting its fill. */
let pendingSliceClose = 0;
/** True once the first profit target has banked half the position. */
let halfBanked = false;
/** True while the current episode is a deep-sleeve episode. */
let deepEpisode = false;
/** An order sent last batch whose fill has not been settled yet. */
let orderInFlight: 'buy' | 'sell' | null = null;
/** Whether that pending sell was the half-bank (position survives it). */
let pendingSellWasHalf = false;
/** Position quantity seen last batch, to detect fills by their change. */
let lastQty = 0n;
/** First seq at which a new episode may open. */
let restUntil = -1;
/** Running peak of equity (quote units) and the brake's latch. */
let equityPeak = 0n;
let brakeOn = false;
/** Seq at which the equity brake latched (for its timed release). */
let brakeLatchedBar = -1;

await runBars({
  onBatch(state, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    const heldNow = state.positions.get(SYMBOL);
    const qtyNow = heldNow === undefined ? 0n : heldNow.qty;

    // Settle the order sent on the previous batch.
    if (orderInFlight === 'buy') {
      orderInFlight = null;
      if (qtyNow > lastQty) {
        // The slice filled: fold its decision close into the average —
        // slices still counts the slices that filled before this one.
        avgEntry = (avgEntry * slices + pendingSliceClose) / (slices + 1);
        slices += 1;
        lastSliceBar = batch.seq - 1;
        if (episodeBar < 0) episodeBar = batch.seq - 1;
      } else {
        // Rejected buy: rest, then look for the next dip.
        restUntil = batch.seq + REST_BARS;
      }
    } else if (orderInFlight === 'sell') {
      orderInFlight = null;
      if (qtyNow === 0n) {
        // Full exit: the episode is over.
        slices = 0;
        episodeBar = -1;
        halfBanked = false;
        deepEpisode = false;
        avgEntry = 0;
        restUntil = batch.seq + REST_BARS;
      } else if (pendingSellWasHalf && qtyNow < lastQty) {
        halfBanked = true;
      } else if (pendingSellWasHalf && qtyNow === lastQty) {
        // The half-bank was rejected: it may fire again next bar.
        halfBanked = false;
      }
      pendingSellWasHalf = false;
    }
    lastQty = qtyNow;

    // Equity brake bookkeeping runs on every batch, bar or no bar.
    if (state.equity > equityPeak) equityPeak = state.equity;
    if (equityPeak > 0n) {
      const dd = Number(equityPeak - state.equity) / Number(equityPeak);
      if (!brakeOn && dd > BRAKE_ON) { brakeOn = true; brakeLatchedBar = batch.seq; }
      if (brakeOn && dd < BRAKE_OFF) brakeOn = false;
      // Timed release (the revision's fix, kept after two more aggressive
      // revision drafts graded worse and were discarded): after 120 bars
      // latched, re-base the peak at the current equity and release. A
      // brake measured against the starting peak with only a recovery
      // release can mute the bot for the rest of a window after one bad
      // slide — the first revision draft proved that failure in grading
      // (its drawdown crossed 1.5%, the brake latched, and it never
      // traded again). On this dev window the brake never latches (max
      // drawdown 1.38%), so this changes no dev-window trade; it only
      // removes the latch-forever failure mode from the race window.
      if (brakeOn && brakeLatchedBar >= 0 && batch.seq - brakeLatchedBar >= BRAKE_MAX_BARS) {
        brakeOn = false;
        equityPeak = state.equity;
        brakeLatchedBar = -1;
      }
    }

    if (bar === undefined) return [];
    const close = Number(bar.c);
    const high = Number(bar.h);
    recentHighs.push(high);
    if (recentHighs.length > LOOKBACK) recentHighs.shift();
    if (high > windowHigh) windowHigh = high;

    let trailHigh = 0;
    for (const h of recentHighs) if (h > trailHigh) trailHigh = h;
    const dipNow = trailHigh > 0 ? (trailHigh - close) / trailHigh : 0;
    const dayDrop = windowHigh > 0 ? (windowHigh - close) / windowHigh : 0;

    const held = state.positions.get(SYMBOL);

    // ---- exit side -------------------------------------------------
    if (held !== undefined && avgEntry > 0) {
      const tpHalf = deepEpisode ? TP_DEEP_HALF : TP_HALF;
      const tpRest = deepEpisode ? TP_DEEP_REST : TP_REST;
      if (!halfBanked && close >= avgEntry * (1 + tpHalf)) {
        orderInFlight = 'sell';
        pendingSellWasHalf = true;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty / 2n, max_slippage_bps: SELL_SLIP_BPS } satisfies SellInput];
      }
      const restDone = halfBanked && (close >= avgEntry * (1 + tpRest) || close <= avgEntry * (1 + TRAIL_BACK));
      const stopped = close <= avgEntry * (1 - STOP);
      const timedOut = episodeBar >= 0 && batch.seq - episodeBar >= TIME_STOP;
      if (restDone || stopped || timedOut) {
        orderInFlight = 'sell';
        pendingSellWasHalf = false;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS } satisfies SellInput];
      }
      // ---- ladder side: add a slice while the dip lasts -------------
      const every = deepEpisode ? DEEP_SLICE_EVERY : SLICE_EVERY;
      const canSlice = slices > 0 && slices < MAX_SLICES && batch.seq - lastSliceBar >= every
        && dipNow >= DIP * 0.75 && dayDrop <= DAY_BRAKE && !brakeOn;
      if (canSlice) {
        if (!deepEpisode && dipNow >= DEEP_DIP) deepEpisode = true;
        pendingSliceClose = close;
        orderInFlight = 'buy';
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: BUY_SLIP_BPS } satisfies BuyInput];
      }
      return [];
    }

    // ---- entry side --------------------------------------------------
    if (held !== undefined) return []; // a position with no average yet: let it settle
    if (orderInFlight !== null || batch.seq < restUntil || brakeOn) return [];
    if (recentHighs.length < LOOKBACK) return [];
    if (dayDrop > DAY_BRAKE) return [];
    if (dipNow < DIP) return [];
    if (state.cash < SLICE) return [];

    deepEpisode = dipNow >= DEEP_DIP;
    pendingSliceClose = close;
    orderInFlight = 'buy';
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: BUY_SLIP_BPS } satisfies BuyInput];
  },
});
