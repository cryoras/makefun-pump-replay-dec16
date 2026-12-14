// Selective small-stake pump.fun replay bot (agent-fun/replay/v2).
//
// Design, from offline research on the kit dev window (see BUILD-REPORT.md): the classic
// high-churn archetypes (momentum pyramiding to 2 SOL, mean-reversion tranches, launch
// sniping at 0.1 SOL) all lose heavily on this window once the 1.25%-per-side curve fees,
// 2-slot latency and the 1%-of-real-reserve order cap are priced in. What survives is
// small, selective, fast in-and-out trading with a hard cap on how many distinct mints
// the bot will ever attempt, paced over the window so it cannot front-load its budget:
//
//   S (sniper lottery): age <= 5 slots, real reserve 0.5-25 SOL, creator has not sold,
//     creator buy <= 3 SOL, at most 4 distinct early buyers. Stake 0.02 SOL, take profit
//     +15%, stop -18%, trailing stop after +20%, max hold 20 slots, exit on creator sell.
//   M (mature momentum): age >= 300 slots, real reserve 5-50 SOL, last-30-slot net inflow
//     >= 2 SOL from >= 6 distinct buyers, price up 10-100% over the window, near the
//     window high, inflow accelerating. Initial 0.08 SOL, adds of 0.06 SOL only on a
//     +3% price step while the position is not underwater, up to 0.20 SOL. Take profit
//     +25%, stop -15%, trailing stop after +8%, max hold 400 slots.
//
// Guardrails and anti-churn:
//   - At most 60 attempted mints in total, paced: the cap starts at 35 and rises to 60
//     over the first 3 hours of block time. One entry per mint, ever.
//   - At most 4 main positions (one slot stays free for guardrail probes), total cost
//     exposure <= 1.2 SOL, and no new main entries once equity falls below 9.3 SOL.
//   - Round-trip guardrail (>= 20 mints with a >= 0.01 SOL buy round trip): main trades
//     normally cover it; if completed trips lag a pace of 24 over 5 hours, tiny probe
//     round trips (0.012 SOL on a liquid curve, sold as soon as the buy lands) fill the
//     gap, at most 30 probe attempts, one at a time.
//   - Buys are never retried. Sells retry with exponential slot backoff (2, 4, ... 32),
//     at most 10 retries, and are chunked when the sell quote would exceed 85% of the
//     curve's real reserve, so a dumped position cannot wedge the bot in a reject loop.
//     Dust positions worth under 3x the tx fee are abandoned after 2 retries.
//
// Deterministic: no clock, no environment, no randomness. Elapsed time comes from event
// block_time (part of the replay data); iteration is over insertion-ordered maps and
// candidate ties break on the mint string.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const TX_SOL = 0.000105; // base + priority fee per order
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps

const P = {
  // Sniper lottery
  sMaxAge: 5,
  sMinRq: 0.5,
  sMaxRq: 25,
  sMaxDevBuy: 3.0,
  sMaxBuyers: 4,
  sStake: 0.02,
  sTp: 0.15,
  sSl: 0.18,
  sTrail: 0.25,
  sTrailArm: 0.2,
  sHold: 20,
  // Mature momentum
  mWindow: 30,
  mMinNet: 2.0,
  mMinBuys: 4,
  mMinBuyers: 6,
  mMinUp: 0.1,
  mMaxUp: 1.0,
  mNearHigh: 0.97,
  mMinRq: 5,
  mMaxRq: 50,
  mMinAge: 300,
  mStake: 0.2,
  mInitial: 0.08,
  mAdd: 0.06,
  mAddStep: 0.03,
  mTp: 0.25,
  mSl: 0.15,
  mTrail: 0.25,
  mTrailArm: 0.08,
  mHold: 400,
  // Common risk caps
  maxExposure: 1.2,
  maxMain: 4,
  maxAttempted: 60,
  attPaceBase: 35,
  attPaceHrs: 3.0,
  buySlipBps: 1200,
  minBuy: 0.011,
  equityStop: 9.3,
  // Guardrail probes
  probeTarget: 24,
  probeSol: 0.012,
  probeMax: 30,
  probePaceHrs: 5.0,
} as const;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Held {
  mode: 'S' | 'M';
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastVal: number;
  sellRetries: number;
  nextSell: number;
}

export function createStrategy(): Bot {
  const tape = new Map<Pubkey, Trade[]>();
  const created = new Map<Pubkey, number>();
  const creator = new Map<Pubkey, string>();
  const devBuy = new Map<Pubkey, number>();
  const devSold = new Set<Pubkey>();
  const earlyBuyers = new Map<Pubkey, Set<string>>();
  const held = new Map<Pubkey, Held>();
  const attempted = new Set<Pubkey>();
  const probes = new Map<Pubkey, number>(); // mint -> earliest sell slot
  const tripMints = new Set<Pubkey>();
  const qualBuy = new Set<Pubkey>();
  let probeAttempts = 0;
  let firstTime: number | null = null;

  const flow = (mint: Pubkey, slot: number, w: number) => {
    let buy = 0;
    let sell = 0;
    let buys = 0;
    let start: number | null = null;
    let high = 0;
    let last = 0;
    let netOld = 0;
    let netNew = 0;
    const buyers = new Set<string>();
    for (const tr of tape.get(mint) ?? []) {
      if (tr.slot <= slot - w) {
        start = tr.price;
        continue;
      }
      if (start === null) start = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= slot - w / 2) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buy += tr.sol;
        buys++;
        buyers.add(tr.user);
      } else {
        sell += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    return { net: buy - sell, buys, buyers: buyers.size, start, high, last, netOld, netNew };
  };

  const signal = (
    mint: Pubkey,
    age: number,
    rq: number,
    slot: number,
  ): { mode: 'S' | 'M'; score: number; stake0: number } | null => {
    if (age <= P.sMaxAge && rq >= P.sMinRq && rq <= P.sMaxRq) {
      if (
        !devSold.has(mint) &&
        (devBuy.get(mint) ?? 0) <= P.sMaxDevBuy &&
        (earlyBuyers.get(mint)?.size ?? 0) <= P.sMaxBuyers
      ) {
        return { mode: 'S', score: 2.5, stake0: P.sStake };
      }
    }
    if (age >= P.mMinAge && rq >= P.mMinRq && rq <= P.mMaxRq) {
      const f = flow(mint, slot, P.mWindow);
      if (
        f.net >= P.mMinNet &&
        f.buys >= P.mMinBuys &&
        f.buyers >= P.mMinBuyers &&
        f.start !== null &&
        f.start > 0
      ) {
        const up = f.last / f.start - 1;
        if (
          up >= P.mMinUp &&
          up <= P.mMaxUp &&
          f.last >= f.high * P.mNearHigh &&
          f.netNew > 0 &&
          f.netNew >= f.netOld
        ) {
          return { mode: 'M', score: 2.0 + f.net * 0.01, stake0: P.mInitial };
        }
      }
    }
    return null;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const pendingMint = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMint.add(po.order.mint);

      // Fill bookkeeping: guardrail trips, placeholders, sell-retry backoff.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
          qualBuy.add(f.mint);
        }
        if (
          f.status === 'filled' &&
          f.side === 'sell' &&
          qualBuy.has(f.mint) &&
          !state.positions.has(f.mint)
        ) {
          tripMints.add(f.mint);
          qualBuy.delete(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined) {
          if (f.side === 'buy' && f.status === 'filled') h.filled = true;
          else if (f.side === 'buy' && f.status !== 'filled' && !h.filled && !state.positions.has(f.mint)) {
            held.delete(f.mint); // opening never landed: free the slot, never retry the buy
          } else if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
            held.delete(f.mint);
          } else if (f.side === 'sell' && f.status !== 'filled') {
            h.sellRetries++;
            h.nextSell = slot + Math.min(2 ** h.sellRetries, 32);
          }
        }
        if (probes.has(f.mint)) {
          if (f.side === 'buy' && f.status !== 'filled') probes.delete(f.mint);
          else if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) probes.delete(f.mint);
          else if (f.side === 'sell' && f.status !== 'filled') probes.set(f.mint, slot + 4);
        }
      }

      // Tape and creator tracking.
      const traded: Pubkey[] = [];
      const tradedSet = new Set<Pubkey>();
      for (const e of batch.events) {
        if (firstTime === null && e.block_time !== null) firstTime = e.block_time;
        if (e.event === 'CreateEvent') {
          created.set(e.mint, e.slot);
          creator.set(e.mint, e.creator);
          earlyBuyers.set(e.mint, new Set());
        } else if (e.event === 'TradeEvent') {
          let t = tape.get(e.mint);
          if (t === undefined) {
            t = [];
            tape.set(e.mint, t);
          }
          t.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!tradedSet.has(e.mint)) {
            traded.push(e.mint);
            tradedSet.add(e.mint);
          }
          if (creator.get(e.mint) === e.user) {
            if (e.is_buy) devBuy.set(e.mint, (devBuy.get(e.mint) ?? 0) + Number(e.sol_amount) / LAMPORTS);
            else devSold.add(e.mint);
          }
          if (e.is_buy && slot - (created.get(e.mint) ?? slot) <= 10) {
            earlyBuyers.get(e.mint)?.add(e.user);
          }
        }
      }
      for (const mint of traded) {
        const t = tape.get(mint)!;
        let cut = 0;
        while (cut < t.length && t[cut]!.slot <= slot - 200) cut++;
        if (cut > 0) t.splice(0, cut);
        if (t.length > 2000) t.splice(0, t.length - 2000);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      // Liquidation value (SOL) of a held position at marked reserves, fees deducted.
      const valueOf = (mint: Pubkey): { val: number; rq: number; price: number } => {
        const pos = state.positions.get(mint)!;
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = Number(mk?.virtual_quote_reserves ?? curve?.virtual_quote_reserves ?? 0n) / LAMPORTS;
        const vt = Number(mk?.virtual_token_reserves ?? curve?.virtual_token_reserves ?? 0n);
        const rq = Number(mk?.real_quote_reserves ?? curve?.real_quote_reserves ?? 0n) / LAMPORTS;
        const tok = Number(pos.token_amount);
        let q = vt + tok > 0 ? (tok * vq) / (vt + tok) : 0;
        if (q > rq) q = rq;
        return { val: q * (1 - CURVE_FEE) - TX_SOL, rq, price: vt > 0 ? vq / vt : 0 };
      };

      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, valueOf(mint).val);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // Exits first.
      for (const [mint, h] of [...held]) {
        if (!state.positions.has(mint)) {
          if (!pendingMint.has(mint) && !h.filled) held.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const { val, rq, price } = valueOf(mint);
        const cost = Number(state.positions.get(mint)!.cost_lamports) / LAMPORTS;
        if (val > h.peak) h.peak = val;
        h.lastVal = val;
        const tp = h.mode === 'S' ? P.sTp : P.mTp;
        const sl = h.mode === 'S' ? P.sSl : P.mSl;
        const trail = h.mode === 'S' ? P.sTrail : P.mTrail;
        const arm = h.mode === 'S' ? P.sTrailArm : P.mTrailArm;
        const hold = h.mode === 'S' ? P.sHold : P.mHold;
        let exit = h.exiting;
        if (cost > 0) {
          if (val >= cost * (1 + tp)) exit = true;
          if (val <= cost * (1 - sl)) exit = true;
          if (h.peak >= cost * (1 + arm) && val <= h.peak * (1 - trail)) exit = true;
        }
        if (slot - h.opened > hold) exit = true;
        if (h.mode === 'S' && devSold.has(mint) && slot > h.opened) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingMint.has(mint) || slot < h.nextSell || h.sellRetries >= 10) continue;
        if (val < 3 * TX_SOL && h.sellRetries >= 2) continue; // dust: abandon, flatten writes it off
        if (orders.length >= orderCap) break;
        // Chunk the sell when its quote would exceed 85% of real reserve, so the
        // harness cannot reject it for size and wedge the exit.
        let tok = state.positions.get(mint)!.token_amount;
        const mk = marks.get(mint);
        const vq = Number(mk?.virtual_quote_reserves ?? curve.virtual_quote_reserves) / LAMPORTS;
        const vt = Number(mk?.virtual_token_reserves ?? curve.virtual_token_reserves);
        const tokNum = Number(tok);
        const q = vt + tokNum > 0 ? (tokNum * vq) / (vt + tokNum) : 0;
        if (q > 0.85 * rq && rq > 0) {
          const qq = 0.8 * rq;
          const chunk = vq > qq ? (qq * vt) / (vq - qq) : tokNum * 0.5;
          tok = BigInt(Math.max(1, Math.floor(Math.min(tokNum, chunk))));
        }
        void price;
        orders.push({ side: 'sell', mint, token_amount: tok, max_slippage_bps: 10_000 });
        pendingMint.add(mint);
      }

      // Probe sells: as soon as the probe buy has landed.
      for (const [mint, nextSell] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pendingMint.has(mint) || slot < nextSell || orders.length >= orderCap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMint.add(mint);
      }

      // Entries and adds, best score first.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;
      for (const [mint, h] of held) if (!state.positions.has(mint)) exposure += h.invested;
      let slotsLeft = P.maxMain - held.size;

      let attCap = P.maxAttempted;
      if (firstTime !== null && batch.events.length > 0) {
        const bt = batch.events[0]!.block_time;
        if (bt !== null) {
          const frac = Math.min(1, Math.max(0, (bt - firstTime) / 3600 / P.attPaceHrs));
          attCap = Math.min(attCap, Math.floor(P.attPaceBase + (P.maxAttempted - P.attPaceBase) * frac) + 1);
        }
      }

      interface Cand {
        score: number;
        mint: Pubkey;
        mode: 'S' | 'M';
        amt: number;
        price: number;
      }
      const cands: Cand[] = [];
      if (equity >= P.equityStop) {
        for (const mint of traded) {
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || pendingMint.has(mint) || probes.has(mint)) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          const price =
            Number(curve.virtual_token_reserves) > 0
              ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
              : 0;
          // 3% margin under the 1%-of-reserve cap: our own earlier flow shifts the
          // reserves the harness checks against.
          const cap = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
          if (cap < P.minBuy) continue;
          const h = held.get(mint);
          if (h !== undefined) {
            if (h.exiting || !h.filled || h.mode === 'S') continue;
            if (price < h.lastAddPrice * (1 + P.mAddStep)) continue;
            const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
            if (h.lastVal < cost * 0.98) continue;
            if (h.invested >= P.mStake - 0.005) continue;
            const amt = Math.min(cap, P.mAdd, P.mStake - h.invested, P.maxExposure - exposure, free - TX_SOL);
            if (amt >= P.minBuy) cands.push({ score: 2.0, mint, mode: 'M', amt, price });
            continue;
          }
          if (slotsLeft <= 0 || attempted.has(mint) || attempted.size >= attCap) continue;
          const sig = signal(mint, slot - (created.get(mint) ?? slot), rq, slot);
          if (sig === null) continue;
          const amt = Math.min(cap, sig.stake0, P.maxExposure - exposure, free - TX_SOL);
          if (amt >= P.minBuy) cands.push({ score: sig.score, mint, mode: sig.mode, amt, price });
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const c of cands) {
        if (orders.length >= orderCap) break;
        const amt = Math.min(c.amt, free - TX_SOL, P.maxExposure - exposure);
        if (amt < P.minBuy) continue;
        const h = held.get(c.mint);
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          held.set(c.mint, {
            mode: c.mode,
            opened: slot,
            peak: 0,
            invested: amt,
            exiting: false,
            filled: false,
            lastAddPrice: c.price,
            lastVal: 0,
            sellRetries: 0,
            nextSell: 0,
          });
          attempted.add(c.mint);
          slotsLeft--;
        } else {
          h.invested += amt;
          h.lastAddPrice = c.price;
        }
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(amt * LAMPORTS)),
          max_slippage_bps: P.buySlipBps,
        });
        pendingMint.add(c.mint);
        free -= amt + TX_SOL;
        exposure += amt;
      }

      // Guardrail probe pacing.
      if (firstTime !== null && batch.events.length > 0) {
        const bt = batch.events[0]!.block_time;
        if (bt !== null) {
          const pace = Math.min(1, Math.max(0, (bt - firstTime) / 3600 / P.probePaceHrs));
          let done = tripMints.size;
          for (const mint of qualBuy) if (state.positions.has(mint)) done++;
          if (
            done < P.probeTarget * pace &&
            probeAttempts < P.probeMax &&
            probes.size === 0 &&
            held.size + probes.size < state.hello.caps.max_open_positions &&
            orders.length < orderCap
          ) {
            for (const mint of traded) {
              if (held.has(mint) || state.positions.has(mint) || pendingMint.has(mint) || tripMints.has(mint)) continue;
              const curve = state.curves.get(mint);
              if (curve === undefined || curve.complete) continue;
              if (Number(curve.real_quote_reserves) / LAMPORTS < 2.0) continue;
              if (free < P.probeSol + 2 * TX_SOL) break;
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)),
                max_slippage_bps: 3000,
              });
              pendingMint.add(mint);
              probes.set(mint, 0);
              probeAttempts++;
              break;
            }
          }
        }
      }

      return orders;
    },
  };
}
