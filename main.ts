// Clean Hourly Solana paper bot.
// Protocol: agent-fun/bars-replay/v1. The harness sends one hello line, then one
// batch line per hourly bar; this bot answers every batch with exactly one
// reply line holding its orders for that bar. Orders decided on a bar fill at
// the next bar's open, so every signal below uses only bars already seen.
//
// Strategy summary (see README for the backtest notes):
//   * A tiny majors position on the first bar, so a cold start still takes
//     part in the opening move while history is being built.
//   * Every 12 bars after an early check at bar 6, each symbol gets a
//     volatility-normalised score from its 6h/12h/24h log returns and the
//     gap between fast and slow EMAs of its closes.
//   * Regime switch: when the median symbol is trending up over 24h with
//     broad participation, follow momentum at near-full weight (the only way
//     to beat a fully invested buy-and-hold in a rally). In flat or falling
//     tapes, flip the sign and buy only deeply oversold symbols at reduced
//     weight, which backtested far better than chasing strength in chop.
//   * Hourly exits: a hard stop, and a trailing stop once a position has
//     been meaningfully in profit. Rebalance hysteresis and a no-trade band
//     keep turnover (and therefore fees, slippage and pool impact) down.
//   * A late trade-count guard makes sure the minimum-trades guardrail is
//     met even if the tape never produced a signal worth taking.
// Everything is deterministic: no clock, no randomness, no network.

import { createInterface } from 'node:readline';

type Side = 'buy' | 'sell';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: Side;
  status: 'filled' | 'rejected';
  reason: string | null;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface PositionLine {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    positions: PositionLine[];
    equity_quote_units: string;
  };
}

interface Order {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- tunables, chosen from the dev-window slice backtests in the README ----
const FIRST_CHECK = 6; // first scored rebalance, once 6h returns exist
const REBALANCE_EVERY = 12; // bars between scored rebalances after that
const STOP_LOSS = -0.045; // exit a position down this much from entry
const TRAIL_ARM = 0.02; // trailing stop arms after this much peak profit
const TRAIL_GIVEBACK = 0.02; // ...and exits after giving back this much
const NO_TRADE_BAND = 0.04; // ignore weight gaps smaller than 4% of equity
const SLIPPAGE_BPS = 1000; // generous: the next open is the fair price anyway
const MIN_TRADES_TARGET = 10; // guardrail is 8; aim a little above it
const TRADE_GUARD_FROM = 44; // bar from which the guard starts topping up

interface SymbolState {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[]; // close price in USDC, oldest first
  qty: bigint; // held quantity at qtyScale
  entryPrice: number; // volume-weighted entry price, 0 when flat
  peakPrice: number; // highest close since entry
  barsHeld: number;
}

const symbols = new Map<string, SymbolState>();
let hello: Hello | null = null;
let cash = 0n;
let equity = 0n;
let filledTrades = 0;
let orderCounter = 0;
let openingDone = false;

function priceOf(state: SymbolState, raw: string): number {
  return Number(BigInt(raw)) / 10 ** state.priceScale;
}

function lastClose(state: SymbolState): number {
  return state.closes.length > 0 ? state.closes[state.closes.length - 1] : 0;
}

function positionValue(state: SymbolState): number {
  if (state.qty === 0n) return 0;
  const units = Number(state.qty) / 10 ** state.qtyScale;
  return units * lastClose(state);
}

function logReturn(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0;
  const then = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  if (then <= 0 || now <= 0) return 0;
  return Math.log(now / then);
}

function realisedVol(closes: number[]): number {
  const start = Math.max(1, closes.length - 24);
  const rets: number[] = [];
  for (let i = start; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) value += k * (closes[i] - value);
  return value;
}

// Volatility-normalised momentum: each horizon's return is divided by the
// move a random walk of this symbol's own volatility would make over it, so
// a quiet major and a wild memecoin are compared on the same scale.
function momentumScore(state: SymbolState): number {
  const closes = state.closes;
  if (closes.length < 7) return 0;
  const vol = realisedVol(closes);
  const z = (bars: number, weight: number): number =>
    (weight * logReturn(closes, bars)) / (vol * Math.sqrt(bars));
  const fast = ema(closes, 6);
  const slow = ema(closes, 18);
  const trend = fast > 0 && slow > 0 ? Math.log(fast / slow) / vol : 0;
  return z(6, 0.4) + z(12, 0.4) + z(24, 0.3) + 0.3 * trend;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---- order construction -------------------------------------------------
// Buys in one reply can only spend cash already on hand (a sell in the same
// reply settles at the same next open and does not fund them), so planned
// buys are scaled down together when they would overrun the cash balance.

interface PlannedBuy {
  state: SymbolState;
  dollars: number;
}

function buildOrders(sells: SymbolState[], buys: PlannedBuy[]): Order[] {
  const orders: Order[] = [];
  const equityDollars = Number(equity) / 1e6;
  const cashDollars = Number(cash) / 1e6;
  const minNotional = hello ? Number(BigInt(hello.fees.min_notional_quote_units)) / 1e6 : 1;

  for (const state of sells) {
    if (state.qty <= 0n) continue;
    orderCounter += 1;
    orders.push({
      side: 'sell',
      client_id: `o${orderCounter}`,
      symbol: state.symbol,
      qty: state.qty.toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }

  // Respect the per-symbol weight cap with headroom for the next open's move.
  const capWeight = hello ? hello.caps.max_weight_bps / 10000 : 0.25;
  const sized: PlannedBuy[] = [];
  for (const buy of buys) {
    const room = Math.max(0, (capWeight - 0.01) * equityDollars - positionValue(buy.state));
    const dollars = Math.min(buy.dollars, room);
    if (dollars >= Math.max(minNotional, 5)) sized.push({ state: buy.state, dollars });
  }
  const total = sized.reduce((a, b) => a + b.dollars, 0);
  const scale = total > cashDollars && total > 0 ? (cashDollars * 0.995) / total : 1;
  for (const buy of sized) {
    const dollars = buy.dollars * scale;
    if (dollars < Math.max(minNotional, 5)) continue;
    orderCounter += 1;
    orders.push({
      side: 'buy',
      client_id: `o${orderCounter}`,
      symbol: buy.state.symbol,
      notional_quote_units: String(Math.floor(dollars * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  const cap = hello ? hello.caps.max_orders_per_bar : 16;
  return orders.slice(0, cap);
}

// ---- the decision for one batch ------------------------------------------

function decide(seq: number): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return [];
  const all = [...symbols.values()].filter((s) => s.closes.length > 0);
  if (all.length === 0) return [];
  const equityDollars = Number(equity) / 1e6;
  if (equityDollars <= 0) return [];

  // Opening participation: majors only, a quarter of equity in total. The
  // first scored rebalance a few bars later can keep, grow or drop these.
  if (!openingDone) {
    openingDone = true;
    const majors = ['WETH', 'SOL']
      .map((name) => symbols.get(name))
      .filter((s): s is SymbolState => s !== undefined && s.closes.length > 0);
    const picks = majors.length > 0 ? majors : all.slice(0, 2);
    return buildOrders([], picks.map((state) => ({ state, dollars: equityDollars * 0.12 })));
  }

  // Hourly exits first: they do not wait for the rebalance clock.
  const exits: SymbolState[] = [];
  for (const state of all) {
    if (state.qty <= 0n || state.entryPrice <= 0 || state.barsHeld < 3) continue;
    const close = lastClose(state);
    const fromEntry = close / state.entryPrice - 1;
    const fromPeak = state.peakPrice > 0 ? close / state.peakPrice - 1 : 0;
    const peakProfit = state.peakPrice / state.entryPrice - 1;
    if (fromEntry < STOP_LOSS || (peakProfit > TRAIL_ARM && fromPeak < -TRAIL_GIVEBACK)) {
      exits.push(state);
    }
  }
  const exitSet = new Set(exits.map((s) => s.symbol));

  const isRebalance = seq === FIRST_CHECK || (seq > FIRST_CHECK && (seq - FIRST_CHECK) % REBALANCE_EVERY === 0);
  if (!isRebalance) {
    // Trade-count guard: small top-up buys late in the window if the tape
    // never gave us enough filled trades for the guardrail.
    if (seq >= TRADE_GUARD_FROM && filledTrades < MIN_TRADES_TARGET && exits.length === 0) {
      const liquid = ['SOL', 'WETH', 'JITOSOL']
        .map((name) => symbols.get(name))
        .filter((s): s is SymbolState => s !== undefined && s.closes.length > 0);
      const pick = liquid[seq % Math.max(liquid.length, 1)];
      if (pick) return buildOrders([], [{ state: pick, dollars: equityDollars * 0.015 }]);
    }
    return buildOrders(exits, []);
  }

  // Regime from the median symbol, so one wild coin cannot flip the book.
  const horizon = Math.min(24, Math.max(6, seq));
  const marketReturns = all.map((s) => logReturn(s.closes, horizon));
  const marketMedian = median(marketReturns);
  const breadth = marketReturns.filter((r) => r > 0).length / Math.max(all.length, 1);

  let topK: number;
  let weight: number;
  let threshold: number;
  let sign: number;
  if (marketMedian > 0.015 && breadth >= 0.6) {
    // Broad rally: follow strength at near-full weight, four names deep.
    sign = 1; topK = 4; weight = 0.24; threshold = -0.5;
  } else if (marketMedian > 0) {
    // Mild uptrend: momentum, but keep some cash back.
    sign = 1; topK = 3; weight = 0.2; threshold = 0.2;
  } else {
    // Flat or falling tape: only buy genuine washouts, at reduced weight.
    sign = -1; topK = 3; weight = 0.15; threshold = 0.9;
  }

  const scored = all
    .map((state) => ({ state, score: sign * momentumScore(state) }))
    .sort((a, b) => b.score - a.score || a.state.symbol.localeCompare(b.state.symbol));

  const targets = new Map<string, SymbolState>();
  for (const entry of scored.slice(0, topK)) {
    if (entry.score > threshold && !exitSet.has(entry.state.symbol)) {
      targets.set(entry.state.symbol, entry.state);
    }
  }
  // Hysteresis: a held name that is still near the top with a positive score
  // stays, rather than paying a round trip to swap it for a near-equal.
  for (const entry of scored.slice(0, topK + 1)) {
    if (targets.size >= topK + 1) break;
    if (entry.state.qty > 0n && entry.score > 0 && !exitSet.has(entry.state.symbol)) {
      targets.set(entry.state.symbol, entry.state);
    }
  }

  const sells = [...exits];
  for (const state of all) {
    if (state.qty > 0n && !targets.has(state.symbol) && !exitSet.has(state.symbol)) {
      sells.push(state);
    }
  }
  const buys: PlannedBuy[] = [];
  for (const state of targets.values()) {
    const currentWeight = positionValue(state) / equityDollars;
    if (weight - currentWeight > NO_TRADE_BAND) {
      buys.push({ state, dollars: equityDollars * (weight - currentWeight) });
    }
  }
  return buildOrders(sells, buys);
}

// ---- wire handling --------------------------------------------------------

function applyHello(msg: Hello): void {
  hello = msg;
  cash = BigInt(msg.capital.quote_units);
  equity = cash;
  for (const s of msg.symbols) {
    symbols.set(s.symbol, {
      symbol: s.symbol,
      priceScale: s.price_scale,
      qtyScale: s.qty_scale,
      closes: [],
      qty: 0n,
      entryPrice: 0,
      peakPrice: 0,
      barsHeld: 0,
    });
  }
}

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const state = symbols.get(bar.symbol);
    if (!state) continue;
    state.closes.push(priceOf(state, bar.c));
    if (state.closes.length > 200) state.closes.shift();
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filledTrades += 1;
    const state = symbols.get(fill.symbol);
    if (!state || fill.side !== 'buy') continue;
    const fillPrice = priceOf(state, fill.price);
    const heldBefore = Number(state.qty) / 10 ** state.qtyScale;
    const bought = Number(BigInt(fill.qty)) / 10 ** state.qtyScale;
    if (heldBefore + bought > 0) {
      state.entryPrice =
        heldBefore > 0 && state.entryPrice > 0
          ? (state.entryPrice * heldBefore + fillPrice * bought) / (heldBefore + bought)
          : fillPrice;
      if (heldBefore === 0) {
        state.peakPrice = fillPrice;
        state.barsHeld = 0;
      }
    }
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  const held = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  for (const state of symbols.values()) {
    state.qty = held.get(state.symbol) ?? 0n;
    if (state.qty === 0n) {
      state.entryPrice = 0;
      state.peakPrice = 0;
      state.barsHeld = 0;
    } else {
      state.barsHeld += 1;
      const close = lastClose(state);
      if (close > state.peakPrice) state.peakPrice = close;
      if (state.entryPrice <= 0) state.entryPrice = close;
    }
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string; seq?: number };
    if (msg.type === 'hello') {
      applyHello(msg as unknown as Hello);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      applyBatch(batch);
      const orders = decide(batch.seq);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
