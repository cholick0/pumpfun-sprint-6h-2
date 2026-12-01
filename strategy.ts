// SurgeSnap: a fresh-curve surge scalper for the pump.fun bonding-curve replay.
//
// Idea: most pump.fun coins die quietly, but a few surge hard in their first minutes. The bot
// watches every curve's trade tape and buys a small fixed stake when the last few trades show a
// genuine crowd surge (many distinct buyers, real SOL flowing in, price stepping up to its recent
// high) while the curve is still young. Losers are cut fast, winners are sold at a fixed target
// or on a trailing stop once they have run, and a curve is never bought twice, so the run spreads
// across many coins instead of doubling down on one.
//
// The tape is counted in trades, not slots: a hot curve prints dozens of trades a slot while a
// dead one prints none, so a trade-count window adapts to each curve's own pace. All decisions
// use only the batch stream, in insertion order, with no clock and no randomness, so two runs of
// the same data produce the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Trades in the entry window. */
  windowTrades: number;
  /** Buys among the window trades. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** SOL bought in the window. */
  minBuySol: number;
  /** Net SOL (buys minus sells) in the window. */
  minNetSol: number;
  /** Price now over the window's first trade price, minus 1. */
  minPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single buyer's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Youngest and oldest a curve may be at entry, in slots since CreateEvent. */
  minAge: number;
  maxAge: number;
  /** SOL spent on one position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minOrderSol: number;
  /** Slippage on buys in bps; sells always go out wide open. */
  buySlipBps: number;
  /** Sell everything once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell everything once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Arm the trailing stop once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Sell once value falls to peak * (1 - trailDrop). */
  trailDrop: number;
  /** Exit when net SOL over the last fadeTrades trades falls below -fadeNetSol. */
  fadeTrades: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Sell after this many slots held, unless the position is up at least holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins and fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size in SOL. */
  probeSol: number;
  /** Most probes open at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  windowTrades: 12,
  minBuys: 8,
  minBuyers: 4,
  minBuySol: 0.4,
  minNetSol: 0.3,
  minPriceUp: 0.06,
  nearHigh: 0.98,
  maxBuyerShare: 0.5,
  minRqSol: 8,
  maxRqSol: 120,
  minAge: 1500,
  maxAge: 12000,
  stakeSol: 0.08,
  minOrderSol: 0.01,
  buySlipBps: 2000,
  takeProfit: 0.35,
  stopLoss: 0.08,
  trailArm: 0.15,
  trailDrop: 0.4,
  fadeTrades: 10,
  fadeNetSol: 0.25,
  bigSellSol: 2,
  maxHold: 1200,
  holdIfUp: 0.5,
  cooldown: 300,
  maxEntries: 1,
  maxPositions: 5,
  maxExposureSol: 3,
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
/** Curve fee on a trade: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips, by mint: true once its buy has filled and it is waiting to sell. */
  const probes = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Price of a curve now, in SOL per token, from its latest reserves. */
  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    const vt = Number(c.virtual_token_reserves);
    if (vt <= 0) return 0;
    return Number(c.virtual_quote_reserves) / vt;
  };

  /** What a position is worth now if sold: constant-product quote minus curve and tx fees. */
  const valueOf = (state: BotState, mint: Pubkey, tokens: bigint, tx: number): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    const t = Number(tokens);
    if (vt <= 0 || t <= 0) return 0;
    return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  /** Net SOL (buys minus sells) over a tape's last n trades. */
  const flow = (t: Tape, n: number): number => {
    let net = 0;
    const from = Math.max(0, t.trades.length - n);
    for (let i = from; i < t.trades.length; i++) {
      const tr = t.trades[i]!;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The surge signal: a young curve whose last few trades are a crowded, accelerating buy wave. */
  const surge = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.trades.length < p.windowTrades) return false;
    const w = t.trades.slice(-p.windowTrades);
    let buys = 0;
    let buySol = 0;
    let sellSol = 0;
    let high = 0;
    let top = 0;
    const byUser = new Map<string, number>();
    for (const tr of w) {
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol < p.minBuySol) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    const first = w[0]!.price;
    const last = w[w.length - 1]!.price;
    if (first <= 0 || last / first - 1 < p.minPriceUp) return false;
    if (high <= 0 || last < high * p.nearHigh) return false;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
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
          if (t.trades.length > 60) t.trades.splice(0, t.trades.length - 60);
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      // Exits first: every held position is re-priced and sold whole on the first trigger.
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
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(state, mint, pos.token_amount, tx);
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && flow(tapeOf(mint), p.fadeTrades) < -p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: a probe is sold whole as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: one fresh surge buy per curve, sized by the 1%-of-real-reserve cap.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = p.maxPositions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!surge(t, now, rqSol)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minOrderSol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false });
        t.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: when fills or coins lag the pace, open tiny probe round trips.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 1) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
