// Sol 1H Bar Dec21 — deterministic paper-trading bot for agent-fun/bars-replay/v1.
//
// Protocol: read newline-delimited JSON from stdin (hello, then batch messages,
// then done) and answer every batch with exactly one reply line on stdout holding
// that batch's orders. Orders decided on a bar fill at the next bar's open, so
// every decision here uses only bars already seen. No clock, no randomness, no
// environment, no network: the same hello/batch stream always yields the same
// orders, byte for byte.
//
// Strategy (long only, hourly bars, 72h scored window after any warm-up):
//   * Score every symbol by volatility-normalised momentum (6h/12h/24h returns
//     plus a 12-vs-36 EMA trend term), with a penalty for an overheated RSI.
//   * Hold only the top four strong scores, weights proportional to score and
//     capped below the harness max-weight cap, with cap-freed weight
//     redistributed to uncapped picks so exposure reaches its target.
//   * Scale total exposure by market breadth (share of symbols above their
//     36h EMA and the median 24h return) raised to the 1.5 power with no
//     floor: near-full only in a broad uptrend, light or in cash when the
//     tape is falling, which is how it tries to beat a fully-invested
//     buy-and-hold baseline in both directions.
//   * Rebalance toward target weights every 12 tradable bars, trading only
//     deltas large enough to matter after fees; between rebalances, guard each
//     position with a hard stop, a trailing stop and a partial take-profit.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[];
  peakClose: number; // highest close seen while a position is open
  cooldownUntil: number; // tradable-bar index before which we will not rebuy
  tookProfit: boolean; // partial take-profit already taken this episode
}

const REBALANCE_EVERY = 12;
const MAX_HOLDINGS = 4; // 3 x 24% cap could never reach full exposure
const WEIGHT_CAP = 0.24; // under the 2500 bps harness cap, with headroom
const MIN_TRADE_FRAC = 0.04; // ignore target deltas under 4% of equity
const HARD_STOP = -0.025;
const TRAILING_STOP = -0.03;
const TAKE_PROFIT = 0.06;
const MAX_SLIPPAGE_BPS = 250;

let symbols: SymbolInfo[] = [];
let bySymbol = new Map<string, SymbolInfo>();
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrdersPerBar = 16;
let minNotional = 1_000_000n;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let orderCounter = 0;
let filledTrades = 0;
let started = false; // first tradable batch handled
let lastTargets = new Map<string, number>();

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function big(v: unknown): bigint {
  return typeof v === 'string' && /^[0-9]+$/.test(v) ? BigInt(v) : 0n;
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let e = values[0] as number;
  for (let i = 1; i < values.length; i++) e = (values[i] as number) * k + e * (1 - k);
  return e;
}

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = closes[n - 1 - back] as number;
  return then > 0 ? (closes[n - 1] as number) / then - 1 : 0;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const a = closes[i - 1] as number;
    const b = closes[i] as number;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function rsi(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

interface Scored {
  info: SymbolInfo;
  score: number;
  eligible: boolean;
  aboveTrend: boolean;
  ret24: number;
}

function scoreSymbol(info: SymbolInfo): Scored {
  const c = info.closes;
  const price = c[c.length - 1] ?? 0;
  const vol = hourlyVol(c);
  const trendFast = ema(c, 12);
  const trendSlow = ema(c, Math.min(36, Math.max(6, c.length)));
  const momentum = 0.1 * ret(c, 6) + 0.25 * ret(c, 12) + 0.35 * ret(c, 24) + 0.3 * ret(c, 48);
  const trend = trendSlow > 0 ? trendFast / trendSlow - 1 : 0;
  let score = (momentum + 0.6 * trend) / (vol * 3.5);
  const r = rsi(c);
  if (r > 70) score -= (r - 70) / 25; // do not chase a blow-off top
  if (trendFast > 0 && price / trendFast - 1 > 2.5 * vol) score -= 0.4; // stretched above fast trend
  const aboveTrend = trendSlow > 0 && price > trendSlow;
  // Normal entry needs price at/above the slow trend; a sharp rebound (strong
  // 6h return, back above the fast EMA) may enter early at whatever weight its
  // score earns, so a V-reversal is not missed while the slow EMA lags.
  const rebound = ret(c, 6) > 0.025 && ret(c, 12) > 0.02 && trendFast > 0 && price > trendFast;
  const eligible = c.length >= 13 && ret(c, 12) > 0 && ((score > 0.7 && aboveTrend && price > trendFast) || (score > 0.8 && rebound));
  return { info, score, eligible, aboveTrend, ret24: ret(c, 24) };
}

function positionValue(info: SymbolInfo): number {
  const pos = positions.get(info.symbol);
  if (!pos || pos.qty === 0n || info.closes.length === 0) return 0;
  const price = info.closes[info.closes.length - 1] as number;
  const qty = Number(pos.qty) / 10 ** info.qtyScale;
  return qty * price; // in quote currency (USDC)
}

function equityUsd(): number {
  return Number(equity) / 10 ** quoteScale;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function buyOrder(symbol: string, notionalUsd: number): OrderOut | null {
  let units = BigInt(Math.floor(notionalUsd * 10 ** quoteScale));
  const cashCap = (cash * 99n) / 100n;
  if (units > cashCap) units = cashCap;
  if (units < minNotional || units <= 0n) return null;
  cash -= units; // reserve locally so later buys this bar cannot overspend
  return {
    side: 'buy',
    client_id: `o${++orderCounter}`,
    symbol,
    notional_quote_units: units.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(info: SymbolInfo, fraction: number): OrderOut | null {
  const pos = positions.get(info.symbol);
  if (!pos || pos.qty === 0n) return null;
  const qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (qty <= 0n) return null;
  return {
    side: 'sell',
    client_id: `o${++orderCounter}`,
    symbol: info.symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function decide(tradableIndex: number): OrderOut[] {
  const orders: OrderOut[] = [];
  const eq = equityUsd();
  if (eq <= 0) return orders;

  // --- position guards, checked on every tradable bar ---
  const guardSold = new Set<string>();
  for (const info of symbols) {
    const pos = positions.get(info.symbol);
    if (!pos || pos.qty === 0n || info.closes.length === 0) continue;
    const price = info.closes[info.closes.length - 1] as number;
    if (price > info.peakClose) info.peakClose = price;
    const value = positionValue(info);
    const cost = Number(pos.cost) / 10 ** quoteScale;
    const pnl = cost > 0 ? value / cost - 1 : 0;
    const fromPeak = info.peakClose > 0 ? price / info.peakClose - 1 : 0;
    if (pnl <= HARD_STOP || (pnl > 0.01 && fromPeak <= TRAILING_STOP)) {
      const o = sellOrder(info, 1);
      if (o) {
        orders.push(o);
        guardSold.add(info.symbol);
        info.cooldownUntil = tradableIndex + 8;
        info.peakClose = 0;
        info.tookProfit = false;
      }
    } else if (pnl >= TAKE_PROFIT && !info.tookProfit) {
      const o = sellOrder(info, 0.5);
      if (o) {
        orders.push(o);
        info.tookProfit = true;
      }
    }
  }

  const isRebalance = !started || tradableIndex % REBALANCE_EVERY === 0;
  started = true;
  if (!isRebalance) {
    // Mid-cycle buy-only top-up: sell proceeds from the last rebalance only
    // become spendable cash afterwards, so deployment toward the existing
    // targets lags a full cycle; close that gap halfway through instead of
    // waiting 12 bars. No new targets are chosen here.
    if (tradableIndex % REBALANCE_EVERY === REBALANCE_EVERY / 2 && lastTargets.size > 0) {
      const capFrac = Math.min(WEIGHT_CAP, maxWeightBps / 10000 - 0.005);
      const buys = symbols
        .map((info) => ({ info, delta: Math.min(lastTargets.get(info.symbol) ?? 0, capFrac) * eq - positionValue(info) }))
        .filter((b) => b.delta > MIN_TRADE_FRAC * eq && !guardSold.has(b.info.symbol) && tradableIndex >= b.info.cooldownUntil)
        .sort((a, b) => b.delta - a.delta || (a.info.symbol < b.info.symbol ? -1 : 1));
      for (const b of buys) {
        const o = buyOrder(b.info.symbol, b.delta);
        if (o) orders.push(o);
      }
    }
    return orders.slice(0, maxOrdersPerBar);
  }

  // --- target weights ---
  const scored = symbols.map(scoreSymbol);
  const withHistory = scored.filter((s) => s.info.closes.length >= 7);
  const targets = new Map<string, number>();

  if (withHistory.length === 0) {
    // No warm-up and almost no bars yet: hold a broad, near-fully-invested
    // basket so an immediate rally is not missed, then rotate once the
    // momentum scores have enough history to mean anything.
    const w = Math.min(0.56 / Math.max(1, symbols.length), WEIGHT_CAP);
    for (const info of symbols) targets.set(info.symbol, w);
  } else {
    const breadth = scored.filter((s) => s.aboveTrend).length / Math.max(1, scored.length);
    const sortedRet24 = scored.map((s) => s.ret24).sort((a, b) => a - b);
    const medianRet24 = sortedRet24[Math.floor(sortedRet24.length / 2)] ?? 0;
    let exposure = Math.min(0.97, 0.97 * Math.pow(breadth, 1.5));
    if (medianRet24 < -0.02) exposure *= 0.35;
    else if (medianRet24 < -0.01) exposure *= 0.55;
    else if (medianRet24 > 0.02) exposure = 0.97;

    const picks = scored
      .filter((s) => s.eligible && tradableIndex >= s.info.cooldownUntil)
      .sort((a, b) => b.score - a.score || (a.info.symbol < b.info.symbol ? -1 : 1))
      .slice(0, MAX_HOLDINGS);
    // Water-fill: redistribute weight freed by the per-symbol cap to the
    // uncapped picks (score-proportional) so total exposure actually reaches
    // the breadth target instead of leaking into idle cash.
    let remaining = exposure;
    let pool = [...picks];
    while (pool.length > 0 && remaining > 0) {
      const totalScore = pool.reduce((s, p) => s + Math.max(0.05, p.score), 0);
      const capped = pool.filter((p) => (remaining * Math.max(0.05, p.score)) / totalScore >= WEIGHT_CAP);
      if (capped.length === 0) {
        for (const p of pool) targets.set(p.info.symbol, (remaining * Math.max(0.05, p.score)) / totalScore);
        break;
      }
      for (const p of capped) {
        targets.set(p.info.symbol, WEIGHT_CAP);
        remaining -= WEIGHT_CAP;
      }
      pool = pool.filter((p) => !capped.includes(p));
    }
    // Guardrail insurance: the round needs at least 8 trades. Rebalancing
    // normally clears that easily; if the tape kept us in cash past mid-round,
    // take a small position in the least-bad symbol rather than finish short.
    if (picks.length === 0 && tradableIndex >= 36 && filledTrades < 8) {
      const best = [...scored].sort((a, b) => b.score - a.score)[0];
      if (best) targets.set(best.info.symbol, 0.1);
    }
  }

  lastTargets = new Map(targets);
  // --- trade toward targets: sells first, then buys with the cash on hand ---
  // (Sell proceeds do not fund buys in the same reply, so buys are sized
  // against cash already held; any shortfall is picked up next rebalance.)
  const weightCapFrac = Math.min(WEIGHT_CAP, maxWeightBps / 10000 - 0.005);
  for (const info of symbols) {
    if (guardSold.has(info.symbol)) continue;
    const target = (targets.get(info.symbol) ?? 0) * eq;
    const current = positionValue(info);
    if (current > 0 && current - target > MIN_TRADE_FRAC * eq) {
      const o = sellOrder(info, Math.min(1, (current - target) / current));
      if (o) orders.push(o);
      if (target === 0) {
        info.peakClose = 0;
        info.tookProfit = false;
      }
    }
  }
  const buys = symbols
    .map((info) => ({ info, delta: Math.min(targets.get(info.symbol) ?? 0, weightCapFrac) * eq - positionValue(info) }))
    .filter((b) => b.delta > MIN_TRADE_FRAC * eq && !guardSold.has(b.info.symbol))
    .sort((a, b) => b.delta - a.delta || (a.info.symbol < b.info.symbol ? -1 : 1));
  for (const b of buys) {
    const o = buyOrder(b.info.symbol, b.delta);
    if (o) orders.push(o);
  }
  return orders.slice(0, maxOrdersPerBar);
}

function onHello(msg: Json): void {
  const caps = (msg.caps ?? {}) as Json;
  const fees = (msg.fees ?? {}) as Json;
  const capital = (msg.capital ?? {}) as Json;
  quoteScale = num(capital.quote_scale) || 6;
  maxWeightBps = num(caps.max_weight_bps) || 2500;
  maxOrdersPerBar = num(caps.max_orders_per_bar) || 16;
  minNotional = big(fees.min_notional_quote_units);
  warmupBars = num(msg.warmup_bars);
  cash = equity = big(capital.quote_units);
  const list = Array.isArray(msg.symbols) ? msg.symbols : [];
  symbols = list.map((s) => {
    const o = s as Json;
    return {
      symbol: String(o.symbol ?? ''),
      priceScale: num(o.price_scale),
      qtyScale: num(o.qty_scale),
      closes: [],
      peakClose: 0,
      cooldownUntil: 0,
      tookProfit: false,
    };
  });
  bySymbol = new Map(symbols.map((s) => [s.symbol, s]));
}

function onBatch(msg: Json): OrderOut[] {
  const seq = num(msg.seq);
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  for (const b of bars) {
    const bar = b as Json;
    const info = bySymbol.get(String(bar.symbol ?? ''));
    if (!info) continue;
    const close = Number(big(bar.c)) / 10 ** info.priceScale;
    if (close > 0) info.closes.push(close);
  }
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const f of fills) {
    if ((f as Json).status === 'filled') filledTrades++;
  }
  const account = (msg.account ?? {}) as Json;
  cash = big(account.cash_quote_units);
  equity = big(account.equity_quote_units);
  positions = new Map();
  const held = Array.isArray(account.positions) ? account.positions : [];
  for (const p of held) {
    const o = p as Json;
    positions.set(String(o.symbol ?? ''), { qty: big(o.qty), cost: big(o.cost_quote_units) });
  }
  for (const info of symbols) {
    const pos = positions.get(info.symbol);
    if (!pos || pos.qty === 0n) {
      info.peakClose = 0;
      info.tookProfit = false;
    } else if (info.peakClose === 0 && info.closes.length > 0) {
      info.peakClose = info.closes[info.closes.length - 1] as number;
    }
  }
  if (seq < warmupBars) return []; // warm-up orders are rejected; just learn
  return decide(seq - warmupBars);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Json;
    if (msg.type === 'hello') {
      onHello(msg);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: num(msg.seq), orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
