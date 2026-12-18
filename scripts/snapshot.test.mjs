// Run with: node --test scripts/
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { run, parseStats, gwei, summarizeSample } from "./snapshot.mjs";

const A = (n) => "0x" + n.toString(16).padStart(40, "0");
const open = new Set();
test.afterEach(() => { for (const c of open) c(); open.clear(); });
function mockApi(opts = {}) {
  const st = { calls: [], stats: { total_addresses: "1000", total_transactions: "50000", total_blocks: "900", coin_price: "3000.5", average_block_time: 250, network_utilization_percentage: 4.2, transactions_today: "123", gas_prices: { average: { price: 0.012 } } }, fail: null, ...opts };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"), p = u.pathname.replace(/^\/api\/v2/, "");
    st.calls.push(req.url);
    const send = (code, body, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
    if (st.fail && st.fail(p, st, u, send)) return;
    if (p === "/stats") return send(200, st.stats);
    if (p === "/stats/charts/transactions") return send(200, { chart_data: [{ date: "2026-12-16", transactions_count: "100" }, { date: "2026-12-17", transactions_count: 200 }, { date: "bad", transactions_count: 1 }] });
    if (p === "/stats/charts/market") return send(st.noMarket ? 404 : 200, st.noMarket ? { message: "Not found" } : { chart_data: [{ date: "2026-12-16", closing_price: "2900" }, { date: "2026-12-17", closing_price: "2950.5" }] });
    if (p === "/transactions") {
      const page = Number(u.searchParams.get("page") || 1), per = 50;
      const items = Array.from({ length: per }, (_, i) => ({ hash: "0x" + i, from: { hash: A((i % 7) + 1).toUpperCase().replace("0X", "0x") }, to: i % 2 ? { hash: A(100 + (i % 3)), is_contract: true, name: i % 3 === 0 ? "Router" : null } : { hash: A(500), is_contract: false } }));
      return send(200, { items, next_page_params: page < (st.pages || 3) ? { page: page + 1, items_count: per } : null });
    }
    send(404, { message: "Not found" });
  });
  open.add(() => { srv.closeAllConnections(); srv.close(); });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ st, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }), api: `http://127.0.0.1:${srv.address().port}/api/v2` })));
}
const opts = (m, dir, now) => ({ api: m.api, dataDir: dir, now: new Date(now), gapMs: 0, retryMs: 1, log: () => {} });
const read = async (d, f) => JSON.parse(await readFile(path.join(d, f), "utf8"));

test("success path writes all files with the documented schema", async () => {
  const m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run(opts(m, d, "2026-12-18T10:07:12Z"));
  const meta = await read(d, "meta.json"), daily = await read(d, "daily.json"), hourly = await read(d, "hourly.json"), top = await read(d, "top-contracts.json");
  assert.deepEqual(Object.keys(meta), ["updatedAt", "trackingSince", "source", "sampleSize", "schemaVersion"]);
  assert.equal(meta.trackingSince, "2026-12-18"); assert.equal(meta.schemaVersion, 1); assert.equal(meta.source, "Blockscout"); assert.equal(meta.sampleSize, 150);
  assert.equal(hourly.length, 1); assert.equal(hourly[0].gasGwei, 0.012); assert.equal(hourly[0].ethPrice, 3000.5);
  const today = daily.find((x) => x.date === "2026-12-18");
  assert.equal(today.partial, true); assert.equal(today.newAddresses, null); assert.equal(today.totalAddresses, 1000); assert.equal(today.transactions, 123);
  assert.equal(daily.find((x) => x.date === "2026-12-17").transactions, 200); assert.equal(daily.find((x) => x.date === "2026-12-17").ethPrice, 2950.5);
  assert.ok(!daily.some((x) => x.date === "bad"));
  assert.equal(top.isSample, true); assert.equal(top.snapshots, 1); assert.equal(top.totalSample, 150); assert.ok(top.contracts.length > 0 && top.contracts[0].sharePct > 0);
  assert.ok(m.st.calls.some((c) => /page=2/.test(c)), "follows next_page_params");
  assert.equal((await readdir(d)).filter((f) => f.endsWith(".tmp")).length, 0);
  await m.close();
});

test("history accumulates: same hour is replaced, next day gets exact newAddresses", async () => {
  const m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run(opts(m, d, "2026-12-18T10:07:00Z")); await run(opts(m, d, "2026-12-18T10:40:00Z"));
  assert.equal((await read(d, "hourly.json")).length, 1);
  m.st.stats = { ...m.st.stats, total_addresses: "1050" };
  await run(opts(m, d, "2026-12-18T23:07:00Z"));
  m.st.stats = { ...m.st.stats, total_addresses: "1130", total_transactions: "50900" };
  await run(opts(m, d, "2026-12-19T09:07:00Z"));
  const daily = await read(d, "daily.json"), d18 = daily.find((x) => x.date === "2026-12-18"), d19 = daily.find((x) => x.date === "2026-12-19");
  assert.equal(d18.totalAddresses, 1050); assert.equal(d18.snapshots, 2); assert.equal(d18.partial, true /* first tracked day */);
  assert.equal(d19.newAddresses, 80); assert.equal(d19.partial, true);
  assert.equal((await read(d, "meta.json")).trackingSince, "2026-12-18");
  assert.equal((await read(d, "top-contracts.json")).snapshots, 3);
  await m.close();
});

test("API failure exits with an error and leaves files untouched", async () => {
  const m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run(opts(m, d, "2026-12-18T10:07:00Z"));
  const names = ["meta", "daily", "hourly", "samples", "top-contracts"].map((f) => f + ".json");
  const snapshot = async () => JSON.stringify(await Promise.all(names.map((f) => read(d, f))));
  const before = await snapshot();
  // the second /transactions page keeps failing with 500 (4 attempts, then give up)
  m.st.fail = (p, st, u, send) => { if (p === "/transactions" && u.searchParams.get("page") === "2") { send(500, { message: "boom" }); return true; } return false; };
  const c0 = m.st.calls.filter((c) => /page=2/.test(c)).length;
  await assert.rejects(run(opts(m, d, "2026-12-18T11:07:00Z")), /HTTP 500/);
  assert.equal(m.st.calls.filter((c) => /page=2/.test(c)).length - c0, 4, "1 try + 3 retries");
  assert.equal(await snapshot(), before);
  // /stats unavailable
  m.st.fail = (p, st, u, send) => { if (p === "/stats") { send(503, {}); return true; } return false; };
  await assert.rejects(run(opts(m, d, "2026-12-18T12:07:00Z")), /HTTP 503/);
  assert.equal(await snapshot(), before);
  await m.close();
});

test("429 is retried and Retry-After is honored", async () => {
  const m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  let hits = 0;
  m.st.fail = (p, st, u, send) => { if (p === "/stats" && hits++ < 2) { send(429, {}, { "retry-after": "0" }); return true; } return false; };
  await run(opts(m, d, "2026-12-18T10:07:00Z"));
  assert.equal(hits, 3, "two 429 answers, then success");
  await m.close();
});

test("Cloudflare-style HTML 403 fails clearly without retry storms", async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.writeHead(403, { "content-type": "text/html", server: "cloudflare", "cf-mitigated": "challenge", "cf-ray": "abc123-FRA" }); res.end("<title>Just a moment...</title>"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await assert.rejects(run({ api: `http://127.0.0.1:${srv.address().port}/api/v2`, dataDir: d, now: new Date(), gapMs: 0, retryMs: 1, log: () => {} }), /cf-mitigated=challenge, cf-ray=abc123-FRA.*retrying will not help/);
  assert.equal(hits, 1); assert.deepEqual(await readdir(d), []);
  srv.closeAllConnections(); await new Promise((r) => srv.close(r));
});

test("validation rejects a big drop in totals and an empty sample", async () => {
  const m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run(opts(m, d, "2026-12-18T10:07:00Z"));
  const before = await readFile(path.join(d, "hourly.json"), "utf8");
  m.st.stats = { ...m.st.stats, total_addresses: "400" };
  await assert.rejects(run(opts(m, d, "2026-12-18T11:07:00Z")), /dropped/);
  m.st.stats = { ...m.st.stats, total_addresses: "1000" }; m.st.pages = 1;
  assert.equal(await readFile(path.join(d, "hourly.json"), "utf8"), before);
  await m.close();
  const m2 = await mockApi({ stats: { ...m.st.stats, total_addresses: "-5" } });
  await assert.rejects(run(opts(m2, await mkdtemp(path.join(os.tmpdir(), "sed-")), "2026-12-18T10:07:00Z")), /totalAddresses/);
  await m2.close();
});

test("missing market chart (404) is tolerated; unit helpers behave", async () => {
  const m = await mockApi({ noMarket: true }), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run(opts(m, d, "2026-12-18T10:07:00Z"));
  assert.equal((await read(d, "daily.json")).find((x) => x.date === "2026-12-17").ethPrice, null);
  await m.close();
  assert.equal(gwei({ price: "0.5" }), 0.5); assert.equal(gwei(2), 2); assert.equal(gwei(null), null);
  assert.equal(parseStats({ total_addresses: "5", total_transactions: 7, coin_price: "0" }).ethPrice, null);
  assert.deepEqual(summarizeSample([{ from: { hash: "0xA" }, to: { hash: "0xB", is_contract: true, name: "X" } }, { from: { hash: "0xa" } }, {}]), { n: 2, senders: 1, contracts: [{ a: "0xb", n: 1, name: "X" }] });
});
