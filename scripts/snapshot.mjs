#!/usr/bin/env node
// Sedotan hourly snapshot: reads public Blockscout data and keeps Sedotan's own history in data/*.json.
// Node 20+, built-in fetch only, no npm dependencies. Nothing is written unless every check passes.
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const UA = "SedotanSnapshot/1.0 (+https://sedotan.site)";
const MAX_DAYS = 400, MAX_HOURS = 168, PAGES = 20, TOP_N = 10;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// Fallback source: the official public Robinhood Chain mainnet RPC (chain id 4663 = 0x1237), listed as "Default RPC URL" on
// https://docs.robinhood.com/chain/add-network-to-wallet (see also https://docs.robinhood.com/chain/connecting).
const RPC_URL = "https://rpc.mainnet.chain.robinhood.com/", CHAIN_ID = "0x1237";
const RPC_BLOCKS = 30, RPC_MAX_CODE_LOOKUPS = 40, RPC_TIMEOUT_MS = 15000, ARB_INTERNAL_TX = "0x6a"; // Arbitrum system transactions are not user activity

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
};
// gas_prices.average can be a plain number or an object such as { price, ... }
export const gwei = (v) => { const n = num(v); if (n !== null) return n; return v && typeof v === "object" ? num(v.price) : null; };
const r = (n, d) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);
const dayOf = (iso) => iso.slice(0, 10);
const prevDay = (d) => new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const hexN = (h) => (typeof h === "string" && /^0x[0-9a-fA-F]+$/.test(h) ? Number(BigInt(h)) : null);

// Minimal JSON-RPC client. A Cloudflare challenge / 403 is reported once and never retried; only 429, 5xx, timeouts and
// network errors are retried (max `retries`, growing delay, Retry-After honored).
export function makeRpc({ url, gapMs = 300, retryMs = 1000, retries = 3, timeoutMs = RPC_TIMEOUT_MS, log = () => {} }) {
  let id = 0;
  async function once(method, params) {
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": UA },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) { throw new HttpError(0, `RPC ${method}: ` + (e.name === "TimeoutError" ? `timeout after ${timeoutMs} ms` : "network error: " + (e.cause?.code || e.message))); }
    if (!res.ok) {
      const ct = res.headers.get("content-type") || "", cf = res.headers.get("cf-mitigated");
      const e = new HttpError(res.status, `RPC ${method}: HTTP ${res.status}` + (cf || ct.includes("html") ? " (bot challenge: the RPC host refuses this client, not retrying)" : ""));
      e.challenge = !!(cf || ct.includes("html"));
      const ra = Number(res.headers.get("retry-after")); if (Number.isFinite(ra) && ra >= 0) e.retryAfterMs = Math.min(ra, 60) * 1000;
      throw e;
    }
    let j; try { j = await res.json(); } catch { throw new HttpError(res.status, `RPC ${method}: invalid JSON`); }
    if (j && j.error) { const e = new HttpError(j.error.code === -32005 ? 429 : 400, `RPC ${method}: error ${j.error.code} ${j.error.message}`); throw e; }
    if (!j || !("result" in j)) throw new HttpError(res.status, `RPC ${method}: response has no result`);
    return j.result;
  }
  async function call(method, params = []) {
    for (let i = 0; ; i++) {
      try { return await once(method, params); }
      catch (e) {
        const retryable = !e.challenge && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!retryable || i >= retries) throw e;
        const wait = e.retryAfterMs ?? retryMs * 2 ** i;
        log(`retry ${i + 1}/${retries} for ${method} in ${wait} ms (${e.message})`);
        await sleep(wait);
      }
    }
  }
  return { call, sleep: () => sleep(gapMs) };
}

// Exact on-chain values + a sample of the latest `blocks` blocks (full transactions). Everything from the sample is labelled as such.
export async function fetchRpc(rpc, { blocks = RPC_BLOCKS, maxCodeLookups = RPC_MAX_CODE_LOOKUPS, log = () => {} } = {}) {
  const chain = await rpc.call("eth_chainId");
  if (String(chain).toLowerCase() !== CHAIN_ID) throw new Error(`RPC reports chain id ${chain}, expected ${CHAIN_ID} (Robinhood Chain 4663)`);
  await rpc.sleep();
  const head = hexN(await rpc.call("eth_blockNumber"));
  if (head === null || head < blocks) throw new Error("RPC: invalid block number");
  await rpc.sleep();
  const gasWei = await rpc.call("eth_gasPrice"), gw = hexN(gasWei);
  if (gw === null) throw new Error("RPC: invalid gas price");
  const got = [];
  for (let n = head - blocks + 1; n <= head; n++) {
    await rpc.sleep();
    const b = await rpc.call("eth_getBlockByNumber", ["0x" + n.toString(16), true]);
    if (!b || !Array.isArray(b.transactions) || hexN(b.timestamp) === null) throw new Error(`RPC: block ${n} has an unexpected shape`);
    got.push({ number: n, ts: hexN(b.timestamp), txs: b.transactions.filter((t) => t && typeof t.from === "string" && String(t.type).toLowerCase() !== ARB_INTERNAL_TX) });
  }
  const first = got[0], last = got[got.length - 1], span = last.ts - first.ts;
  const senders = new Set(), toCount = new Map(); let n = 0;
  for (const b of got) for (const t of b.txs) {
    n++; senders.add(t.from.toLowerCase());
    if (typeof t.to === "string" && t.to) { const a = t.to.toLowerCase(); toCount.set(a, (toCount.get(a) || 0) + 1); }
  }
  const codeCache = new Map(); let lookups = 0, skipped = 0;
  const ranked = [...toCount.entries()].sort((p, q) => q[1] - p[1] || (p[0] < q[0] ? -1 : 1));
  for (const [a] of ranked) {
    if (lookups >= maxCodeLookups) { skipped++; continue; }
    await rpc.sleep(); lookups++;
    const code = await rpc.call("eth_getCode", [a, "latest"]);
    codeCache.set(a, typeof code === "string" && code !== "0x" && code !== "0x0");
  }
  const contracts = ranked.filter(([a]) => codeCache.get(a)).slice(0, TOP_N).map(([a, c]) => ({ a, name: null, n: c }));
  if (skipped) log(`note: ${skipped} receiving addresses not checked with eth_getCode (limit ${maxCodeLookups})`);
  return {
    blockNumber: head, blockTs: last.ts, gasGwei: gw / 1e9, blockTimeMs: span > 0 ? Math.round((span * 1000) / (got.length - 1)) : null,
    sample: { n, senders: senders.size, contracts, blocks: got.length, windowSec: span, txPerBlock: r(n / got.length, 2), codeLookups: lookups, unchecked: skipped },
  };
}

// Blockscout developer API (https://docs.blockscout.com/devs/blockscout-api-responses-and-routes.md): the key is passed as the
// `apikey` query parameter on https://api.blockscout.com/{chainId}/api/v2/...; replies carry x-credits-remaining / x-ratelimit-* headers.
// The key is only ever added to the request URL here; it is never put into a message, log line or file.
const GATEWAY_API = "https://api.blockscout.com/4663/api/v2", MAX_REQUESTS = 30;
const authHint = (status, p) => ({
  401: `API key rejected (HTTP 401) for ${p}: check the BLOCKSCOUT_API_KEY secret`,
  402: `HTTP 402 for ${p}: credits exhausted, or the plan/chain/endpoint is not allowed for this key`,
  404: `HTTP 404 for ${p}: chain 4663 or this route is not available through the API gateway`,
  429: `HTTP 429 for ${p}: rate limit or free-plan credits exhausted`,
}[status]);
export function makeClient({ api, apiKey = "", maxRequests = Infinity, gapMs = 300, retryMs = 1000, retries = 3, log = () => {} }) {
  const stat = { requests: 0, creditsRemaining: null };
  async function once(p) {
    let res;
    if (stat.requests >= maxRequests) throw new HttpError(0, `request budget of ${maxRequests} per run used up`);
    stat.requests++;
    const url = api + p + (apiKey ? (p.includes("?") ? "&" : "?") + "apikey=" + encodeURIComponent(apiKey) : "");
    try { res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } }); }
    catch (e) { throw new HttpError(0, "network error: " + (e.cause?.code || "fetch failed")); }
    const cr = Number(res.headers.get("x-credits-remaining")); if (res.headers.get("x-credits-remaining") !== null && Number.isFinite(cr)) stat.creditsRemaining = cr;
    if (!res.ok && apiKey && authHint(res.status, p) && !(res.headers.get("content-type") || "").includes("html")) {
      const e = new HttpError(res.status, authHint(res.status, p));
      const ra = Number(res.headers.get("retry-after")); if (Number.isFinite(ra) && ra >= 0) e.retryAfterMs = Math.min(ra, 60) * 1000;
      e.auth = true; throw e;
    }
    if (!res.ok) {
      const ct = res.headers.get("content-type") || "";
      const h = (n) => res.headers.get(n);
      const bits = [h("server") && `server=${h("server")}`, h("cf-mitigated") && `cf-mitigated=${h("cf-mitigated")}`, h("cf-ray") && `cf-ray=${h("cf-ray")}`].filter(Boolean);
      const challenge = ct.includes("html") || h("cf-mitigated");
      const e = new HttpError(res.status, `HTTP ${res.status} for ${p}` + (bits.length ? ` [${bits.join(", ")}]` : "") + (challenge ? " (HTML/bot-challenge response: the API host is refusing automated clients from this network; retrying will not help, the host owner must allow this client)" : ""));
      e.challenge = !!challenge;
      const ra = Number(res.headers.get("retry-after"));
      if (Number.isFinite(ra) && ra >= 0) e.retryAfterMs = Math.min(ra, 60) * 1000;
      throw e;
    }
    try { return await res.json(); } catch { throw new HttpError(res.status, "invalid JSON for " + p); }
  }
  async function get(p, { optional404 = false, probe = false } = {}) {
    for (let i = 0; ; i++) {
      try { return await once(p); }
      catch (e) {
        if (e.status === 404 && optional404 && !e.auth) return null;
        const retryable = (e.status === 0 && !/budget/.test(e.message)) || (e.status === 429 && !probe) || e.status >= 500;
        if (!retryable || i >= retries) throw e;
        const wait = e.retryAfterMs ?? retryMs * 2 ** i;
        log(`retry ${i + 1}/${retries} for ${p} in ${wait} ms (${e.message})`);
        await sleep(wait);
      }
    }
  }
  return { get, sleep: () => sleep(gapMs), stat, left: () => maxRequests - stat.requests };
}

const qs = (o) => { const q = Object.entries(o || {}).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`); return q.length ? "?" + q.join("&") : ""; };

export function parseStats(j) {
  if (j && typeof j === "object" && j.total_addresses === undefined && j.data && typeof j.data === "object") j = j.data; // tolerate a wrapped body
  if (!j || typeof j !== "object") throw new Error("/stats: unexpected response");
  const s = {
    totalAddresses: num(j.total_addresses), totalTransactions: num(j.total_transactions), totalBlocks: num(j.total_blocks),
    gasGwei: gwei(j.gas_prices && j.gas_prices.average), ethPrice: num(j.coin_price), utilizationPct: num(j.network_utilization_percentage),
    blockTimeMs: num(j.average_block_time), transactionsToday: num(j.transactions_today),
  };
  for (const k of ["totalAddresses", "totalTransactions"]) if (s[k] === null || s[k] < 0) throw new Error(`/stats: ${k} missing or invalid`);
  if (s.ethPrice !== null && !(s.ethPrice > 0)) s.ethPrice = null;
  if (s.gasGwei !== null && s.gasGwei < 0) s.gasGwei = null;
  if (s.utilizationPct !== null && (s.utilizationPct < 0 || s.utilizationPct > 100)) s.utilizationPct = null;
  if (s.blockTimeMs !== null && s.blockTimeMs <= 0) s.blockTimeMs = null;
  if (s.transactionsToday !== null && s.transactionsToday < 0) s.transactionsToday = null;
  return s;
}
const chartRows = (j, pick) => {
  const a = j && Array.isArray(j.chart_data) ? j.chart_data : [];
  const out = [];
  for (const x of a) { if (!x || typeof x.date !== "string" || !DAY.test(x.date)) continue; const v = pick(x); if (v !== null && v >= 0) out.push([x.date, v]); }
  return out;
};
export const parseTxChart = (j) => chartRows(j, (x) => num(x.transactions_count ?? x.tx_count ?? x.value));
export const parsePriceChart = (j) => chartRows(j, (x) => { const v = num(x.closing_price ?? x.price); return v !== null && v > 0 ? v : null; });

export function summarizeSample(items) {
  const senders = new Set(), con = new Map(); let n = 0;
  for (const x of items) {
    const f = x && x.from && typeof x.from.hash === "string" ? x.from.hash.toLowerCase() : "";
    if (!f) continue;
    n++; senders.add(f);
    const to = x.to;
    if (to && to.is_contract === true && typeof to.hash === "string" && to.hash) {
      const a = to.hash.toLowerCase(), c = con.get(a) || { a, n: 0, name: null };
      c.n++; if (!c.name && typeof to.name === "string" && to.name) c.name = to.name; con.set(a, c);
    }
  }
  const contracts = [...con.values()].sort((p, q) => q.n - p.n || (p.a < q.a ? -1 : 1)).slice(0, TOP_N);
  return { n, senders: senders.size, contracts };
}

export function update(state, snap, sample, charts, nowIso) {
  const hourKey = nowIso.slice(0, 13), today = dayOf(nowIso);
  const keepHours = (arr) => arr.filter((x) => x.ts.slice(0, 13) !== hourKey);
  const hourly = [...keepHours(state.hourly), {
    ts: nowIso, totalAddresses: snap.totalAddresses, totalTransactions: snap.totalTransactions,
    gasGwei: r(snap.gasGwei, 4), ethPrice: r(snap.ethPrice, 4), utilizationPct: r(snap.utilizationPct, 2), blockTimeMs: r(snap.blockTimeMs, 0),
    ...(snap.source === "rpc" ? { source: "rpc", blockNumber: snap.blockNumber, blockTs: snap.blockTs, blocksPerHour: snap.blocksPerHour ?? null } : {}),
  }].sort((a, b) => (a.ts < b.ts ? -1 : 1)).slice(-MAX_HOURS);
  const samples = [...keepHours(state.samples), { ts: nowIso, n: sample.n, senders: sample.senders, contracts: sample.contracts,
    ...(snap.source === "rpc" ? { source: "rpc", blocks: sample.blocks, windowSec: sample.windowSec, txPerBlock: sample.txPerBlock } : {}) }]
    .sort((a, b) => (a.ts < b.ts ? -1 : 1)).slice(-MAX_HOURS);

  const trackingSince = (state.meta && DAY.test(state.meta.trackingSince || "")) ? state.meta.trackingSince : today;
  const days = new Map(state.daily.map((d) => [d.date, { ...d }]));
  const ensure = (d) => { if (!days.has(d)) days.set(d, { date: d }); return days.get(d); };
  for (const [d, v] of charts.tx || []) ensure(d).transactions = v;
  for (const [d, v] of charts.price || []) { const e = ensure(d); if (!(e.snapshots > 0)) e.ethPrice = r(v, 4); }
  const byDay = new Map();
  for (const h of hourly) { const d = dayOf(h.ts); (byDay.get(d) || byDay.set(d, []).get(d)).push(h); }
  for (const [d, hs] of byDay) {
    const e = ensure(d);
    if (e.snapshots >= hs.length) continue; // never replace a day with fewer snapshots than we already summarized
    const mean = (k, dg) => { const v = hs.map((h) => h[k]).filter((x) => x !== null && x !== undefined); return v.length ? r(v.reduce((a, b) => a + b, 0) / v.length, dg) : null; };
    const last = hs[hs.length - 1], lastPrice = [...hs].reverse().map((h) => h.ethPrice).find((x) => x !== null && x !== undefined);
    const lastNN = (k) => { const h = [...hs].reverse().find((x) => x[k] !== null && x[k] !== undefined); return h ? h[k] : null; };
    e.totalAddresses = lastNN("totalAddresses"); e.totalTransactions = lastNN("totalTransactions");
    e.blockHeight = lastNN("blockNumber"); e.avgBlocksPerHour = mean("blocksPerHour", 0);
    e.avgGasGwei = mean("gasGwei", 4); e.avgUtilizationPct = mean("utilizationPct", 2);
    if (lastPrice !== undefined) e.ethPrice = lastPrice;
    e.snapshots = hs.length;
  }
  if (snap.transactionsToday !== null && (days.get(today)?.transactions ?? null) === null) ensure(today).transactions = snap.transactionsToday;

  const sorted = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-MAX_DAYS);
  const idx = new Map(sorted.map((d) => [d.date, d]));
  const daily = sorted.map((d) => {
    const p = idx.get(prevDay(d.date));
    const na = d.totalAddresses != null && p && p.totalAddresses != null && d.totalAddresses >= p.totalAddresses ? d.totalAddresses - p.totalAddresses : null;
    const o = {
      date: d.date, totalAddresses: d.totalAddresses ?? null, newAddresses: na, totalTransactions: d.totalTransactions ?? null,
      transactions: d.transactions ?? null, blockHeight: d.blockHeight ?? null, avgBlocksPerHour: d.avgBlocksPerHour ?? null, avgGasGwei: d.avgGasGwei ?? null, ethPrice: d.ethPrice ?? null, avgUtilizationPct: d.avgUtilizationPct ?? null,
    };
    if (d.snapshots) o.snapshots = d.snapshots;
    if (d.date === today || d.date === trackingSince) o.partial = true;
    return o;
  });

  const cutoff = Date.parse(nowIso) - MAX_HOURS * 3600e3, agg = new Map(); let total = 0, used = 0;
  for (const s of samples) {
    if (Date.parse(s.ts) < cutoff) continue;
    used++; total += s.n;
    for (const c of s.contracts) { const e = agg.get(c.a) || { address: c.a, name: null, sampledTx: 0 }; e.sampledTx += c.n; if (c.name) e.name = c.name; agg.set(c.a, e); }
  }
  const contracts = [...agg.values()].sort((a, b) => b.sampledTx - a.sampledTx || (a.address < b.address ? -1 : 1)).slice(0, TOP_N)
    .map((c) => ({ ...c, sharePct: total ? r((c.sampledTx / total) * 100, 1) : null }));
  const top = { updatedAt: nowIso, windowHours: MAX_HOURS, isSample: true, snapshots: used, totalSample: total, contracts };
  const meta = { updatedAt: nowIso, trackingSince, source: snap.source === "rpc" ? "Robinhood Chain public RPC" : snap.sourceName || "Blockscout", sampleSize: sample.n, ...(snap.source === "rpc" ? { sampleBlocks: sample.blocks, sampleWindowSec: sample.windowSec } : {}), schemaVersion: 1 };
  return { meta, daily, hourly, samples, top };
}

export function validate(prevHourly, snap, sample) {
  const p = prevHourly[prevHourly.length - 1];
  if (snap.source === "rpc") {
    // A quiet chain can legitimately have no user transactions in a short window, but the blocks themselves must have been read.
    if (!(sample.blocks >= Math.floor(RPC_BLOCKS * 0.8))) throw new Error(`validation: only ${sample.blocks} blocks were read`);
    if (!(snap.gasGwei >= 0) || !Number.isFinite(snap.gasGwei)) throw new Error("validation: gas price invalid");
    const pb = [...prevHourly].reverse().find((x) => typeof x.blockNumber === "number");
    if (pb && snap.blockNumber < pb.blockNumber) throw new Error(`validation: block height went backwards (${pb.blockNumber} -> ${snap.blockNumber})`);
    return;
  }
  if (!(sample.n > 0)) throw new Error("validation: transaction sample is empty");
  if (p) for (const k of ["totalAddresses", "totalTransactions"]) if (typeof p[k] === "number" && p[k] > 0 && snap[k] < p[k] * 0.95)
    throw new Error(`validation: ${k} dropped from ${p[k]} to ${snap[k]} (more than 5%), refusing to write`);
}

const jsonArr = (a) => (a.length ? "[\n" + a.map((x) => JSON.stringify(x)).join(",\n") + "\n]\n" : "[]\n");
const jsonObj = (o) => JSON.stringify(o, null, 2) + "\n";
async function readJson(f, fallback) {
  try { return JSON.parse(await readFile(f, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw new Error(`cannot read ${f}: ${e.message}`); }
}

export async function run({ api = process.env.SEDOTAN_API || "https://robinhoodchain.blockscout.com/api/v2", dataDir = process.env.SEDOTAN_DATA_DIR || path.join(HERE, "..", "data"),
  now = new Date(), pages = Number(process.env.SEDOTAN_PAGES) || PAGES, gapMs = process.env.SEDOTAN_GAP_MS !== undefined ? Number(process.env.SEDOTAN_GAP_MS) : 300,
  retryMs = process.env.SEDOTAN_RETRY_MS !== undefined ? Number(process.env.SEDOTAN_RETRY_MS) : 1000, rpcUrl = process.env.SEDOTAN_RPC || RPC_URL, apiKey = (process.env.BLOCKSCOUT_API_KEY || "").trim(), gatewayApi = process.env.SEDOTAN_GATEWAY || GATEWAY_API,
  maxRequests = MAX_REQUESTS, dry = false, log: log0 = console.log } = {}) {
  const redact = (m) => (apiKey ? String(m).split(apiKey).join("***").split(encodeURIComponent(apiKey)).join("***") : String(m));
  const log = (m) => log0(redact(m));
  const nowIso = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
  let c = makeClient({ api, gapMs, retryMs, log });
  const state = {
    meta: await readJson(path.join(dataDir, "meta.json"), null), daily: await readJson(path.join(dataDir, "daily.json"), []),
    hourly: await readJson(path.join(dataDir, "hourly.json"), []), samples: await readJson(path.join(dataDir, "samples.json"), []),
  };
  if (![state.daily, state.hourly, state.samples].every(Array.isArray)) throw new Error("existing data files have an unexpected shape");
  // One light probe of Blockscout. If the host answers with a challenge / 403 we do NOT try again and do not work around it:
  // we use the official public RPC instead.
  // Source order: (a) Blockscout developer API with key, (b) public Blockscout host without key, (c) official public RPC.
  // Each source gets exactly one light probe (/stats). A refusal (bad key, 402/429, chain unsupported, 403/challenge) is logged and
  // the next source is tried; nothing is written until a source has delivered a complete, valid snapshot.
  let statsJson = null, sourceName = null;
  const fall = (e) => e.challenge || e.auth || e.status === 403 || e.status === 404;
  if (apiKey) {
    const g = makeClient({ api: gatewayApi, apiKey, maxRequests, gapMs, retryMs, retries: 2, log });
    try { const j = await g.get("/stats", { probe: true }); parseStats(j); statsJson = j; c = g; sourceName = "Blockscout API (api.blockscout.com, chain 4663)"; }
    catch (e) {
      if (!(fall(e) || /^\/stats:/.test(e.message))) throw e;
      log(`Blockscout API gateway unusable: ${e.message}; trying the public Blockscout host`);
    }
  } else log("BLOCKSCOUT_API_KEY not set; skipping the Blockscout API gateway");
  if (!statsJson) {
    try { if (apiKey) await c.sleep(); statsJson = await c.get("/stats"); sourceName = "Blockscout"; }
    catch (e) {
      if (!(e.challenge || e.status === 403)) throw e;
      log(`Blockscout is not available to this client (${e.message}); falling back to the official public RPC`);
    }
  }
  let snap, sample, charts = {};
  if (statsJson) {
    snap = parseStats(statsJson); snap.sourceName = sourceName;
    await c.sleep();
    charts = { tx: parseTxChart(await c.get("/stats/charts/transactions", { optional404: true })) }; await c.sleep();
    charts.price = parsePriceChart(await c.get("/stats/charts/market", { optional404: true }));
    const items = []; let q = "/transactions";
    for (let i = 0; i < pages; i++) {
      await c.sleep();
      if (i > 0 && c.left() <= 0) { log("request budget reached, stopping the transaction sample early"); break; }
      const j = await c.get(q);
      if (!j || !Array.isArray(j.items)) throw new Error("/transactions: unexpected response");
      items.push(...j.items);
      if (!j.next_page_params) break;
      q = "/transactions" + qs(j.next_page_params);
    }
    sample = summarizeSample(items);
  } else {
    const f = await fetchRpc(makeRpc({ url: rpcUrl, gapMs, retryMs, log }), { log });
    const pb = [...state.hourly].reverse().find((x) => x.source === "rpc" && typeof x.blockNumber === "number" && typeof x.blockTs === "number");
    const dt = pb ? f.blockTs - pb.blockTs : 0;
    snap = { source: "rpc", totalAddresses: null, totalTransactions: null, gasGwei: f.gasGwei, ethPrice: null, utilizationPct: null, blockTimeMs: f.blockTimeMs, transactionsToday: null,
      blockNumber: f.blockNumber, blockTs: f.blockTs, blocksPerHour: pb && dt >= 600 && dt <= 6 * 3600 && f.blockNumber > pb.blockNumber ? Math.round(((f.blockNumber - pb.blockNumber) * 3600) / dt) : null };
    sample = f.sample;
  }
  validate(state.hourly, snap, sample);
  const out = update(state, snap, sample, charts, nowIso);
  const files = { "meta.json": jsonObj(out.meta), "daily.json": jsonArr(out.daily), "hourly.json": jsonArr(out.hourly), "samples.json": jsonArr(out.samples), "top-contracts.json": jsonObj(out.top) };
  if (!dry) {
    await mkdir(dataDir, { recursive: true });
    const tmp = [];
    for (const [f, body] of Object.entries(files)) { const t = path.join(dataDir, f + ".tmp"); await writeFile(t, body); tmp.push([t, path.join(dataDir, f)]); }
    for (const [t, f] of tmp) await rename(t, f);
  }
  log(snap.source === "rpc"
    ? `ok (RPC): ${nowIso} block=${snap.blockNumber} gas=${r(snap.gasGwei, 4)} Gwei sample=${sample.n} tx in ${sample.blocks} blocks days=${out.daily.length} hours=${out.hourly.length}`
    : `ok (${snap.sourceName}): requests=${c.stat.requests}${c.stat.creditsRemaining !== null ? ` credits_remaining=${c.stat.creditsRemaining}` : ""} ${nowIso} addresses=${snap.totalAddresses} tx=${snap.totalTransactions} sample=${sample.n} pages<=${pages} days=${out.daily.length} hours=${out.hourly.length}`);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = (process.env.BLOCKSCOUT_API_KEY || "").trim();
  run({ dry: process.argv.includes("--dry") }).catch((e) => { console.error("snapshot failed, data files untouched: " + (key ? String(e.message).split(key).join("***") : e.message)); process.exit(1); });
}
