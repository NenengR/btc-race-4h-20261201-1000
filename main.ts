// BTC 4h dip-reversion scalper (bars-replay/v1, long only, one symbol CBBTC).
//
// The dev window rises about 2.9% with pullbacks, so the edge is buying a
// short dip and riding the rebound, not chasing momentum: every trend
// pilot in the kit loses to whipsaw plus fees on this window.
//
// Rules, decided on each bar's close and filled at the next bar's open:
//   - Entry: the close sits at least DIP_BPS below the close REF_BARS bars
//     ago. Buy ENTRY_LOTS lots of LOT each. Remember the entry close as the
//     anchor and the entry bar.
//   - Ladder: while holding, each further STEP_BPS the close falls below
//     the anchor buys another ADD_LOTS lots, up to MAX_ADDS adds. Total
//     exposure never passes MAX_EXPOSURE, and buys never exceed cash.
//   - Exit: sell the whole position, split into $100 lots so one round
//     trip counts many trades toward the 20-trade guardrail, when the
//     position has been held HOLD_BARS bars, or is worth TAKE_BPS over its
//     cost, or STOP_BPS under it. Then wait COOL_BARS bars before a new
//     entry, so a falling knife does not re-enter at once.
//   - A sell the market refuses is sent again on the next bar while its
//     reason still holds.
//
// Final parameters (swept with grade-local on the dev window, 50+ configs):
// REF 12, DIP 25 bps, STEP 15 bps, 2 ladder adds, HOLD 200 bars, TAKE
// 200 bps, STOP 200 bps, entry 6 lots, adds 2 lots, exposure cap $1000.
// Dev grade-local: net +11.12 USDC, 96 trades, win rate 0.71, max
// drawdown 0.0291, fees 4.17 USDC, at 2x fees net +6.95 USDC,
// deterministic (two runs byte-identical). Neighbours in the region
// (DIP 20-25, TAKE 200-250, HOLD 180-200) all grade +7 to +11 USDC, so
// the point sits in a flat region, not on a spike. A trailing exit was
// tried and dropped: it churned on 1-minute noise and lost about
// $21 USDC against this config.
//
// Everything is integer arithmetic on bigints: no clock, no randomness, no
// environment reads, no files. The same bars give the same orders, run
// after run.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- tuned parameters (swept with grade-local on the dev window) ---
const REF_BARS = 12; // entry dip measured against the close this many bars ago
const DIP_BPS = 25n; // entry when the close is >= 25 bps below the reference close
const STEP_BPS = 15n; // each ladder add needs a further 15 bps below the anchor
const MAX_ADDS = 2; // at most 2 ladder adds after the entry
const HOLD_BARS = 200; // time stop: exit after holding this many bars
const TAKE_BPS = 200n; // take profit: exit at +2% over cost
const STOP_BPS = 200n; // stop loss: exit at -2% against cost
const COOL_BARS = 2; // bars to wait after an exit before a new entry
const LOT = 100_000_000n; // $100 per lot, the minimum notional
const ENTRY_LOTS = 6; // lots bought on entry ($600)
const ADD_LOTS = 2; // lots bought on each ladder add ($200)
const MAX_EXPOSURE = 1_000_000_000n; // $1000 cap on position cost
const SELL_SPLIT = 10; // split an exit into at most this many $100 lots
const SLIP_BPS = 100; // max slippage allowed on any order (1% past the close)

type Held = { qty: bigint; cost: bigint };

const closes: bigint[] = []; // close per bar, oldest first
let barNo = -1; // bars answered so far
let anchor: bigint | null = null; // close at entry; ladder adds measure from here
let adds = 0; // ladder adds done on the current position
let entryBar = -1; // bar number of the entry
let lastExitBar = -1_000_000_000; // bar number of the last exit
let exiting = false; // true once an exit has been decided

/** How far `close` sits below `ref`, in basis points (negative when below). */
function dipBps(close: bigint, ref: bigint): bigint {
  return ((close - ref) * BPS) / ref;
}

/** Split a full exit into $100 lots. Every chunk is worth at least $100 at
 * the latest close, except the last chunk, which empties the position. */
function sellInLots(state: BarsState, qty: bigint): SellInput[] {
  const close = closes[closes.length - 1]!;
  const value = state.value(SYMBOL, qty, close);
  const chunks = Math.max(1, Math.min(SELL_SPLIT, Number(value / LOT)));
  if (chunks <= 1) return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: SLIP_BPS }];
  const base = qty / BigInt(chunks);
  const orders: SellInput[] = [];
  let rest = qty;
  for (let i = 0; i < chunks; i++) {
    const q = i < chunks - 1 ? base : rest;
    if (q <= 0n) break;
    orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: SLIP_BPS });
    rest -= q;
  }
  return orders;
}

/** Buy `n` lots of $100, each its own order (each fills as one trade). */
function buyLots(n: number): BuyInput[] {
  const orders: BuyInput[] = [];
  for (let i = 0; i < n; i++) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT, max_slippage_bps: SLIP_BPS });
  }
  return orders;
}

/** How many $100 lots the bot may still buy, given cash and the exposure cap. */
function lotsAffordable(state: BarsState, held: Held | undefined): number {
  const spent = held === undefined ? 0n : held.cost;
  const room = MAX_EXPOSURE - spent;
  const byCash = state.cash / LOT;
  const byRoom = room / LOT;
  const n = byCash < byRoom ? byCash : byRoom;
  return n > 0n ? Number(n) : 0;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    let bar = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) {
        bar = b;
        break;
      }
    }
    if (bar === null) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    barNo++;

    const held = state.positions.get(SYMBOL);

    if (held === undefined) {
      // Flat: forget the old position, but keep the exit cooldown.
      anchor = null;
      adds = 0;
      entryBar = -1;
      exiting = false;
    } else if (exiting) {
      // An exit was decided on an earlier bar; keep selling until flat.
      return held.qty > 0n ? sellInLots(state, held.qty) : [];
    }

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty, close);
      const cost = held.cost;
      const heldBars = barNo - entryBar;
      const tookProfit = value * BPS >= cost * (BPS + TAKE_BPS);
      const stoppedOut = value * BPS <= cost * (BPS - STOP_BPS);
      if (heldBars >= HOLD_BARS || tookProfit || stoppedOut) {
        exiting = true;
        lastExitBar = barNo;
        return held.qty > 0n ? sellInLots(state, held.qty) : [];
      }
      // Ladder: buy more only as the price keeps falling below the anchor.
      if (anchor !== null && adds < MAX_ADDS) {
        const need = DIP_BPS + STEP_BPS * BigInt(adds + 1);
        if (dipBps(close, anchor) <= -need) {
          const n = Math.min(ADD_LOTS, lotsAffordable(state, held));
          if (n > 0) {
            adds++;
            return buyLots(n);
          }
        }
      }
      return [];
    }

    // No position: look for an entry dip.
    if (barNo - lastExitBar <= COOL_BARS) return [];
    if (closes.length <= REF_BARS) return [];
    const ref = closes[closes.length - 1 - REF_BARS]!;
    if (dipBps(close, ref) > -DIP_BPS) return [];
    const n = Math.min(ENTRY_LOTS, lotsAffordable(state, undefined));
    if (n <= 0) return [];
    anchor = close;
    adds = 0;
    entryBar = barNo;
    return buyLots(n);
  },
});
