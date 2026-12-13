// Pump.fun Paper Sprint (6h) — guardrail-first flow-momentum bot.
//
// Original strategy written from the competition brief alone. The idea is
// deliberately boring: most pump.fun launches bleed fees, so the bot only
// buys coins that already show broad, net-positive inflow from several
// distinct buyers, sizes small against a hard exposure cap, and exits
// mechanically (stop-loss, take-profit, trailing stop, flow reversal,
// time stop). Capital preservation is the primary guardrail: total open
// exposure is capped near a tenth of the 10 SOL stake, new entries halt
// after a fixed equity loss, and one entry per mint plus an entry pacing
// gap prevent overtrading. A quota pacer loosens the entry filters late
// in the window only if the 20 distinct-mint round-trip bar is at risk,
// using minimum-size probe buys so the guardrail is met cheaply.

import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// ---- guardrail constants (lamports unless noted) ----
const MAX_EXPOSURE = 1_100_000_000; // 1.1 SOL total open cost, ~11% of capital
const HALT_LOSS = 450_000_000; // stop new buys if equity is 0.45 SOL under start
const PEAK_GIVEBACK_HALT = 650_000_000; // ...or 0.65 SOL under the equity peak
const MIN_STAKE = 20_000_000; // 0.02 SOL, safely over the 0.01 round-trip bar
const MAX_STAKE = 160_000_000; // 0.16 SOL per position
const PROBE_STAKE = 15_000_000; // 0.015 SOL quota probes
const MAX_ENTRIES = 28; // hard anti-overtrading cap for the whole window
const ENTRY_GAP_SLOTS = 60; // minimum slots between two buys
const WINDOW_SLOTS = 54_000; // 6h at ~0.4s per slot, for quota pacing only
const TARGET_DISTINCT = 24; // buffer above the 20-mint guardrail

// ---- exit constants (fractions of cost) ----
const STOP_LOSS = -0.14;
const TAKE_PROFIT = 0.8;
const TRAIL_ARM = 0.35; // trailing stop arms once peak pnl reaches +35%
const TRAIL_GIVEBACK = 0.2; // ...and fires after giving back 20 points
const TIME_STOP_SLOTS = 800; // ~5.5 min without progress: leave
const HARD_TIME_STOP_SLOTS = 2_400; // ~16 min: leave regardless
const STALE_SLOTS = 500; // no trades on the mint: leave

interface FlowTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  creatorSell: boolean;
}

interface MintTrack {
  firstSlot: number;
  lastSlot: number;
  creator: string | null;
  prices: { slot: number; price: number }[];
  flow: FlowTrade[];
}

interface PositionMeta {
  entrySlot: number;
  peakPnl: number;
  buyLamports: number;
}

const tracks = new Map<string, MintTrack>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // one entry per mint, ever
const completedMints = new Set<string>(); // round trips that count
const pendingBuyStake = new Map<string, number>();
let firstSlot: number | null = null;
let lastBuySlot = -1_000_000;
let entryCount = 0;
let startCapital = 0;
let peakEquity = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { firstSlot: slot, lastSlot: slot, creator: null, prices: [], flow: [] };
    tracks.set(mint, t);
  }
  return t;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const t = trackFor(e.mint, e.slot);
    t.lastSlot = e.slot;
    if (e.event === 'CreateEvent') {
      t.creator = e.creator;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    if (!t.creator) t.creator = e.creator;
    const vt = Number(e.virtual_token_reserves);
    const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
    if (price > 0) {
      const last = t.prices[t.prices.length - 1];
      if (!last || last.slot !== e.slot) t.prices.push({ slot: e.slot, price });
      else last.price = price;
    }
    t.flow.push({
      slot: e.slot,
      sol: Number(e.quote_amount) / SOL,
      isBuy: e.is_buy,
      user: e.user,
      creatorSell: !e.is_buy && e.user === e.creator,
    });
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  // Prune history that can no longer influence a decision.
  for (const mint of touched) {
    const t = tracks.get(mint)!;
    const priceCut = batch.slot - 1_500;
    while (t.prices.length > 2 && t.prices[0].slot < priceCut) t.prices.shift();
    const flowCut = batch.slot - 400;
    while (t.flow.length > 0 && t.flow[0].slot < flowCut) t.flow.shift();
  }
  return touched;
}

function recordFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      const stake = pendingBuyStake.get(f.mint) ?? 0;
      pendingBuyStake.delete(f.mint);
      if (f.status === 'filled') {
        meta.set(f.mint, {
          entrySlot: f.slot,
          peakPnl: 0,
          buyLamports: Math.max(stake, Number(f.quote_lamports)),
        });
      } else {
        tradedMints.delete(f.mint); // never filled: the mint may be retried later
        entryCount = Math.max(0, entryCount - 1);
      }
    } else if (f.status === 'filled') {
      const m = meta.get(f.mint);
      const stillHeld = state.positions.has(f.mint);
      if (!stillHeld) {
        if (m && m.buyLamports >= 10_000_000) completedMints.add(f.mint);
        meta.delete(f.mint);
      }
    }
  }
}

function equityLamports(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const p = priceOf(state, mint);
    // Gross curve value less an estimated 1.25% sell fee.
    eq += Number(holding.token_amount) * p * 0.9875;
  }
  return eq;
}

function openExposure(state: BotState): number {
  let total = 0;
  for (const holding of state.positions.values()) total += Number(holding.cost_lamports);
  for (const stake of pendingBuyStake.values()) total += stake;
  return total;
}

function priceAgo(t: MintTrack, slot: number): number {
  let best = 0;
  for (const p of t.prices) {
    if (p.slot <= slot) best = p.price;
    else break;
  }
  return best;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyCount: number;
  distinctBuyers: number;
  maxBuy: number;
  creatorSold: boolean;
}

function flowStats(t: MintTrack, slot: number, windowSlots: number): FlowStats {
  const cut = slot - windowSlots;
  const buyers = new Set<string>();
  const s: FlowStats = {
    buySol: 0,
    sellSol: 0,
    buyCount: 0,
    distinctBuyers: 0,
    maxBuy: 0,
    creatorSold: false,
  };
  for (const tr of t.flow) {
    if (tr.slot < cut) continue;
    if (tr.isBuy) {
      s.buySol += tr.sol;
      s.buyCount += 1;
      buyers.add(tr.user);
      if (tr.sol > s.maxBuy) s.maxBuy = tr.sol;
    } else {
      s.sellSol += tr.sol;
      if (tr.creatorSell) s.creatorSold = true;
    }
  }
  s.distinctBuyers = buyers.size;
  return s;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // harness closes completed curves
    const m = meta.get(mint);
    if (!m) {
      meta.set(mint, { entrySlot: batch.slot, peakPnl: 0, buyLamports: Number(holding.cost_lamports) });
      continue;
    }
    const value = Number(holding.token_amount) * priceOf(state, mint) * 0.9875;
    const cost = Number(holding.cost_lamports);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    if (pnl > m.peakPnl) m.peakPnl = pnl;
    const age = batch.slot - m.entrySlot;
    const t = tracks.get(mint);
    let leave = false;
    if (pnl <= STOP_LOSS) leave = true;
    else if (pnl >= TAKE_PROFIT) leave = true;
    else if (m.peakPnl >= TRAIL_ARM && pnl <= m.peakPnl - TRAIL_GIVEBACK) leave = true;
    else if (age >= HARD_TIME_STOP_SLOTS) leave = true;
    else if (age >= TIME_STOP_SLOTS && pnl < 0.12) leave = true;
    else if (t && batch.slot - t.lastSlot >= STALE_SLOTS) leave = true;
    else if (t && pnl < 0.05) {
      const recent = flowStats(t, batch.slot, 45);
      if (recent.sellSol > 0.5 && recent.sellSol > recent.buySol * 1.6) leave = true;
    }
    if (leave) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 2000,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  stake: number;
}

function evaluate(
  state: BotState,
  batch: Batch,
  mint: string,
  loosen: number, // 0 = strict, 1 = late quota pressure, 2 = desperate probes
): Candidate | null {
  if (tradedMints.has(mint) || state.positions.has(mint)) return null;
  const curve = state.curves.get(mint);
  const t = tracks.get(mint);
  if (!curve || !t || curve.complete) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 3 || realSol > 70) return null;
  const age =
    curve.created_slot !== null ? batch.slot - curve.created_slot : batch.slot - t.firstSlot;
  if (age < 100 || age > 6_000) return null;

  const flow = flowStats(t, batch.slot, 90);
  const minBuySol = loosen === 0 ? 1.5 : loosen === 1 ? 0.6 : 0.25;
  const minNet = loosen === 0 ? 0.9 : loosen === 1 ? 0.3 : 0.05;
  const minBuyers = loosen === 0 ? 6 : 3;
  const minBuys = loosen === 0 ? 8 : 3;
  if (flow.buySol < minBuySol) return null;
  if (flow.buySol - flow.sellSol < minNet) return null;
  if (flow.buyCount < minBuys || flow.distinctBuyers < minBuyers) return null;
  if (flow.sellSol > flow.buySol * 0.45) return null;
  if (flow.maxBuy > flow.buySol * 0.55) return null; // one wallet is not a crowd
  if (flow.creatorSold) return null;

  const now = priceOf(state, mint);
  if (now <= 0) return null;
  const ago60 = priceAgo(t, batch.slot - 60);
  const ago240 = priceAgo(t, batch.slot - 240);
  if (loosen === 0) {
    if (ago60 <= 0) return null;
    const rise60 = now / ago60 - 1;
    if (rise60 < 0.05 || rise60 > 0.4) return null; // momentum, not a vertical chase
    if (ago240 > 0 && now / ago240 - 1 > 1.8) return null; // already mooned
  } else if (ago60 > 0 && now / ago60 - 1 > 0.9) {
    return null;
  }
  // Not already dumping from the recent peak.
  let peak = 0;
  for (const p of t.prices) if (p.slot >= batch.slot - 90 && p.price > peak) peak = p.price;
  if (peak > 0 && now < peak * 0.88) return null;

  const net = flow.buySol - flow.sellSol;
  const score = net * (0.6 + 0.1 * Math.min(flow.distinctBuyers, 10));
  let stake: number;
  if (loosen === 2) stake = PROBE_STAKE;
  else stake = Math.min(MAX_STAKE, Math.max(MIN_STAKE, 50_000_000 + score * 30_000_000));
  // Stay under the harness size cap (1% of real reserve) with margin.
  const capStake = Math.floor(Number(curve.real_quote_reserves) * 0.0085);
  stake = Math.min(stake, capStake);
  if (stake < 12_000_000) return null; // must clear the 0.01 SOL round-trip bar
  return { mint, score, stake: Math.floor(stake) };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) {
    firstSlot = batch.slot;
    startCapital = Number(state.hello.capital.lamports);
    peakEquity = startCapital;
  }
  recordFills(state, batch);
  const touched = ingest(state, batch);
  const orders = exitOrders(state, batch);

  const equity = equityLamports(state);
  if (equity > peakEquity) peakEquity = equity;
  const halted =
    equity < startCapital - HALT_LOSS || equity < peakEquity - PEAK_GIVEBACK_HALT;

  const elapsedFrac = Math.min(1, (batch.slot - firstSlot) / WINDOW_SLOTS);
  const distinctSoFar = completedMints.size + state.positions.size + pendingBuyStake.size;
  const quotaAtRisk = distinctSoFar < TARGET_DISTINCT;
  const loosen = !quotaAtRisk ? 0 : elapsedFrac > 0.8 ? 2 : elapsedFrac > 0.45 ? 1 : 0;

  const mayBuy =
    entryCount < MAX_ENTRIES &&
    batch.slot - lastBuySlot >= ENTRY_GAP_SLOTS &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    (!halted || loosen === 2); // desperate quota probes stay tiny and allowed
  if (!mayBuy) return orders;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = evaluate(state, batch, mint, loosen);
    if (c) candidates.push(c);
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let exposure = openExposure(state);
  let bought = 0;
  for (const c of candidates) {
    if (bought >= 2) break;
    if (state.committedPositionCount() + bought >= state.hello.caps.max_open_positions) break;
    if (exposure + c.stake > MAX_EXPOSURE) continue;
    if (c.stake + 200_000 > Number(state.freeCashLamports())) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(c.stake),
      max_slippage_bps: 700,
    });
    tradedMints.add(c.mint);
    pendingBuyStake.set(c.mint, c.stake);
    exposure += c.stake;
    entryCount += 1;
    bought += 1;
    lastBuySlot = batch.slot;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
