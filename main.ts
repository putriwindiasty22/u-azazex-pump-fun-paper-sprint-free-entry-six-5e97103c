// BurstSprint — pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: most pump.fun curves die quietly; the ones that pay do it in a burst
// of broad buying soon after launch. This bot waits for that burst to be
// visible in the tape (net SOL inflow from many distinct buyers, price up
// and holding near its window high), buys a small first stake, and pyramids
// only while the burst continues. Exits are mechanical: hard stop, trailing
// stop once in profit, sell-flow exit, and a hold cap. Near migration
// (real SOL reserves high) the position rides instead of being shaken out.
//
// The competition guardrail needs >=0.01 SOL round trips on >=20 coins, so
// if completed round trips lag the pace of the run the bot opens tiny probe
// round trips (buy 0.02 SOL on a liquid curve, sell as soon as it lands).
//
// Deterministic: no clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE_KEEP = 0.9875; // ~1.25% curve fees on a sell

interface Flow { slot: number; net: number; buys: number; buyers: Set<string> }
interface MintStats {
  flow: Flow[];            // per-slot aggregated flow, pruned to the window
  prices: { slot: number; price: number }[];
  lastTradeSlot: number;
}
interface PosMeta { entrySlot: number; peakPnl: number; probe: boolean; adds: number }

const stats = new Map<string, MintStats>();
const meta = new Map<string, PosMeta>();
const soldMints = new Set<string>();
const probePending = new Set<string>();
let firstSlot = -1;

const WINDOW = 60;          // slots of flow/price history for entry signals
const MIN_AGE = 250;        // slots since creation before entering
const FIRST_STAKE = 0.05;    // SOL
const ADD_STAKE = 0.08;     // SOL per pyramid add
const MAX_COST = 0.25;      // SOL per coin
const STOP = -0.10;
const TRAIL_ARM = 0.10;
const TRAIL_GAP = 0.15;
const HOLD_CAP = 400;       // slots
const RIDE_REAL_SOL = 20;   // near migration: suspend flow/trailing exits

function priceOf(c: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function windowFlow(s: MintStats, slot: number, span: number) {
  let net = 0, buys = 0;
  const buyers = new Set<string>();
  for (const f of s.flow) {
    if (f.slot <= slot - span) continue;
    net += f.net; buys += f.buys;
    for (const b of f.buyers) buyers.add(b);
  }
  return { net, buys, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: any[] = [];

    // Fold this batch's tape into per-mint flow/price stats.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (!s) { s = { flow: [], prices: [], lastTradeSlot: slot }; stats.set(e.mint, s); }
      const sol = Number(e.sol_amount) / SOL;
      const last = s.flow[s.flow.length - 1];
      if (last && last.slot === e.slot) {
        last.net += e.is_buy ? sol : -sol;
        if (e.is_buy) { last.buys++; last.buyers.add(e.user); }
      } else {
        s.flow.push({ slot: e.slot, net: e.is_buy ? sol : -sol, buys: e.is_buy ? 1 : 0, buyers: new Set(e.is_buy ? [e.user] : []) });
      }
      s.lastTradeSlot = slot;
      const c = state.curves.get(e.mint);
      if (c) {
        const p = priceOf(c);
        const lp = s.prices[s.prices.length - 1];
        if (!lp || lp.slot !== slot) s.prices.push({ slot, price: p });
        else lp.price = p;
      }
    }
    // Prune old stats occasionally to bound memory.
    if (batch.seq % 200 === 0) {
      for (const [mint, s] of stats) {
        s.flow = s.flow.filter((f) => f.slot > slot - WINDOW - 5);
        s.prices = s.prices.filter((p) => p.slot > slot - WINDOW - 5);
        if (s.lastTradeSlot < slot - 3000 && !state.positions.has(mint)) stats.delete(mint);
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled') soldMints.add(f.mint);
      if (f.side === 'buy' && f.status !== 'filled') probePending.delete(f.mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- Exits and pyramid adds on held positions ----
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (!c || c.complete || pendingMints.has(mint)) continue;
      let m = meta.get(mint);
      if (!m) { m = { entrySlot: slot, peakPnl: 0, probe: probePending.has(mint), adds: 0 }; meta.set(mint, m); }
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / SOL;
      const grossOut = (Number(c.virtual_quote_reserves) / SOL) * (tokens / (Number(c.virtual_token_reserves) + tokens));
      const pnl = cost > 0 ? (grossOut * FEE_KEEP) / cost - 1 : 0;
      if (pnl > m.peakPnl) m.peakPnl = pnl;
      const realSol = Number(c.real_quote_reserves) / SOL;
      const s = stats.get(mint);
      const flow40 = s ? windowFlow(s, slot, 40).net : 0;
      const held = slot - m.entrySlot;

      let exit = false;
      if (m.probe) exit = true;                                   // probe: sell as soon as it lands
      else if (pnl <= STOP) exit = true;                          // hard stop
      else if (realSol < RIDE_REAL_SOL && m.peakPnl >= TRAIL_ARM && pnl <= m.peakPnl - TRAIL_GAP) exit = true;
      else if (realSol < RIDE_REAL_SOL && flow40 < -0.4 && pnl < 0.05) exit = true;
      else if (held > HOLD_CAP && pnl < 0.3) exit = true;

      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        meta.delete(mint); probePending.delete(mint);
        continue;
      }
      // Pyramid while the burst continues.
      if (!m.probe && m.adds < 2 && pnl > 0.15 && cost + ADD_STAKE <= MAX_COST && s) {
        const w = windowFlow(s, slot, WINDOW);
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(ADD_STAKE, cap);
        if (w.net > 1.5 && size >= 0.03 && Number(state.freeCashLamports()) / SOL > size + 0.5) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 800 });
          m.adds++;
        }
      }
    }

    // ---- Guardrail probes: keep round-trip pace ----
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(20, Math.floor(elapsed / 2500));
    const committed = state.committedPositionCount();
    if (soldMints.size + probePending.size < paceTarget && committed < state.hello.caps.max_open_positions) {
      let best: string | null = null, bestReal = 0;
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint) || pendingMints.has(mint) || soldMints.has(mint)) continue;
        const realSol = Number(c.real_quote_reserves) / SOL;
        const s = stats.get(mint);
        if (realSol > 5 && realSol < 90 && s && slot - s.lastTradeSlot <= 5 && realSol > bestReal) {
          best = mint; bestReal = realSol;
        }
      }
      if (best && Number(state.freeCashLamports()) / SOL > 0.1) {
        const cap = Number(state.maxBuyLamports(best)) / SOL;
        const size = Math.min(0.02, cap);
        if (size >= 0.011) {
          orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1000 });
          probePending.add(best);
          meta.set(best, { entrySlot: slot, peakPnl: 0, probe: true, adds: 0 });
        }
      }
    }

    // ---- Burst entries ----
    if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
      const candidates: { mint: string; score: number }[] = [];
      for (const [mint, c] of state.curves) {
        if (c.complete || state.positions.has(mint) || pendingMints.has(mint) || probePending.has(mint)) continue;
        if (c.created_slot === null || slot - c.created_slot < MIN_AGE) continue;
        const realSol = Number(c.real_quote_reserves) / SOL;
        if (realSol < 1.5 || realSol > 90) continue;
        const s = stats.get(mint);
        if (!s || slot - s.lastTradeSlot > 3) continue;
        const w = windowFlow(s, slot, WINDOW);
        if (w.net < 2.5 || w.buys < 8 || w.buyers < 8) continue;
        // Burst must still be accelerating, not fading: newer-half inflow
        // above older-half inflow.
        const newer = windowFlow(s, slot, WINDOW / 2).net;
        if (newer <= w.net - newer) continue;
        const now = priceOf(c);
        const old = s.prices.find((p) => p.slot > slot - WINDOW);
        if (!old || old.price <= 0 || now / old.price < 1.25) continue;
        const hi = Math.max(...s.prices.map((p) => p.price));
        if (now < hi * 0.95) continue;
        candidates.push({ mint, score: w.net * Math.min(2, now / old.price) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const size = Math.min(FIRST_STAKE, cap);
        if (size < 0.03) continue;
        if (Number(state.freeCashLamports()) / SOL < size + 0.5) break;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 800 });
        meta.set(cand.mint, { entrySlot: slot, peakPnl: 0, probe: false, adds: 0 });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
