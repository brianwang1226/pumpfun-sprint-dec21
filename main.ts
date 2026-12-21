// Ember-chaser for the Dec 21 pump.fun paper sprint.
// Idea in one breath: a coin that suddenly gathers many fresh buyers,
// real SOL inflow, and a rising curve price inside a short slot window
// has ignition; ride that burst briefly, then leave by fixed rules.
// Paper account only; the wire is newline JSON on stdin/stdout.
// Deterministic: no clock, no environment, no randomness anywhere.

type JsonRow = Record<string, any>;
type WireOrder = {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
};

const LAMPORTS = 1_000_000_000;
const BURST_SPAN = 90;
const NEED_BUYERS = 8;
const NEED_INFLOW_SOL = 2.2;
const MAX_SELL_SHARE = 0.3;
const NEED_RISE = 0.08;
const MAX_EXTENSION = 1.9;
const RESERVE_FLOOR_SOL = 3;
const RESERVE_CEIL_SOL = 65;
const STAKE_SOL = 0.35;
const RESERVE_SHARE_CAP = 0.01;
const PYRAMID_COST_CEIL_SOL = 0.3;
const TAKE_PROFIT = 0.18;
const TRAIL_ARM = 0.08;
const TRAIL_GIVEBACK = 0.05;
const HARD_STOP = -0.08;
const TIME_STOP_SLOTS = 360;
const HARD_HOLD_CEIL_SLOTS = 900;
const SLOT_LIMIT_POSITIONS = 5;
const MAKER_COOL_SLOTS = 600;
const LATE_AFTER_SLOTS = 42000;
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 2500;

interface TapePrint {
  at: number;
  who: string;
  boughtSol: number;
  soldSol: number;
  pxAfter: number;
}

interface CoinLedger {
  mint: string;
  maker: string;
  bornSlot: number;
  openingPx: number;
  lastPx: number;
  realSol: number;
  complete: boolean;
  tape: TapePrint[];
  makerSoldAt: number;
  attempted: boolean;
  enteredAt: number;
  peakRatio: number;
  pyramidDone: boolean;
  exitSent: boolean;
  signalAt: number;
}

interface HeldBag {
  tokens: bigint;
  costLamports: bigint;
}

const ledgers = new Map<string, CoinLedger>();
const heldBags = new Map<string, HeldBag>();
const inFlight = new Map<string, WireOrder>();
let cashLamports = 0n;
let orderSerial = 0;
let firstSlotSeen = -1;
let maxOrdersPerBatch = 16;
let maxOpenPositions = SLOT_LIMIT_POSITIONS;

function asBig(value: unknown): bigint {
  try {
    return BigInt(String(value ?? '0'));
  } catch {
    return 0n;
  }
}

function curvePx(virtualQuote: unknown, virtualTokens: unknown): number {
  const quote = Number(asBig(virtualQuote));
  const tokens = Number(asBig(virtualTokens));
  if (!(quote > 0) || !(tokens > 0)) return 0;
  return quote / tokens;
}

function ledgerFor(mint: string, slot: number): CoinLedger {
  let row = ledgers.get(mint);
  if (!row) {
    row = {
      mint,
      maker: '',
      bornSlot: slot,
      openingPx: 0,
      lastPx: 0,
      realSol: 0,
      complete: false,
      tape: [],
      makerSoldAt: -1_000_000,
      attempted: false,
      enteredAt: -1,
      peakRatio: 1,
      pyramidDone: false,
      exitSent: false,
      signalAt: -1,
    };
    ledgers.set(mint, row);
  }
  return row;
}

function noteReserves(row: CoinLedger, ev: JsonRow): void {
  const px = curvePx(ev.virtual_quote_reserves, ev.virtual_token_reserves);
  if (px > 0) {
    if (row.openingPx <= 0) row.openingPx = px;
    row.lastPx = px;
  }
  row.realSol = Number(asBig(ev.real_quote_reserves)) / LAMPORTS;
}

function absorbEvent(ev: JsonRow, touched: Set<string>): void {
  const mint = String(ev.mint ?? '');
  if (!mint) return;
  const slot = Number(ev.slot ?? 0);
  const row = ledgerFor(mint, slot);
  if (ev.event === 'CreateEvent') {
    row.maker = String(ev.creator ?? ev.user ?? '');
    row.bornSlot = slot;
    noteReserves(row, ev);
    if (row.lastPx > 0) row.openingPx = row.lastPx;
    return;
  }
  if (ev.event === 'CompleteEvent') {
    row.complete = true;
    return;
  }
  if (ev.event !== 'TradeEvent') return;
  if (!row.maker) row.maker = String(ev.creator ?? '');
  noteReserves(row, ev);
  const solMoved = Number(asBig(ev.quote_amount ?? ev.sol_amount)) / LAMPORTS;
  const isBuy = ev.is_buy === true;
  row.tape.push({
    at: slot,
    who: String(ev.user ?? ''),
    boughtSol: isBuy ? solMoved : 0,
    soldSol: isBuy ? 0 : solMoved,
    pxAfter: row.lastPx,
  });
  if (!isBuy && row.maker && String(ev.user ?? '') === row.maker) {
    row.makerSoldAt = slot;
  }
  touched.add(mint);
}

function absorbMark(mark: JsonRow): void {
  const mint = String(mark.mint ?? '');
  if (!mint) return;
  const row = ledgerFor(mint, Number(mark.slot ?? 0));
  noteReserves(row, mark);
}

function absorbAccount(account: JsonRow): void {
  cashLamports = asBig(account?.cash_lamports);
  heldBags.clear();
  const positions = Array.isArray(account?.positions) ? account.positions : [];
  for (const pos of positions) {
    const tokens = asBig(pos.token_amount);
    if (tokens > 0n) {
      heldBags.set(String(pos.mint), {
        tokens,
        costLamports: asBig(pos.cost_lamports),
      });
    }
  }
}

function absorbFills(fills: JsonRow[], slot: number): void {
  for (const fill of fills) {
    inFlight.delete(String(fill.client_id ?? ''));
    const row = ledgers.get(String(fill.mint ?? ''));
    if (!row) continue;
    if (fill.status !== 'filled') {
      if (fill.side === 'sell') row.exitSent = false;
      if (fill.side === 'buy' && heldBags.has(row.mint)) {
        row.pyramidDone = false;
      }
      if (fill.side === 'buy' && !heldBags.has(row.mint)) {
        row.attempted = false;
        row.enteredAt = -1;
        row.pyramidDone = false;
      }
      continue;
    }
    if (fill.side === 'buy' && row.enteredAt < 0) {
      row.enteredAt = slot;
      row.peakRatio = 1;
    }
    if (fill.side === 'sell') row.exitSent = true;
  }
}

interface BurstReading {
  buyers: number;
  inflowSol: number;
  sellShare: number;
  rise: number;
  extension: number;
  topBuyerShare: number;
  quietSlots: number;
}

function readBurst(row: CoinLedger, slot: number): BurstReading {
  const windowStart = slot - BURST_SPAN;
  const buyerSet = new Set<string>();
  const perBuyer = new Map<string, number>();
  let inflow = 0;
  let outflow = 0;
  let lastSellAt = -1_000_000;
  const anchorPx = row.openingPx;
  for (const print of row.tape) {
    if (print.at <= windowStart) continue;
    if (print.boughtSol > 0) {
      inflow += print.boughtSol;
      if (print.who) {
        buyerSet.add(print.who);
        perBuyer.set(print.who, (perBuyer.get(print.who) ?? 0) + print.boughtSol);
      }
    }
    if (print.soldSol > 0) {
      outflow += print.soldSol;
      lastSellAt = print.at;
    }
  }
  let topBuyer = 0;
  for (const amount of perBuyer.values()) {
    if (amount > topBuyer) topBuyer = amount;
  }
  return {
    buyers: buyerSet.size,
    inflowSol: inflow,
    sellShare: inflow > 0 ? outflow / inflow : 1,
    rise: anchorPx > 0 && row.lastPx > 0 ? row.lastPx / anchorPx - 1 : 0,
    extension: row.openingPx > 0 && row.lastPx > 0 ? row.lastPx / row.openingPx : 99,
    topBuyerShare: inflow > 0 ? topBuyer / inflow : 1,
    quietSlots: slot - lastSellAt,
  };
}

function pruneTape(row: CoinLedger, slot: number): void {
  const keepFrom = slot - BURST_SPAN - 5;
  let drop = 0;
  while (drop < row.tape.length && row.tape[drop].at <= keepFrom) drop++;
  if (drop > 1) row.tape.splice(0, drop - 1);
}

function nextClientId(tag: string): string {
  orderSerial += 1;
  return `${tag}${orderSerial}`;
}

function buyOrder(mint: string, solAmount: number): WireOrder {
  const lamports = BigInt(Math.max(1, Math.floor(solAmount * LAMPORTS)));
  return {
    side: 'buy',
    client_id: nextClientId('b'),
    mint,
    quote_lamports: lamports.toString(),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function sellOrder(mint: string, tokens: bigint): WireOrder {
  return {
    side: 'sell',
    client_id: nextClientId('s'),
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIP_BPS,
  };
}

function pendingFor(mint: string, side: string): boolean {
  for (const order of inFlight.values()) {
    if (order.mint === mint && order.side === side) return true;
  }
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(heldBags.keys());
  for (const order of inFlight.values()) {
    if (order.side === 'buy') mints.add(order.mint);
  }
  return mints.size;
}

function freeCashSol(): number {
  let free = Number(cashLamports) / LAMPORTS;
  for (const order of inFlight.values()) {
    if (order.side === 'buy') free -= Number(order.quote_lamports ?? '0') / LAMPORTS;
  }
  return free;
}

function bagRatio(row: CoinLedger, bag: HeldBag): number {
  const costSol = Number(bag.costLamports) / LAMPORTS;
  if (!(costSol > 0) || !(row.lastPx > 0)) return 1;
  const markSol = (Number(bag.tokens) * row.lastPx) / LAMPORTS;
  return markSol / costSol;
}

function collectExits(slot: number, orders: WireOrder[]): void {
  for (const [mint, bag] of heldBags) {
    const row = ledgers.get(mint);
    if (!row || row.exitSent || pendingFor(mint, 'sell')) continue;
    if (row.enteredAt < 0) row.enteredAt = slot;
    const ratio = bagRatio(row, bag);
    if (ratio > row.peakRatio) row.peakRatio = ratio;
    const heldSlots = slot - row.enteredAt;
    const gain = ratio - 1;
    const trailHit =
      row.peakRatio - 1 >= TRAIL_ARM && row.peakRatio - ratio >= TRAIL_GIVEBACK;
    const timeHit = heldSlots >= TIME_STOP_SLOTS;
    const hardHit = heldSlots >= HARD_HOLD_CEIL_SLOTS;
    if (gain >= TAKE_PROFIT || gain <= HARD_STOP || trailHit || timeHit || hardHit) {
      orders.push(sellOrder(mint, bag.tokens));
      row.exitSent = true;
    }
  }
}

function collectPyramids(slot: number, orders: WireOrder[]): void {
  for (const [mint, bag] of heldBags) {
    const row = ledgers.get(mint);
    if (!row || row.pyramidDone || row.exitSent || row.complete) continue;
    if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
    const costSol = Number(bag.costLamports) / LAMPORTS;
    if (costSol >= PYRAMID_COST_CEIL_SOL) continue;
    const ratio = bagRatio(row, bag);
    if (ratio - 1 < 0.12) continue;
    if (slot - row.makerSoldAt < MAKER_COOL_SLOTS) continue;
    const room = PYRAMID_COST_CEIL_SOL - costSol;
    const reserveCap = row.realSol * RESERVE_SHARE_CAP * 0.98;
    const addSol = Math.min(room, reserveCap, freeCashSol() - 0.01);
    if (addSol < 0.015) continue;
    orders.push(buyOrder(mint, addSol));
    row.pyramidDone = true;
  }
}

interface GateLevels {
  buyers: number;
  inflowSol: number;
  sellShare: number;
  rise: number;
}

function gateLevels(slot: number): GateLevels {
  const elapsed = firstSlotSeen >= 0 ? slot - firstSlotSeen : 0;
  if (elapsed >= LATE_AFTER_SLOTS) {
    return { buyers: 6, inflowSol: 1.6, sellShare: 0.35, rise: 0.05 };
  }
  return {
    buyers: NEED_BUYERS,
    inflowSol: NEED_INFLOW_SOL,
    sellShare: MAX_SELL_SHARE,
    rise: NEED_RISE,
  };
}

function passesIgnition(row: CoinLedger, slot: number): BurstReading | null {
  if (row.complete || row.attempted || heldBags.has(row.mint)) return null;
  if (pendingFor(row.mint, 'buy')) return null;
  if (row.realSol < RESERVE_FLOOR_SOL || row.realSol > RESERVE_CEIL_SOL) return null;
  if (slot - row.makerSoldAt < MAKER_COOL_SLOTS) return null;
  const burst = readBurst(row, slot);
  const gate = gateLevels(slot);
  if (burst.buyers < gate.buyers) return null;
  if (burst.inflowSol < gate.inflowSol) return null;
  if (burst.sellShare > gate.sellShare) return null;
  if (burst.rise < gate.rise) return null;
  if (burst.extension > MAX_EXTENSION) return null;
  if (burst.topBuyerShare > 0.35) return null;
  if (burst.quietSlots < 3) return null;
  if (row.signalAt < 0) {
    row.signalAt = slot;
    return null;
  }
  if (slot - row.signalAt < 20) return null;
  return burst;
}

function collectEntries(
  slot: number,
  touched: Set<string>,
  orders: WireOrder[],
): void {
  const candidates: { row: CoinLedger; burst: BurstReading }[] = [];
  for (const mint of touched) {
    const row = ledgers.get(mint);
    if (!row) continue;
    const burst = passesIgnition(row, slot);
    pruneTape(row, slot);
    if (burst) candidates.push({ row, burst });
  }
  candidates.sort((a, b) => {
    if (b.burst.inflowSol !== a.burst.inflowSol) {
      return b.burst.inflowSol - a.burst.inflowSol;
    }
    return a.row.mint < b.row.mint ? -1 : 1;
  });
  let slotsUsed = committedCount();
  for (const { row } of candidates) {
    if (slotsUsed >= Math.min(maxOpenPositions, SLOT_LIMIT_POSITIONS)) break;
    if (orders.length >= maxOrdersPerBatch) break;
    const reserveCap = row.realSol * RESERVE_SHARE_CAP * 0.98;
    const stakeSol = Math.min(STAKE_SOL, reserveCap, freeCashSol() - 0.01);
    if (stakeSol < 0.02) continue;
    orders.push(buyOrder(row.mint, stakeSol));
    slotsUsed += 1;
    row.attempted = true;
    row.enteredAt = slot;
    row.peakRatio = 1;
  }
}

function handleHello(msg: JsonRow): void {
  const caps = (msg.caps ?? {}) as JsonRow;
  if (Number(caps.max_orders_per_batch) > 0) {
    maxOrdersPerBatch = Number(caps.max_orders_per_batch);
  }
  if (Number(caps.max_open_positions) > 0) {
    maxOpenPositions = Number(caps.max_open_positions);
  }
  cashLamports = asBig(msg.capital?.lamports);
}

function handleBatch(msg: JsonRow): WireOrder[] {
  const slot = Number(msg.slot ?? 0);
  if (firstSlotSeen < 0) firstSlotSeen = slot;
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  absorbFills(fills, slot);
  absorbAccount((msg.account ?? {}) as JsonRow);
  const marks = Array.isArray(msg.marks) ? msg.marks : [];
  for (const mark of marks) absorbMark(mark);
  const touched = new Set<string>();
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const ev of events) absorbEvent(ev, touched);
  const orders: WireOrder[] = [];
  collectExits(slot, orders);
  if (orders.length < maxOrdersPerBatch) collectPyramids(slot, orders);
  if (orders.length < maxOrdersPerBatch) collectEntries(slot, touched, orders);
  const trimmed = orders.slice(0, maxOrdersPerBatch);
  for (const order of trimmed) inFlight.set(order.client_id, order);
  return trimmed;
}

let carry = '';

function handleLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  let msg: JsonRow;
  try {
    msg = JSON.parse(trimmed) as JsonRow;
  } catch {
    return true;
  }
  if (msg.type === 'hello') {
    handleHello(msg);
    return true;
  }
  if (msg.type === 'batch') {
    const orders = handleBatch(msg);
    const reply = { type: 'reply', seq: msg.seq, orders };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
    return true;
  }
  if (msg.type === 'done') return false;
  return true;
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  carry += chunk;
  let cut = carry.indexOf('\n');
  while (cut >= 0) {
    const line = carry.slice(0, cut);
    carry = carry.slice(cut + 1);
    if (!handleLine(line)) {
      process.stdin.pause();
      return;
    }
    cut = carry.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (carry.trim()) handleLine(carry);
});
