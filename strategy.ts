// Surge-rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die, but a coin that is *already* climbing on broad,
// still-accelerating buy flow tends to climb further before it rolls over. The bot
// only buys the strongest surges — real SOL of at least 20, price up 15% over
// 100 slots on at least 15 distinct buyers with 2 SOL of net inflow, still
// within 4% of the window high — one small, fixed stake per coin, and then banks
// the win in tranches as the price climbs: a quarter of the tokens at +15%,
// another quarter at +30%, another at +50%, and the last quarter rides a wide
// trailing stop. No pyramiding, no re-entry on the same coin. Wide exits on
// purpose: tight stops and flow exits chopped winners on the dev window, while
// the runners that pay for the losers need room to run. The tranches matter
// because the tape shows coordinated dumps that erase 80%+ of a coin's price
// inside a single slot: no stop-loss can react to that, so the only defence is
// to have already banked most of the position before it happens.
//
// Entry (all must hold on a batch where the coin traded):
//   - the curve is at least minAge slots old (the very first seconds are noise),
//   - real SOL sits inside [minRqSol, maxRqSol] (liquid enough to exit, not so
//     large the move is already over),
//   - price rose at least minRise over the last `window` slots,
//   - at least minBuyers distinct wallets bought in that window,
//   - net buy SOL over the window is at least minNetSol (flow still positive),
//   - price is within `nearHigh` of the window high (still rising, not fading),
//   - the latest trade is a buy.
// The stake is a fixed `stakeSol`, capped by 97% of the harness's per-reply
// size cap (1% of real SOL) and by free cash; a buy smaller than minBuySol is
// never sent, so every entry can count toward the 20-coin guardrail.
//
// Exits, decided every batch from the price (virtual SOL per token) against the
// entry price and the peak price since entry:
//   - ladder: at +15% / +30% / +50% over the entry price the bot sells enough
//     tokens to have banked 25% / 50% / 75% of the initial position (one sell
//     per batch, covering every rung crossed, for one tx fee),
//   - what is left exits whole on a `stopLoss` fall under the entry price, on a
//     trailing stop of `trail` once the price has been up `trailArm`, or at
//     maxHold. (The flow exit is disabled in the defaults: it fired on ordinary
//     pullbacks and chopped winners.)
// A curve that completes is closed by the replay itself.
//
// Guardrail pacing: the run must end with a round trip of >= 0.01 SOL on at
// least 20 coins. The bot counts its own filled orders and coins; while it
// lags the pace (targetCoins / targetFills scaled by block-time elapsed over
// paceSecs) it opens tiny probe round trips (probeSol in, sold whole as soon
// as the buy lands) on liquid coins, at most one probe at a time. Probes are
// cheap insurance that only fires when the main strategy is behind.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no I/O, iteration only over insertion-ordered maps fed by
// the batch stream (held positions are visited in sorted mint order), so the
// two graded executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window (slots). */
  window: number;
  /** Price now over price `window` slots ago, minus 1. */
  minRise: number;
  /** Distinct buying wallets inside the window. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL per position (one buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending (tx fees are 105k lamports per order). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Price rise over the entry price that banks the next ladder rung. */
  ladderAt: number[];
  /** Cumulative share of the initial tokens sold once each rung is reached. */
  ladderCum: number[];
  /** Stop loss (fraction under the entry price): sell everything left. */
  stopLoss: number;
  /** Trailing stop arms once the price reaches entry * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop (fraction off the peak price): sell everything left. */
  trail: number;
  /** Exit when net SOL over flowWindow slots falls below -exitFlowSol. */
  flowWindow: number;
  exitFlowSol: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Guardrail pacing targets (coins / fills) over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL). */
  probeSol: number;
  /** Real SOL a probe coin must hold. */
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 100,
  minRise: 0.15,
  minBuyers: 15,
  minNetSol: 2.0,
  nearHigh: 0.96,
  minRqSol: 20,
  maxRqSol: 70,
  minAge: 100,
  stakeSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 2000,
  ladderAt: [0.15, 0.3, 0.5],
  ladderCum: [0.25, 0.5, 0.75],
  stopLoss: 0.25,
  trailArm: 0.05,
  trail: 0.25,
  flowWindow: 40,
  // Flow exit disabled: on the dev window it fired on ordinary pullbacks and
  // chopped winners (removing it took the run from -0.44 to -0.30 SOL). The
  // trailing stop and the hard stop are the exits now.
  exitFlowSol: 1_000_000_000,
  maxHold: 600,
  maxEntriesPerBatch: 2,
  targetCoins: 30,
  targetFills: 200,
  paceSecs: 21_600,
  probeSol: 0.01,
  probeMinRqSol: 3,
};

const LAMPORTS = 1e9;
/** Curve fee: 95 bps protocol + 30 bps creator. */
const BPS_PER_UNIT = 10_000;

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
  /** A main entry was already decided on this coin (one entry per coin). */
  entered: boolean;
}

interface Held {
  opened: number;
  /** Price (virtual SOL per token) when the buy first landed. */
  entryPrice: number;
  /** Highest price seen since entry. */
  peakPrice: number;
  /** Tokens held when the buy first landed. */
  initialTokens: bigint;
  /** Tokens already sold through the ladder. */
  soldTokens: bigint;
  /** Next ladder rung to bank (index into ladderAt). */
  rung: number;
  /** Some buy of this position filled. */
  filled: boolean;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 50;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entered: false };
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

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.trades.length === 0) return false;
    const last = t.trades[t.trades.length - 1]!;
    if (!last.buy) return false;
    const from = now - p.window;
    let startPrice = -1;
    let high = 0;
    let net = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.price > high) high = tr.price;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
    }
    if (startPrice <= 0 || high <= 0) return false;
    if (last.price / startPrice - 1 < p.minRise) return false;
    if (last.price < high * p.nearHigh) return false;
    if (buyers.size < p.minBuyers) return false;
    if (net < p.minNetSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded: Pubkey[] = [];
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        // A sell that resolved (filled, rejected or failed) frees the position
        // to be sold again: without this, a failed/rejected sell would leave
        // `exiting` set forever and the position could never be closed.
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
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
          if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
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
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // 1. Exits on held positions, in sorted mint order (deterministic).
      // All thresholds are on PRICE (entry price, peak price), not on the
      // position's value: a partial sale shrinks the value but not the price,
      // so price ratios stay meaningful across ladder rungs. The ladder banks
      // profit in tranches as the price climbs, so a one-slot dump can only
      // take the part of the position not yet banked.
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        h.filled = true;
        if (h.exiting || pendingByMint.has(mint)) continue;
        const mark = marks.get(mint);
        const price =
          mark !== undefined
            ? Number(mark.virtual_quote_reserves) / Number(mark.virtual_token_reserves)
            : Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price <= 0) continue;
        if (h.entryPrice <= 0) {
          h.entryPrice = price;
          h.peakPrice = price;
          h.initialTokens = pos.token_amount;
        }
        if (price > h.peakPrice) h.peakPrice = price;
        const t = tapeOf(mint);
        const age = now - h.opened;
        // Ladder: bank the next rung(s) when the price reaches them. One
        // sell per batch covers every rung crossed, for one tx fee.
        let rung = h.rung;
        while (rung < p.ladderAt.length && price >= h.entryPrice * (1 + p.ladderAt[rung]!)) rung++;
        if (rung > h.rung) {
          const target = BigInt(Math.floor(Number(h.initialTokens) * p.ladderCum[rung - 1]!));
          const amount = target > h.soldTokens ? target - h.soldTokens : 0n;
          if (amount > 0n && amount < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
            h.soldTokens += amount;
            h.rung = rung;
            continue;
          }
          h.rung = rung;
        }
        // Final exits on what is left: hard stop, trailing stop from the
        // peak price, buy flow turning against the coin, or max hold.
        let sellAll = false;
        if (price <= h.entryPrice * (1 - p.stopLoss)) sellAll = true;
        else if (h.peakPrice >= h.entryPrice * (1 + p.trailArm) && price <= h.peakPrice * (1 - p.trail)) sellAll = true;
        else if (flow(t, now, p.flowWindow) < -p.exitFlowSol) sellAll = true;
        else if (age >= p.maxHold) sellAll = true;
        if (!sellAll) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of [...probes.entries()]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. New entries on coins that traded this batch.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let entries = 0;
      for (const mint of traded) {
        if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
        if (slotsLeft <= 0) break;
        if (state.positions.has(mint) || pendingByMint.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entered || held.has(mint)) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = (Number(state.maxBuyLamports(mint)) * 97) / 100 / LAMPORTS;
        let amount = Math.min(p.stakeSol, capSol);
        if (amount > free - Number(tx) / LAMPORTS) amount = free - Number(tx) / LAMPORTS;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        t.entered = true;
        held.set(mint, { opened: now, entryPrice: 0, peakPrice: 0, initialTokens: 0n, soldTokens: 0n, rung: 0, filled: false, exiting: false });
        free -= amount + Number(tx) / LAMPORTS;
        slotsLeft--;
        entries++;
      }

      // 4. Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            const t = tapes.get(mint)!;
            if (t.trades.length === 0 || !t.trades[t.trades.length - 1]!.buy) continue;
            if (free < p.probeSol + (2 * Number(tx)) / LAMPORTS) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + Number(tx) / LAMPORTS;
            break;
          }
        }
      }
      return orders;
    },
  };
}
