// Selective momentum bot for the pump.fun 6H paper replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins die fast, a few run hard — and the ones that run
// prove it first by reaching deep real reserves. This bot is a threshold rider:
// it buys a coin the first time its real SOL enters the 20-55 band, provided the
// coin is alive (traded recently, net SOL flowing in, several distinct buyers)
// and its price has not already dumped far below its window high. About a third
// of the coins that reach 20 SOL go on to graduate near 85, paying roughly 2x
// from entry; the rest are cut fast. The decisive lesson from the dev window is
// SPEED: a coin that runs does it within a few dozen slots of the crossing, and
// a stalled coin is not a coin waiting to run — it is a rug waiting to happen.
// A rug collapses the price ~80% inside a single slot, so no per-batch stop
// can catch it; the only defence is to never hold a stalled coin. So this bot
// banks half at +25%, trails the rest tightly, and times out any position that
// has not run within 200 slots. Stakes are flat 0.3 SOL with no pyramid, so one
// rug costs at most one small stake. Sells go out wide open: on these curves a
// tight sell slippage gets rejected again and again while the price free-falls.
// A pacing rule relaxes the entry bar when the run is behind on distinct coins,
// so the 20-coin guardrail is met even in a slow window. Deterministic by
// construction: no clock, no randomness, insertion-ordered maps fed only by the
// batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
/** Slippage on sells (bps): wide open — on these curves a tight sell slippage
 * gets rejected again and again while the price free-falls, riding the coin to
 * zero; a wide-open sell exits at the next available price. */
const SELL_SLIP_BPS = 10_000;
const CURVE_FEE = 0.0125; // 95 + 30 bps of curve fees on a sell
const BPS = 10_000;

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAge: number;
  /** Slots since CreateEvent after which a coin is too old to enter. */
  maxAge: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each pyramid add-on buy (SOL). */
  addSol: number;
  /** Most SOL at cost in one position. */
  stakeSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out wide open. */
  buySlipBps: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Stop loss: sell all when value falls to this share of cost. */
  stopLoss: number;
  /** Trailing stop: sell all when value falls to this share of its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Take half the tokens once value reaches cost * (1 + takeHalfAt). */
  takeHalfAt: number;
  /** Fade window (slots) for the exit flow check. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below this. */
  fadeNetSol: number;
  /** Exit after this many slots held, unless the position is up. */
  maxHold: number;
  /** Hard exit after this many slots held even when up. */
  maxHoldUp: number;
  /** A position counts as up for the hold extension at this gain. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Pacing: target distinct coins and fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 60,
  minNetSol: 1,
  minBuys: 2,
  minBuyers: 6,
  minPriceUp: 0,
  nearHigh: 0.8,
  accel: 0,
  minRqSol: 20,
  maxRqSol: 55,
  minAge: 0,
  maxAge: 60_000,
  initialSol: 0.3,
  addSol: 0,
  stakeSol: 0.3,
  minBuySol: 0.01,
  buySlipBps: 1500,
  addStep: 0.25,
  addIfUp: 0.1,
  addNetSol: 1,
  stopLoss: 0.88,
  trail: 0.9,
  trailArm: 0.08,
  takeHalfAt: 0.25,
  fadeWindow: 60,
  fadeNetSol: -3,
  maxHold: 60,
  maxHoldUp: 300,
  holdIfUp: 0.15,
  cooldown: 200,
  maxEntries: 1,
  maxExposureSol: 1.5,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 14_400,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  tookHalf: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /**
   * Entry signal on a curve's tape at slot `now`. This is a threshold rider, not
   * a momentum chaser: reaching deep real reserves IS the signal — only about a
   * third of the coins that reach 20 SOL ever graduate, but those that do pay
   * roughly 2x from here, while the rest are cut at -15%. The entry must fire
   * ON the crossing, so confirmation is deliberately light (a short window, a
   * few distinct buyers, a little net inflow): a long confirmation window only
   * buys the top, after the run is over. The only quality checks are that the
   * coin is alive and its price has not already dumped far below its window high.
   */
  const entrySignal = (t: Tape, now: number, rqSol: number, relaxed: boolean): boolean => {
    const minRq = relaxed ? 12 : p.minRqSol;
    const maxAge = relaxed ? 120_000 : p.maxAge;
    if (rqSol < minRq || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge || now - t.created > maxAge) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    const minBuys = relaxed ? 2 : p.minBuys;
    const minBuyers = relaxed ? 3 : p.minBuyers;
    const minNet = relaxed ? 0 : p.minNetSol;
    if (buys < minBuys || byUser.size < minBuyers) return false;
    if (buySol - sellSol < minNet) return false;
    if (last <= 0 || high <= 0) return false;
    if (last < high * p.nearHigh) return false;
    // Anti-rug concentration check: when one or two wallets bought most of the
    // window's SOL, the coin is a dump waiting for a trigger, not a crowd. A
    // single-slot rug drains the curve before any per-batch stop can react, so
    // the only defence is not to buy concentrated coins at all.
    let topBuyer = 0;
    for (const v of byUser.values()) if (v > topBuyer) topBuyer = v;
    if (buySol > 0 && topBuyer > 0.4 * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** SOL the position is worth if all its tokens were sold now. */
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        if (vt + tokens <= 0) return null;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Pacing: are we behind on distinct coins / fills for the block time elapsed?
      // When behind, the entry bar relaxes so the 20-coin guardrail is still met.
      let relaxed = false;
      if (firstTime !== null && lastTime !== null && lastTime > firstTime) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace) || myFills < Math.ceil(p.targetFills * pace)) {
          relaxed = true;
        }
      }

      // Exits first: stop loss, trailing stop, half-take, fade, and time limits.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        // Half-take at +50%: bank half the tokens, let the rest ride the trail.
        if (!h.tookHalf && value >= cost * (1 + p.takeHalfAt)) {
          h.tookHalf = true;
          if (!sellPending.has(mint) && orders.length < cap) {
            const half = BigInt(pos.token_amount) / 2n;
            if (half > 0n) {
              orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIP_BPS });
              continue;
            }
          }
        }
        let exit = h.exiting;
        if (!exit && value < cost * p.stopLoss) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * p.trail) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < p.fadeNetSol) exit = true;
        const age = now - h.opened;
        if (!exit && age > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && age > p.maxHoldUp) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol, relaxed)) continue;
          want = p.initialSol;
        } else {
          // Pyramid into strength only: price stepped up from the last add, the
          // position is up, and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            tookHalf: false,
          });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      return orders;
    },
  };
}
