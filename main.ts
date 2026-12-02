// Dual-sleeve 1-minute bot for four tokenized US stocks (NVDAx, QQQx, SPYx, TSLAx).
//
// The dev window shows why this bot trades only NVDAX and TSLAX, and why it
// holds for roughly an hour instead of scalping the 1-minute noise:
//   - QQQX and SPYX barely move minute to minute (1-minute stdev ~2 bps and
//     ~1 bp). A full-size round trip pays ~42 bps in fees, slippage and pool
//     impact, so any trade in them has to catch a multi-hour drift to clear
//     its own cost, and on the dev window it almost never does.
//   - NVDAX (~9 bps/min) and TSLAX (~5 bps/min) do move enough, in bursts
//     that last an hour or two, for a patient trend sleeve to pay.
//   - The 1-minute closes are mostly flat (QQQX is flat on ~70% of bars),
//     so every signal here is read off 60-bar structure, never off a single
//     minute's wiggle.
//
// Two independent sleeves share one position slot per symbol (the bot never
// holds more than one position in a symbol; whichever sleeve opens it owns
// the exit rules until it closes):
//
//   1. Momentum sleeve ("mom") — rides the hour-scale drift.
//      Enters when the 60-bar return tops +40 bps. Exits when the 60-bar
//      return falls under -50 bps (the drift is gone), on +5% take-profit,
//      or on -0.3% stop-loss. Full size: half of equity per symbol, so the
//      two traded symbols together can be fully invested. A 30-bar cooldown
//      after any exit keeps it from re-buying the same whipsaw.
//   2. Dip sleeve ("mr") — buys the dip inside the hour, not the trend.
//      Enters when the close sits 40 bps or more under its 60-bar simple
//      moving average. Exits when the close climbs back to that average, or
//      on -0.8% stop-loss. Small size: one eighth of equity, so a dip that
//      keeps dipping costs little. A 10-bar cooldown after any exit.
//
// Exits are re-sent on every bar while their reason still holds, so an order
// the market refuses (a gap past the slippage cap, a missing bar) is retried
// instead of leaving a stale position behind. Every order caps its slippage
// at 100 bps past the close it was decided on.
//
// Everything is a pure function of the bars seen so far: no clock, no
// network, no randomness, no environment. Two runs on the same bars produce
// byte-identical orders. All money math is exact bigint; the 60-bar return
// and the moving average run in float64, which is deterministic run to run.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** The two symbols whose 1-minute moves are big enough to outrun the ~42 bps round trip. */
const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;

/** Momentum sleeve: the 60-bar return that opens a ride, and the one that ends it. */
const MOM_LOOKBACK_BARS = 60;
const MOM_ENTRY_BPS = 40;
const MOM_EXIT_BPS = -50;
/** Take-profit: the position worth 105% of what it cost (fees included). */
const MOM_TP_NUM = 1050n;
const MOM_TP_DEN = 1000n;
/** Stop-loss: the position worth 99.7% of what it cost. */
const MOM_SL_NUM = 997n;
const MOM_SL_DEN = 1000n;
/** Bars of no new momentum entry after any exit in the symbol. */
const MOM_COOLDOWN_BARS = 30;
/** Momentum stake: half of equity per symbol. */
const MOM_STAKE_DEN = 2n;

/** Dip sleeve: the moving-average window, and the dip under it that buys. */
const MR_SMA_BARS = 60;
const MR_DIP_BPS = 40;
/** Stop-loss: the position worth 99.2% of what it cost. */
const MR_SL_NUM = 992n;
const MR_SL_DEN = 1000n;
/** Bars of no new dip entry after any exit in the symbol. */
const MR_COOLDOWN_BARS = 10;
/** Dip stake: one eighth of equity per symbol. */
const MR_STAKE_DEN = 8n;

/** Every order caps its slippage at 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

type Sleeve = 'mom' | 'mr';

/** One traded symbol's history: one close per batch, in batch order. */
interface Series {
  /** Closes so far, oldest first; a batch with no bar for the symbol repeats its last close. */
  closes: number[];
  /** The batch seq of the last sell this bot decided in the symbol (-1e9 before any). */
  lastExitSeq: number;
  /** Which sleeve opened the position currently held, if any. */
  sleeve: Sleeve | null;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], lastExitSeq: -1e9, sleeve: null };
    series.set(symbol, s);
  }
  return s;
}

/** The 60-bar simple moving average of the symbol's closes, or null before 60 bars. */
function sma60(s: Series): number | null {
  const c = s.closes;
  if (c.length < MR_SMA_BARS) return null;
  let sum = 0;
  for (let i = c.length - MR_SMA_BARS; i < c.length; i++) sum += c[i];
  return sum / MR_SMA_BARS;
}

/** The trailing 60-bar return in basis points, or null before 61 bars. */
function ret60Bps(s: Series): number | null {
  const c = s.closes;
  if (c.length <= MOM_LOOKBACK_BARS) return null;
  const now = c[c.length - 1];
  const then = c[c.length - 1 - MOM_LOOKBACK_BARS];
  if (then === 0) return null;
  return ((now - then) / then) * 10_000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold this batch's bars into each traded symbol's history first, so
    // every signal below reads closes that include this bar.
    for (const symbol of TRADE_SYMBOLS) {
      const s = getSeries(symbol);
      const close = state.close(symbol);
      s.closes.push(close === null ? (s.closes.length > 0 ? s.closes[s.closes.length - 1] : NaN) : Number(close));
      // A position the books no longer show has closed: its sleeve is free.
      if (!state.positions.has(symbol)) s.sleeve = null;
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    for (const symbol of TRADE_SYMBOLS) {
      const s = getSeries(symbol);
      const held = state.positions.get(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      if (Number.isNaN(price)) continue;

      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        const sleeve = s.sleeve ?? 'mom';
        let exit = false;
        if (sleeve === 'mr') {
          const avg = sma60(s);
          if (avg !== null && price >= avg) exit = true;
          if (value * MR_SL_DEN <= held.cost * MR_SL_NUM) exit = true;
        } else {
          const ret = ret60Bps(s);
          if (ret !== null && ret < MOM_EXIT_BPS) exit = true;
          if (value * MOM_TP_DEN >= held.cost * MOM_TP_NUM) exit = true;
          if (value * MOM_SL_DEN <= held.cost * MOM_SL_NUM) exit = true;
        }
        if (exit) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.lastExitSeq = batch.seq;
        }
        continue;
      }

      // No position: momentum first, the dip sleeve second.
      const sinceExit = batch.seq - s.lastExitSeq;
      const ret = ret60Bps(s);
      if (ret !== null && ret >= MOM_ENTRY_BPS && sinceExit >= MOM_COOLDOWN_BARS) {
        let stake = state.equity / MOM_STAKE_DEN;
        const room = state.weightRoom(symbol);
        if (stake > room) stake = room;
        if (stake > cash) stake = cash;
        if (stake >= minNotional && stake > 0n) {
          buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.sleeve = 'mom';
          cash -= stake;
        }
        continue;
      }
      const avg = sma60(s);
      if (avg !== null && sinceExit >= MR_COOLDOWN_BARS && price <= avg * (1 - MR_DIP_BPS / 10_000)) {
        let stake = state.equity / MR_STAKE_DEN;
        const room = state.weightRoom(symbol);
        if (stake > room) stake = room;
        if (stake > cash) stake = cash;
        if (stake >= minNotional && stake > 0n) {
          buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.sleeve = 'mr';
          cash -= stake;
        }
      }
    }

    const orders: OrderInput[] = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    return orders;
  },
});
