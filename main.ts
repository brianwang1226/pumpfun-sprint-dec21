// Pump.fun 6H paper sprint bot (Dec 21), revised build.
//
// Fresh bonding curves usually fade fast. The ones that pay tend to
// ignite first: many distinct wallets buying inside a short burst,
// sellers still a minority, price already lifting but not extended
// far past where the curve began. This bot waits for that ignition,
// buys a modest slice capped by the 1%-of-real-reserve order rule,
// adds a little only into strength, and exits mechanically on
// take-profit, trailing give-back, hard stop, or time stop. One shot
// per coin and at most five live positions keep any single rug small
// against the 10 SOL paper bankroll, while breadth across many coins
// clears the 20-coin round-trip guardrail. Late in the window, if
// closed trips are short of the guardrail, the entry gate loosens.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// Entry gate: what an ignition burst has to look like.
const TARGET_STAKE_SOL = 0.35;
const MIN_STAKE_SOL = 0.03;
const MAX_LIVE = 5;
const BURST_SLOTS = 90;
const MIN_DISTINCT_BUYERS = 8;
const MIN_BUY_INFLOW_SOL = 2.2;
const MAX_SELL_SHARE = 0.3;
const MIN_WINDOW_RISE = 0.08;
const MAX_EXTENSION = 1.9;
const MIN_REAL_SOL = 3;
const MAX_REAL_SOL = 65;

// Exit rules, applied mechanically every batch.
const TAKE_PROFIT = 0.18;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.05;
const STOP_LOSS = -0.08;
const TIME_STOP_SLOTS = 360;
const HARD_TIME_MULTIPLE = 12;

// Pyramid add: top a working position up toward a cost cap.
const ADD_TOTAL_CAP_SOL = 0.3;
const ADD_GAP_SLOTS = 120;
const ADD_MIN_RATIO = 0.04;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 2000;
const EXPECTED_WINDOW_SLOTS = 100_000;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Curve {
  mint: string;
  creator: string;
  firstPrice: number;
  price: number;
  realSol: number;
  complete: boolean;
  ticks: Tick[];
  creatorSoldSlot: number;
}

interface Position {
  tokens: bigint;
  costSol: number;
  enteredSlot: number;
  peakRatio: number;
  lastAddSlot: number;
}

const curves = new Map<string, Curve>();
const positions = new Map<string, Position>();
const attempted = new Set<string>();
const pendingBuys = new Map<string, string>();
const pendingSells = new Map<string, string>();
let cashSol = 10;
let firstSeenSlot = -1;
let orderSeq = 0;
let closedTrips = 0;

function spotPrice(virtualSol: string, virtualTokens: string): number {
  const sol = Number(BigInt(virtualSol)) / LAMPORTS;
  const tokens = Number(BigInt(virtualTokens));
  return tokens > 0 ? sol / tokens : 0;
}

function curveFor(mint: string): Curve {
  let curve = curves.get(mint);
  if (!curve) {
    curve = {
      mint,
      creator: '',
      firstPrice: 0,
      price: 0,
      realSol: 0,
      complete: false,
      ticks: [],
      creatorSoldSlot: -1,
    };
    curves.set(mint, curve);
  }
  return curve;
}

function pruneTicks(curve: Curve, slot: number): void {
  const cutoff = slot - BURST_SLOTS;
  let drop = 0;
  while (drop < curve.ticks.length && curve.ticks[drop].slot < cutoff) drop++;
  if (drop > 0) curve.ticks.splice(0, drop);
}

interface BurstStats {
  buyers: number;
  inflow: number;
  sellShare: number;
  rise: number;
}

function burstStats(curve: Curve): BurstStats {
  const buyers = new Set<string>();
  let inflow = 0;
  let outflow = 0;
  for (const tick of curve.ticks) {
    if (tick.isBuy) {
      inflow += tick.sol;
      buyers.add(tick.user);
    } else {
      outflow += tick.sol;
    }
  }
  const total = inflow + outflow;
  const first = curve.ticks.length > 0 ? curve.ticks[0].price : curve.price;
  return {
    buyers: buyers.size,
    inflow,
    sellShare: total > 0 ? outflow / total : 1,
    rise: first > 0 ? curve.price / first - 1 : 0,
  };
}

// Early on, stay picky. Late in the six hours, if closed trips are
// short of the guardrail, loosen the gate a step at a time.
function activeGate(slot: number): { buyers: number; inflow: number; sellShare: number } {
  const elapsed = firstSeenSlot >= 0 ? slot - firstSeenSlot : 0;
  const fraction = elapsed / EXPECTED_WINDOW_SLOTS;
  const progress = closedTrips + positions.size;
  if (fraction > 0.82 && progress < 26) {
    return { buyers: 4, inflow: 1.0, sellShare: 0.45 };
  }
  if (fraction > 0.62 && progress < 22) {
    return { buyers: 6, inflow: 1.5, sellShare: 0.4 };
  }
  return {
    buyers: MIN_DISTINCT_BUYERS,
    inflow: MIN_BUY_INFLOW_SOL,
    sellShare: MAX_SELL_SHARE,
  };
}

function queueBuy(mint: string, stakeSol: number, orders: unknown[]): void {
  const id = `b${++orderSeq}`;
  pendingBuys.set(id, mint);
  orders.push({
    side: 'buy',
    client_id: id,
    mint,
    quote_lamports: String(Math.floor(stakeSol * LAMPORTS)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
}

function maybeEnter(curve: Curve, slot: number, orders: unknown[]): void {
  if (!Number.isFinite(curve.price) || curve.price <= 0 || cashSol <= 0) return;
  if (curve.complete || attempted.has(curve.mint) || positions.has(curve.mint)) return;
  if (positions.size + pendingBuys.size >= MAX_LIVE) return;
  if (curve.realSol < MIN_REAL_SOL || curve.realSol > MAX_REAL_SOL) return;
  if (curve.firstPrice > 0 && curve.price / curve.firstPrice > MAX_EXTENSION) return;
  if (curve.creatorSoldSlot >= 0 && slot - curve.creatorSoldSlot <= BURST_SLOTS) return;
  pruneTicks(curve, slot);
  if (curve.ticks.length < 8) return;
  const stats = burstStats(curve);
  const gate = activeGate(slot);
  if (stats.buyers < gate.buyers || stats.inflow < gate.inflow) return;
  if (stats.sellShare > gate.sellShare || stats.rise < MIN_WINDOW_RISE) return;

  // One reply may buy at most 1% of a mint's real reserve; stay under it.
  const reserveCap = curve.realSol * 0.01 * 0.98;
  const stake = Math.min(TARGET_STAKE_SOL, reserveCap, cashSol * 0.3);
  if (stake < MIN_STAKE_SOL) return;

  attempted.add(curve.mint);
  queueBuy(curve.mint, stake, orders);
}

function maybeManage(mint: string, slot: number, orders: unknown[]): void {
  const position = positions.get(mint);
  const curve = curves.get(mint);
  if (!position || position.tokens <= 0n || position.costSol <= 0) return;
  if (!curve || curve.complete || !Number.isFinite(curve.price) || curve.price <= 0) return;
  for (const pending of pendingSells.values()) if (pending === mint) return;

  const valueSol = Number(position.tokens) * curve.price;
  const ratio = position.costSol > 0 ? valueSol / position.costSol - 1 : 0;
  if (ratio > position.peakRatio) position.peakRatio = ratio;

  // Top up a working position toward the cost cap, at most once per gap.
  if (
    ratio >= ADD_MIN_RATIO &&
    position.costSol < ADD_TOTAL_CAP_SOL &&
    slot - position.lastAddSlot >= ADD_GAP_SLOTS &&
    ![...pendingBuys.values()].includes(mint)
  ) {
    const stake = Math.min(
      curve.realSol * 0.0098,
      ADD_TOTAL_CAP_SOL - position.costSol,
      cashSol * 0.3,
    );
    if (stake >= MIN_STAKE_SOL) {
      queueBuy(mint, stake, orders);
      position.lastAddSlot = slot;
    }
  }

  const heldSlots = slot - position.enteredSlot;
  const trailingExit =
    position.peakRatio >= TRAIL_ARM && ratio <= position.peakRatio - TRAIL_GIVEBACK;
  const shouldSell =
    ratio >= TAKE_PROFIT ||
    ratio <= STOP_LOSS ||
    trailingExit ||
    (heldSlots >= TIME_STOP_SLOTS && ratio < 0.1) ||
    heldSlots >= TIME_STOP_SLOTS * HARD_TIME_MULTIPLE;
  if (!shouldSell) return;

  const id = `s${++orderSeq}`;
  pendingSells.set(id, mint);
  orders.push({
    side: 'sell',
    client_id: id,
    mint,
    token_amount: position.tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
}

function handleBatch(batch: any): unknown[] {
  const slot: number = batch.slot;
  if (firstSeenSlot < 0) firstSeenSlot = slot;
  const orders: unknown[] = [];

  // Our own fills first: buys open or top up a position, sells close it.
  for (const fill of batch.fills ?? []) {
    if (pendingBuys.delete(fill.client_id) && fill.status === 'filled') {
      const existing = positions.get(fill.mint);
      if (existing) {
        existing.tokens += BigInt(fill.token_amount);
        existing.costSol += Number(BigInt(fill.quote_lamports)) / LAMPORTS;
        existing.lastAddSlot = slot;
      } else {
        positions.set(fill.mint, {
          tokens: BigInt(fill.token_amount),
          costSol: Number(BigInt(fill.quote_lamports)) / LAMPORTS,
          enteredSlot: slot,
          peakRatio: 0,
          lastAddSlot: slot,
        });
      }
    }
    if (pendingSells.delete(fill.client_id) && fill.status === 'filled') {
      if (positions.delete(fill.mint)) closedTrips++;
    }
    if (typeof fill.client_id === 'string' && fill.client_id.startsWith('_')) {
      if (positions.delete(fill.mint)) closedTrips++;
    }
  }

  // The account snapshot is the source of truth for cash and holdings.
  if (batch.account) {
    cashSol = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
    const seen = new Set<string>();
    for (const held of batch.account.positions ?? []) {
      seen.add(held.mint);
      const tokens = BigInt(held.token_amount);
      const existing = positions.get(held.mint);
      if (existing) {
        existing.tokens = tokens;
        existing.costSol = Number(BigInt(held.cost_lamports)) / LAMPORTS;
      } else if (tokens > 0n) {
        positions.set(held.mint, {
          tokens,
          costSol: Number(BigInt(held.cost_lamports)) / LAMPORTS,
          enteredSlot: slot,
          peakRatio: 0,
          lastAddSlot: slot,
        });
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint) && ![...pendingSells.values()].includes(mint)) {
        positions.delete(mint);
      }
    }
  }

  for (const mark of batch.marks ?? []) {
    const curve = curveFor(mark.mint);
    curve.price = spotPrice(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    curve.realSol = Number(BigInt(mark.real_quote_reserves)) / LAMPORTS;
    if (curve.firstPrice === 0) curve.firstPrice = curve.price;
  }

  const touched: Curve[] = [];
  for (const event of batch.events ?? []) {
    if (event.event === 'CreateEvent') {
      const curve = curveFor(event.mint);
      curve.creator = event.creator ?? '';
      curve.price = spotPrice(event.virtual_quote_reserves, event.virtual_token_reserves);
      curve.firstPrice = curve.price;
      curve.realSol = 0;
    } else if (event.event === 'TradeEvent') {
      const curve = curveFor(event.mint);
      if (!curve.creator) curve.creator = event.creator ?? '';
      curve.price = spotPrice(event.virtual_quote_reserves, event.virtual_token_reserves);
      curve.realSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
      if (curve.firstPrice === 0) curve.firstPrice = curve.price;
      const sol = Number(BigInt(event.quote_amount ?? event.sol_amount)) / LAMPORTS;
      curve.ticks.push({
        slot: event.slot ?? slot,
        isBuy: !!event.is_buy,
        sol,
        user: event.user ?? '',
        price: curve.price,
      });
      if (curve.ticks.length > 400) curve.ticks.splice(0, curve.ticks.length - 400);
      if (!event.is_buy && curve.creator && event.user === curve.creator) {
        curve.creatorSoldSlot = event.slot ?? slot;
      }
      touched.push(curve);
    } else if (event.event === 'CompleteEvent') {
      curveFor(event.mint).complete = true;
    }
  }

  // Exits before entries, newest touched curves first.
  for (const mint of [...positions.keys()]) maybeManage(mint, slot, orders);
  for (let i = touched.length - 1; i >= 0; i--) {
    if (orders.length >= 12) break;
    maybeEnter(touched[i], slot, orders);
  }
  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  if (message.type === 'batch') {
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: message.seq, orders: handleBatch(message) }) + '\n',
    );
  }
}





