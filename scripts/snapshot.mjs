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

export function makeClient({ api, gapMs = 300, retryMs = 1000, retries = 3, log = () => {} }) {
  async function once(p) {
    let res;
    try { res = await fetch(api + p, { headers: { "User-Agent": UA, Accept: "application/json" } }); }
    catch (e) { throw new HttpError(0, "network error: " + (e.cause?.code || e.message)); }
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
  async function get(p, { optional404 = false } = {}) {
    for (let i = 0; ; i++) {
      try { return await once(p); }
      catch (e) {
        if (e.status === 404 && optional404) return null;
        const retryable = e.status === 0 || e.status === 429 || e.status >= 500;
        if (!retryable || i >= retries) throw e;
        const wait = e.retryAfterMs ?? retryMs * 2 ** i;
        log(`retry ${i + 1}/${retries} for ${p} in ${wait} ms (${e.message})`);
        await sleep(wait);
      }
    }
  }
  return { get, sleep: () => sleep(gapMs) };
}

const qs = (o) => { const q = Object.entries(o || {}).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`); return q.length ? "?" + q.join("&") : ""; };

export function parseStats(j) {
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
  }].sort((a, b) => (a.ts < b.ts ? -1 : 1)).slice(-MAX_HOURS);
  const samples = [...keepHours(state.samples), { ts: nowIso, n: sample.n, senders: sample.senders, contracts: sample.contracts }]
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
    e.totalAddresses = last.totalAddresses; e.totalTransactions = last.totalTransactions;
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
      transactions: d.transactions ?? null, avgGasGwei: d.avgGasGwei ?? null, ethPrice: d.ethPrice ?? null, avgUtilizationPct: d.avgUtilizationPct ?? null,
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
  const meta = { updatedAt: nowIso, trackingSince, source: "Blockscout", sampleSize: sample.n, schemaVersion: 1 };
  return { meta, daily, hourly, samples, top };
}

export function validate(prevHourly, snap, sample) {
  if (!(sample.n > 0)) throw new Error("validation: transaction sample is empty");
  const p = prevHourly[prevHourly.length - 1];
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
  retryMs = process.env.SEDOTAN_RETRY_MS !== undefined ? Number(process.env.SEDOTAN_RETRY_MS) : 1000, dry = false, log = console.log } = {}) {
  const nowIso = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z");
  const c = makeClient({ api, gapMs, retryMs, log });
  const state = {
    meta: await readJson(path.join(dataDir, "meta.json"), null), daily: await readJson(path.join(dataDir, "daily.json"), []),
    hourly: await readJson(path.join(dataDir, "hourly.json"), []), samples: await readJson(path.join(dataDir, "samples.json"), []),
  };
  if (![state.daily, state.hourly, state.samples].every(Array.isArray)) throw new Error("existing data files have an unexpected shape");
  const snap = parseStats(await c.get("/stats"));
  const tx = parseTxChart(await c.get("/stats/charts/transactions", { optional404: true }));
  const pr = parsePriceChart(await c.get("/stats/charts/market", { optional404: true }));
  const items = []; let q = "/transactions";
  for (let i = 0; i < pages; i++) {
    const j = await c.get(q);
    if (!j || !Array.isArray(j.items)) throw new Error("/transactions: unexpected response");
    items.push(...j.items);
    if (!j.next_page_params) break;
    q = "/transactions" + qs(j.next_page_params);
    await c.sleep();
  }
  const sample = summarizeSample(items);
  validate(state.hourly, snap, sample);
  const out = update(state, snap, sample, { tx, price: pr }, nowIso);
  const files = { "meta.json": jsonObj(out.meta), "daily.json": jsonArr(out.daily), "hourly.json": jsonArr(out.hourly), "samples.json": jsonArr(out.samples), "top-contracts.json": jsonObj(out.top) };
  if (!dry) {
    await mkdir(dataDir, { recursive: true });
    const tmp = [];
    for (const [f, body] of Object.entries(files)) { const t = path.join(dataDir, f + ".tmp"); await writeFile(t, body); tmp.push([t, path.join(dataDir, f)]); }
    for (const [t, f] of tmp) await rename(t, f);
  }
  log(`ok: ${nowIso} addresses=${snap.totalAddresses} tx=${snap.totalTransactions} sample=${sample.n} pages<=${pages} days=${out.daily.length} hours=${out.hourly.length}`);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run({ dry: process.argv.includes("--dry") }).catch((e) => { console.error("snapshot failed, data files untouched: " + e.message); process.exit(1); });
}
