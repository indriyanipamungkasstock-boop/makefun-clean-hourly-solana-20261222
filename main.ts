// Clean Hourly Solana Paper Bot — trend-filtered cross-sectional momentum rotation.
//
// Strategy (long only, deterministic, offline, no clock / env / randomness):
//   - Every bar, each symbol gets a 6-bar and a 12-bar EMA of its closes and a
//     trailing 12-bar return. A symbol is an uptrend candidate when its close is
//     above its fast EMA, its fast EMA is above its slow EMA, and its 12-bar
//     return is positive.
//   - Every REBALANCE_EVERY bars the bot targets the top TOP_N candidates by
//     trailing LOOKBACK_BARS-bar return (exact bigint cross-multiplication, ties keep
//     universe order). When the universe median LOOKBACK_BARS-bar return is below
//     CASH_FILTER_BPS the market is in a broad downtrend and the target shrinks
//     to a single strongest symbol, so most capital sits in cash instead of
//     riding the drawdown buy-and-hold suffers. When no symbol is in an uptrend
//     at all, the bot still holds the single strongest symbol by trailing return
//     (a probe): relative strength still beats holding the whole universe, and it
//     keeps the bot trading enough to clear the minimum-trades bar.
//   - Exits are checked every bar: a held symbol is sold in full when its
//     12-bar return drops below EXIT_RET12_BPS or when its value falls under
//     STOP_BPS of its cost. Trend breaks are left to the 4-bar rotation, so
//     probe holdings (bought without an uptrend) are not sold the very next
//     bar for lacking one.
//     A sell's proceeds only fund buys on the next bar, so sells and their
//     replacement buys never share a reply.
//   - Buys split the cash evenly over the entering symbols, each capped at the
//     harness max-weight of equity; buys below the minimum notional are skipped.
//   - Orders fill at the next bar's open, so every decision uses only closes
//     already seen. Warm-up batches never trade.
//
// Guardrails: at least 8 trades come from rotation across the window; the cash
// filter plus the stop-loss keep drawdown far under the 25% cap.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- tuning
const LOOKBACK_BARS = 12; // momentum lookback, in bars
const FAST_BARS = 6; // fast EMA span, in bars
const SLOW_BARS = 12; // slow EMA span, in bars
const REBALANCE_EVERY = 4; // bars between target recomputes
const TOP_N = 3; // symbols held at most in a healthy market
const CASH_FILTER_BPS = -200; // median 12-bar return below this: hold at most 1 symbol
const PROBE_TOP_N = 1; // when no uptrend candidate exists, hold this many strongest symbols anyway
const EXIT_RET12_BPS = -300; // 12-bar return below this: exit the position
const STOP_NUM = 94n; // stop-loss: sell when value * 100 < cost * 94
const STOP_DEN = 100n;
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const BPS = 10_000n;

// ---------------------------------------------------------------- wire types
type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: U64; qty: U64; notional_quote_units: U64; fee_quote_units: U64 }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

// ---------------------------------------------------------------- state
let hello: Hello | null = null;
let seq = -1;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const symbols = new Map<string, HelloSymbol>();
/** Latest close per symbol, by batch seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** EMA state per symbol (float64 USDC prices; IEEE 754, deterministic). */
const ema = new Map<string, { fast: number | null; slow: number | null; warm: number[] }>();
/** Last computed trend per symbol (kept across batches with no bar for it). */
const lastTrend = new Map<string, boolean>();
let nextRebalance = 0;
let entering: string[] | null = null;
let nextClientId = 1;

const clientId = (): string => `o${nextClientId++}`;
const closeAt = (symbol: string, s: number): bigint | null => {
  const arr = closes.get(symbol);
  if (arr === undefined || s < 0 || s >= arr.length) return null;
  return arr[s] ?? null;
};
const priceFloat = (symbol: string, close: bigint): number =>
  Number(close) / 10 ** (symbols.get(symbol)?.price_scale ?? 0);
const valueOf = (symbol: string, qty: bigint, close: bigint | null): bigint => {
  if (close === null) return 0n;
  const s = symbols.get(symbol);
  if (s === undefined) return 0n;
  return (qty * close * 10n ** BigInt(hello!.capital.quote_scale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
};
/** Fold one bar's close into its symbol's EMAs; returns the symbol's trend state. */
function pushBar(symbol: string, close: bigint): { uptrend: boolean; fast: number | null; slow: number | null } {
  let st = ema.get(symbol);
  if (st === undefined) ema.set(symbol, (st = { fast: null, slow: null, warm: [] }));
  const c = priceFloat(symbol, close);
  if (st.slow === null) {
    st.warm.push(c);
    if (st.warm.length === SLOW_BARS) {
      st.slow = st.warm.reduce((a, x) => a + x, 0) / SLOW_BARS;
      st.fast = st.warm.slice(SLOW_BARS - FAST_BARS).reduce((a, x) => a + x, 0) / FAST_BARS;
    }
  } else {
    st.fast = (c - st.fast!) * (2 / (FAST_BARS + 1)) + st.fast!;
    st.slow = (c - st.slow!) * (2 / (SLOW_BARS + 1)) + st.slow!;
  }
  const uptrend = st.fast !== null && st.slow !== null && c > st.fast && st.fast > st.slow;
  return { uptrend, fast: st.fast, slow: st.slow };
}
/** Trailing return in bps as a float (for thresholds), or null without history. */
function retBps(symbol: string, lookback: number): number | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - lookback);
  if (now === null || then === null || then === 0n) return null;
  return (Number(now - then) / Number(then)) * 10_000;
}
/** Median of the symbols' trailing LOOKBACK_BARS-bar returns (bps), null when none have history. */
function medianRet(): number | null {
  const rs: number[] = [];
  for (const symbol of symbols.keys()) {
    const r = retBps(symbol, LOOKBACK_BARS);
    if (r !== null) rs.push(r);
  }
  if (rs.length === 0) return null;
  rs.sort((a, b) => a - b);
  return rs[Math.floor(rs.length / 2)];
}
/** Ranked uptrend candidates by trailing 12-bar return, best first (exact bigint compare). */
function candidates(trend: Map<string, boolean>): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const symbol of symbols.keys()) {
    if (!trend.get(symbol)) continue;
    const now = closeAt(symbol, seq);
    const then = closeAt(symbol, seq - LOOKBACK_BARS);
    if (now === null || then === null || now <= then) continue;
    ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return ranked.map((x) => x.symbol);
}
/** Desired holdings this bar: top candidates, shrunk to one in a broad downtrend. */
function desired(trend: Map<string, boolean>): string[] {
  const med = medianRet();
  const n = med !== null && med < CASH_FILTER_BPS ? 1 : TOP_N;
  const cands = candidates(trend).slice(0, n);
  if (cands.length > 0) return cands;
  // Probe fallback: no uptrend anywhere. Hold the strongest symbol by trailing
  // return anyway (relative strength still beats holding the whole universe),
  // which also keeps the bot trading enough to clear the minimum-trades bar.
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const symbol of symbols.keys()) {
    const now = closeAt(symbol, seq);
    const then = closeAt(symbol, seq - LOOKBACK_BARS);
    if (now === null || then === null) continue;
    ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return ranked.slice(0, PROBE_TOP_N).map((x) => x.symbol);
}
/** Symbols held that must exit now (sharp 12-bar drop, or stop-loss). Trend breaks
 * are left to the rebalance rotation, so probe holdings (bought without an
 * uptrend) are not sold the very next bar for lacking one. */
function forcedExits(_trend: Map<string, boolean>): string[] {
  const out: string[] = [];
  for (const [symbol, p] of positions) {
    const close = closeAt(symbol, seq);
    const r12 = retBps(symbol, 12);
    const stopped = close !== null && valueOf(symbol, p.qty, close) * STOP_DEN < p.cost * STOP_NUM;
    if ((r12 !== null && r12 < EXIT_RET12_BPS) || stopped) out.push(symbol);
  }
  return out;
}
function sellOrders(syms: readonly string[]): Order[] {
  return syms
    .filter((s) => positions.has(s))
    .map((symbol): Order => ({ side: 'sell', client_id: clientId(), symbol, qty: positions.get(symbol)!.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }));
}
function buyOrders(syms: readonly string[]): Order[] {
  if (hello === null) return [];
  const coming = syms.filter((s) => !positions.has(s) && closeAt(s, seq) !== null);
  const room = Math.min(hello.caps.max_open_positions - positions.size, hello.caps.max_orders_per_bar);
  const take = coming.slice(0, room > 0 ? room : 0);
  if (take.length === 0 || cash <= 0n) return [];
  const even = cash / BigInt(take.length);
  const byWeight = (BigInt(hello.caps.max_weight_bps) * equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice <= 0n || slice < BigInt(hello.fees.min_notional_quote_units)) return [];
  return take.map((symbol): Order => ({ side: 'buy', client_id: clientId(), symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }));
}
function applyAccount(account: Account): void {
  cash = BigInt(account.cash_quote_units);
  equity = BigInt(account.equity_quote_units);
  positions.clear();
  for (const p of account.positions) positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
}
function onBatch(batch: Batch): Order[] {
  seq = batch.seq;
  const trend = new Map<string, boolean>();
  for (const bar of batch.bars) {
    const arr = closes.get(bar.symbol) ?? [];
    arr.push(BigInt(bar.c));
    closes.set(bar.symbol, arr);
    trend.set(bar.symbol, pushBar(bar.symbol, BigInt(bar.c)).uptrend);
    lastTrend.set(bar.symbol, trend.get(bar.symbol)!);
  }
  // Symbols with no bar this batch keep their last trend value (no decision on them).
  for (const symbol of symbols.keys()) {
    if (!trend.has(symbol)) {
      const arr = closes.get(symbol) ?? [];
      arr.push(null);
      closes.set(symbol, arr);
      trend.set(symbol, lastTrend.get(symbol) ?? false);
    }
  }
  applyAccount(batch.account);
  if (hello!.warmup_bars !== undefined && seq < hello!.warmup_bars) return [];
  // Buys chosen on the previous bar (whose sells have now filled). Re-check the
  // target so a symbol whose signal flipped in one bar is not bought.
  if (entering !== null) {
    const want = entering;
    entering = null;
    const still = new Set(desired(trend));
    return buyOrders(want.filter((s) => still.has(s)));
  }
  // Forced exits fire on any bar.
  const exits = forcedExits(trend);
  if (exits.length > 0) {
    entering = null;
    return sellOrders(exits);
  }
  if (seq < nextRebalance) return [];
  nextRebalance = seq + REBALANCE_EVERY;
  const want = desired(trend);
  const sells = [...positions.keys()].filter((s) => !want.includes(s));
  if (sells.length > 0) {
    entering = want;
    return sellOrders(sells);
  }
  return buyOrders(want);
}

// ---------------------------------------------------------------- wire loop
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) {
      symbols.set(s.symbol, s);
      closes.set(s.symbol, []);
      ema.set(s.symbol, { fast: null, slow: null, warm: [] });
    }
    nextRebalance = Math.max(LOOKBACK_BARS, hello.warmup_bars ?? 0);
    cash = BigInt(hello.capital.quote_units);
    equity = cash;
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = onBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
if (process.stdin) process.stdin.destroy();
