#!/usr/bin/env node
// Ember Momentum — live crypto spot bot for predicted.gg (paper trading).
//
// Race context (predicted-crypto-race-01): 24h window scored by MPPM with
// gamma=10 over two 12h splits. That variance penalty is brutal, so this bot
// is deliberately boring: long-only spot on BTC/ETH/SOL, at most ~12% of
// equity per asset and ~30% deployed in total, tight stop-loss, modest
// take-profit, and long flat periods when the trend filter says no.
// Liquidation scores -100, so there is no leverage anywhere in this file.
//
// predicted.gg serves no quotes, so prices/klines come from Binance public
// REST with a Coinbase Exchange fallback. Orders go to predicted.gg tagged
// client_order_id = mf1.<commit8>.<n> with a persistent counter.
//
// Modes:
//   node bot.mjs              live loop (needs CT_API_KEY and COMMIT8)
//   node bot.mjs --once       one decision cycle, then exit
//   node bot.mjs --dry-run    live quotes, simulated account, zero orders
//   node bot.mjs --flatten    market-sell every open crypto position
//   node bot.mjs --scalp      add tiny neutral-market round-trips (fill count)
//
// Env: CT_API_KEY (Bearer key, never logged), COMMIT8 (first 8 hex of the
// submitted commit), API_BASE (default https://api.predicted.gg),
// RACE_END_ISO (default 2026-12-23T12:00:00Z), INTERVAL_SEC (default 60),
// SCALP_MAX (default 6 round-trips), STATE_FILE (default ./.state.json).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ARGS = new Set(process.argv.slice(2));
const DRY = ARGS.has("--dry-run");
const ONCE = ARGS.has("--once") || ARGS.has("--flatten");
const FLATTEN = ARGS.has("--flatten");
const SCALP = ARGS.has("--scalp");
const API_BASE = (process.env.API_BASE ?? "https://api.predicted.gg").replace(/\/$/, "");
const API_KEY = process.env.CT_API_KEY ?? "";
const COMMIT8 = (process.env.COMMIT8 ?? "").toLowerCase();
const INTERVAL_MS = Math.max(15, Number(process.env.INTERVAL_SEC ?? 60)) * 1000;
const RACE_END = Date.parse(process.env.RACE_END_ISO ?? "2026-12-23T12:00:00Z");
const STATE_FILE = process.env.STATE_FILE ?? join(HERE, ".state.json");
const SCALP_MAX = Math.max(0, Number(process.env.SCALP_MAX ?? 6));

// --- strategy constants (variance first, return second) -------------------
const ASSETS = [
  { symbol: "BTC-USD", binance: "BTCUSDT", coinbase: "BTC-USD", qtyDp: 6 },
  { symbol: "ETH-USD", binance: "ETHUSDT", coinbase: "ETH-USD", qtyDp: 5 },
  { symbol: "SOL-USD", binance: "SOLUSDT", coinbase: "SOL-USD", qtyDp: 3 },
];
const MAX_PER_ASSET = 0.12; // fraction of equity in one asset
const MAX_DEPLOYED = 0.3; // fraction of equity across all assets
const STOP_LOSS = -0.008; // -0.8% from entry
const TAKE_PROFIT = 0.012; // +1.2% from entry
const TRAIL_ARM = 0.006; // trailing exit arms after +0.6%
const TRAIL_GIVEBACK = 0.005; // exit if price falls 0.5% below the peak
const COOLDOWN_MS = 15 * 60 * 1000; // sit out 15m after any exit
const MAX_ORDERS_PER_HOUR = 12;
const MIN_NOTIONAL = 50; // USD; below this a trade is noise
const SCALP_NOTIONAL = 200; // tiny round-trips, only to reach the fill gate
const NO_ENTRY_BEFORE_END_MS = 30 * 60 * 1000;
const FLATTEN_BEFORE_END_MS = 10 * 60 * 1000;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtQty = (qty, dp) => qty.toFixed(dp).replace(/\.?0+$/, "") || "0";

// --- persistent state: order counter, cooldowns, peaks, scalp book --------
function loadState() {
  const blank = { counter: 0, cooldownUntil: {}, peak: {}, entry: {}, orderTimes: [], scalp: null, scalpDone: 0 };
  if (!existsSync(STATE_FILE)) return blank;
  try {
    return { ...blank, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
  } catch {
    log("state file unreadable, starting fresh (counter reset risk noted)");
    return blank;
  }
}
const state = loadState();
function saveState() {
  if (DRY) return; // previews must never burn live order-counter values
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE); // atomic-ish: never leave a half-written counter
}

// --- HTTP with timeout + one 429-aware retry ------------------------------
async function httpJson(url, opts = {}, attempt = 0) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  let res;
  try {
    res = await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
  if (res.status === 429 && attempt < 2) {
    const wait = Math.min(60, Number(res.headers.get("retry-after") ?? 5) || 5);
    log(`429 from ${new URL(url).host}, backing off ${wait}s`);
    await sleep(wait * 1000);
    return httpJson(url, opts, attempt + 1);
  }
  if (!res.ok) throw new Error(`${opts.method ?? "GET"} ${url} -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

// --- predicted.gg account / positions / orders ----------------------------
const authHeaders = () => ({ Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" });

function pickNumber(obj, keys) {
  for (const k of keys) {
    const v = Number(obj?.[k]);
    if (Number.isFinite(v) && v !== 0) return v;
  }
  return NaN;
}

async function fetchAccount() {
  if (DRY && !API_KEY) return { equity: 100_000, cash: 100_000, simulated: true };
  const acct = await httpJson(`${API_BASE}/v1/account`, { headers: authHeaders() });
  const inner = acct?.account ?? acct;
  const equity = pickNumber(inner, ["equity", "portfolio_value", "net_liquidation", "balance", "cash"]);
  const cash = pickNumber(inner, ["cash", "buying_power", "available_balance"]);
  if (!Number.isFinite(equity)) throw new Error(`cannot read equity from account: ${JSON.stringify(inner).slice(0, 200)}`);
  return { equity, cash: Number.isFinite(cash) ? cash : equity, simulated: false };
}

async function fetchPositions() {
  if (DRY && !API_KEY) return new Map();
  const raw = await httpJson(`${API_BASE}/v1/positions`, { headers: authHeaders() });
  const list = Array.isArray(raw) ? raw : raw?.positions ?? [];
  const out = new Map();
  for (const p of list) {
    const symbol = p.symbol ?? p.instrument ?? p.ticker;
    const qty = pickNumber(p, ["qty", "quantity", "shares", "amount"]);
    if (!symbol || !Number.isFinite(qty) || qty === 0) continue;
    out.set(symbol, {
      symbol,
      qty,
      entry: pickNumber(p, ["avg_entry_price", "entry_price", "average_price", "cost_basis_price"]),
      assetClass: p.asset_class ?? "crypto",
    });
  }
  return out;
}

function ordersThisHour() {
  const cutoff = Date.now() - 3_600_000;
  state.orderTimes = state.orderTimes.filter((t) => t > cutoff);
  return state.orderTimes.length;
}

// Place one tagged market order. The counter is persisted BEFORE sending so
// a crash can never reuse a client_order_id; a network retry reuses the same
// id, which makes the retry idempotent on the venue side.
async function placeOrder(symbol, side, qtyStr, why) {
  if (ordersThisHour() >= MAX_ORDERS_PER_HOUR) {
    log(`order cap ${MAX_ORDERS_PER_HOUR}/h reached, skipping ${side} ${symbol} (${why})`);
    return null;
  }
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  state.orderTimes.push(Date.now());
  saveState();
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "crypto",
    side,
    qty: qtyStr,
    type: "market",
    time_in_force: "gtc",
  };
  if (DRY) {
    log(`[dry-run] would ${side} ${qtyStr} ${symbol} id=${clientOrderId} (${why})`);
    return { dryRun: true, client_order_id: clientOrderId };
  }
  try {
    const receipt = await httpJson(`${API_BASE}/v1/orders`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
    log(`order ${side} ${qtyStr} ${symbol} id=${clientOrderId} (${why}) -> ${JSON.stringify(receipt).slice(0, 240)}`);
    return receipt;
  } catch (err) {
    // One retry with the SAME client_order_id: if the first attempt actually
    // landed, the venue can dedupe instead of double-filling us.
    log(`order ${clientOrderId} failed (${err.message}); retrying once with same id`);
    await sleep(2000);
    const receipt = await httpJson(`${API_BASE}/v1/orders`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
    log(`order ${side} ${qtyStr} ${symbol} id=${clientOrderId} retry -> ${JSON.stringify(receipt).slice(0, 240)}`);
    return receipt;
  }
}

// --- external price feed (Binance, Coinbase fallback) ---------------------
let binanceDownUntil = 0; // geo-blocks (HTTP 451) don't heal in one cycle
async function fetchCloses(asset, interval, limit) {
  try {
    if (Date.now() < binanceDownUntil) throw new Error("Binance feed cooling down");
    const rows = await httpJson(
      `https://api.binance.com/api/v3/klines?symbol=${asset.binance}&interval=${interval}&limit=${limit}`,
    );
    const closes = rows.map((r) => Number(r[4])).filter(Number.isFinite);
    if (closes.length >= 25) return closes;
    throw new Error("short kline series");
  } catch (err) {
    if (!/cooling down/.test(err.message)) {
      binanceDownUntil = Date.now() + 10 * 60 * 1000;
      log(`Binance feed unavailable (${err.message.slice(0, 90)}); Coinbase fallback for 10m`);
    }
    const gran = interval === "5m" ? 300 : 60;
    const rows = await httpJson(
      `https://api.exchange.coinbase.com/products/${asset.coinbase}/candles?granularity=${gran}`,
    );
    // Coinbase returns newest first: [time, low, high, open, close, volume]
    const closes = rows.slice(0, limit).map((r) => Number(r[4])).filter(Number.isFinite).reverse();
    if (closes.length < 25) throw new Error(`no usable feed for ${asset.symbol}: ${err.message}`);
    return closes;
  }
}

// --- indicators ------------------------------------------------------------
function emaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}
const last = (a) => a[a.length - 1];

function rsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gain = 0, loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function analyse(closes5, closes1) {
  const ema9 = emaSeries(closes5, 9);
  const ema21 = emaSeries(closes5, 21);
  const ema9_1m = emaSeries(closes1, 9);
  const ema21_1m = emaSeries(closes1, 21);
  const price = last(closes5);
  const mom5 = price / closes5[closes5.length - 6] - 1; // ~25 minutes
  return {
    price,
    ema9: last(ema9),
    ema21: last(ema21),
    trendUp: last(ema9) > last(ema21) && price > last(ema21),
    crossedDown: last(ema9) < last(ema21) && ema9[ema9.length - 2] >= ema21[ema21.length - 2],
    fastOk: last(ema9_1m) >= last(ema21_1m) || price / closes1[closes1.length - 6] - 1 > -0.0005,
    rsi: rsi(closes5),
    mom5,
  };
}

// --- one decision cycle -----------------------------------------------------
async function cycle() {
  const now = Date.now();
  const account = await fetchAccount();
  const positions = await fetchPositions();
  log(`equity=$${account.equity.toFixed(2)} cash=$${account.cash.toFixed(2)}${account.simulated ? " (simulated)" : ""} positions=${positions.size} orders/h=${ordersThisHour()}`);

  const market = new Map();
  for (const asset of ASSETS) {
    const [c5, c1] = await Promise.all([fetchCloses(asset, "5m", 60), fetchCloses(asset, "1m", 60)]);
    const a = analyse(c5, c1);
    market.set(asset.symbol, a);
    log(`${asset.symbol} px=${a.price} ema9=${a.ema9.toFixed(2)} ema21=${a.ema21.toFixed(2)} rsi=${a.rsi.toFixed(1)} mom25m=${(a.mom5 * 100).toFixed(3)}% trend=${a.trendUp ? "up" : "flat/down"}`);
  }

  // Session-end guard: never carry risk into the scoring boundary.
  const flattening = FLATTEN || now >= RACE_END - FLATTEN_BEFORE_END_MS;
  if (flattening && positions.size > 0) {
    log(FLATTEN ? "flatten mode: selling everything" : "race end near: flattening");
    for (const pos of positions.values()) {
      if (pos.assetClass !== "crypto" || pos.qty <= 0) continue;
      const asset = ASSETS.find((a) => a.symbol === pos.symbol) ?? { qtyDp: 6 };
      await placeOrder(pos.symbol, "sell", fmtQty(pos.qty, asset.qtyDp), "flatten");
      delete state.peak[pos.symbol];
      delete state.entry[pos.symbol];
    }
    state.scalp = null;
    saveState();
    return;
  }

  // Exits first: protect capital before looking for new entries.
  let deployed = 0;
  for (const asset of ASSETS) {
    const pos = positions.get(asset.symbol);
    const a = market.get(asset.symbol);
    if (!pos || pos.qty <= 0) continue;
    deployed += pos.qty * a.price;
    const entry = Number.isFinite(pos.entry) ? pos.entry : state.entry[asset.symbol] ?? a.price;
    const pnl = a.price / entry - 1;
    state.peak[asset.symbol] = Math.max(state.peak[asset.symbol] ?? a.price, a.price);
    const peakPnl = state.peak[asset.symbol] / entry - 1;
    log(`${asset.symbol} holding qty=${pos.qty} entry=${entry} pnl=${(pnl * 100).toFixed(3)}% peak=${(peakPnl * 100).toFixed(3)}%`);
    let reason = null;
    if (pnl <= STOP_LOSS) reason = `stop-loss ${(pnl * 100).toFixed(2)}%`;
    else if (pnl >= TAKE_PROFIT) reason = `take-profit ${(pnl * 100).toFixed(2)}%`;
    else if (peakPnl >= TRAIL_ARM && a.price <= state.peak[asset.symbol] * (1 - TRAIL_GIVEBACK)) reason = "trailing exit";
    else if (a.crossedDown || (!a.trendUp && pnl < 0)) reason = "EMA trend flip";
    if (reason) {
      await placeOrder(asset.symbol, "sell", fmtQty(pos.qty, asset.qtyDp), reason);
      state.cooldownUntil[asset.symbol] = now + COOLDOWN_MS;
      delete state.peak[asset.symbol];
      delete state.entry[asset.symbol];
      if (state.scalp?.symbol === asset.symbol) { state.scalp = null; state.scalpDone += 1; }
      deployed -= pos.qty * a.price;
      saveState();
    }
  }

  // Scalp bookkeeping: close an open scalp leg before opening anything new.
  if (SCALP && state.scalp) {
    const a = market.get(state.scalp.symbol);
    const pos = positions.get(state.scalp.symbol);
    const ageMs = now - state.scalp.at;
    const pnl = a.price / state.scalp.entry - 1;
    if (pos && pos.qty > 0 && (ageMs >= 60_000 || pnl >= 0.0015 || pnl <= -0.003)) {
      const asset = ASSETS.find((x) => x.symbol === state.scalp.symbol);
      await placeOrder(state.scalp.symbol, "sell", fmtQty(Math.min(pos.qty, state.scalp.qty), asset.qtyDp), `scalp exit pnl=${(pnl * 100).toFixed(3)}%`);
      state.scalp = null;
      state.scalpDone += 1;
      saveState();
      return; // one scalp action per cycle keeps order flow calm
    }
    if (!pos) { state.scalp = null; saveState(); }
  }

  // Entries: trend + momentum filter, both timeframes agreeing, not overbought.
  const entriesOpen = now < RACE_END - NO_ENTRY_BEFORE_END_MS;
  if (!entriesOpen) log("inside final 30m: no new entries");
  let entered = false;
  if (entriesOpen) {
    for (const asset of ASSETS) {
      const a = market.get(asset.symbol);
      if (positions.has(asset.symbol)) continue;
      if ((state.cooldownUntil[asset.symbol] ?? 0) > now) { log(`${asset.symbol} in cooldown`); continue; }
      const signal = a.trendUp && a.fastOk && a.rsi >= 45 && a.rsi <= 72 && a.mom5 > 0;
      if (!signal) continue;
      const budget = Math.min(
        account.equity * MAX_PER_ASSET,
        account.equity * MAX_DEPLOYED - deployed,
        account.cash * 0.95,
      );
      if (budget < MIN_NOTIONAL) { log(`${asset.symbol} signal but budget $${budget.toFixed(2)} too small`); continue; }
      const qty = budget / a.price;
      await placeOrder(asset.symbol, "buy", fmtQty(qty, asset.qtyDp), `EMA9>21 rsi=${a.rsi.toFixed(1)} mom=${(a.mom5 * 100).toFixed(2)}%`);
      state.entry[asset.symbol] = a.price;
      state.peak[asset.symbol] = a.price;
      deployed += budget;
      entered = true;
      saveState();
    }
  }

  // Scalp entry: only when the real strategy is flat and the market is
  // neutral-to-positive, so fill-count round-trips cost as little as possible.
  if (SCALP && entriesOpen && !entered && !state.scalp && positions.size === 0 && state.scalpDone < SCALP_MAX) {
    const candidate = ASSETS
      .map((asset) => ({ asset, a: market.get(asset.symbol) }))
      .filter(({ a }) => a.rsi >= 40 && a.rsi <= 65 && a.mom5 >= -0.001)
      .sort((x, y) => y.a.mom5 - x.a.mom5)[0];
    if (candidate && (state.cooldownUntil[candidate.asset.symbol] ?? 0) <= now) {
      const qty = SCALP_NOTIONAL / candidate.a.price;
      await placeOrder(candidate.asset.symbol, "buy", fmtQty(qty, candidate.asset.qtyDp), `scalp entry ${state.scalpDone + 1}/${SCALP_MAX}`);
      state.scalp = { symbol: candidate.asset.symbol, qty, entry: candidate.a.price, at: now };
      saveState();
    } else {
      log("scalp: no neutral-positive candidate this cycle");
    }
  }
}

async function main() {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    if (DRY) log("warning: COMMIT8 unset/invalid, dry-run ids will use it verbatim");
    else throw new Error("COMMIT8 env must be the first 8 hex chars of the submitted commit");
  }
  if (!DRY && !API_KEY) throw new Error("CT_API_KEY env is required for live mode (use --dry-run to preview)");
  log(`Ember Momentum start mode=${DRY ? "dry-run" : "live"}${FLATTEN ? "+flatten" : ""}${SCALP ? "+scalp" : ""} api=${API_BASE} raceEnd=${new Date(RACE_END).toISOString()}`);
  do {
    try {
      await cycle();
    } catch (err) {
      log(`cycle error (continuing): ${err.message}`);
      if (ONCE) process.exitCode = 1;
    }
    if (!ONCE) await sleep(INTERVAL_MS);
  } while (!ONCE);
}

main().catch((err) => {
  console.error("fatal:", err.message);
  process.exit(1);
});
