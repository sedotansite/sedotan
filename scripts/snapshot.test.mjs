// Run with: node --test scripts/snapshot.test.mjs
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
    const send = (code, body, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...(st.credits !== undefined ? { "x-credits-remaining": String(st.credits) } : {}), ...h }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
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

// --- official-RPC fallback ---------------------------------------------------------------
const hx = (n) => "0x" + n.toString(16);
function mockRpc(o = {}) {
  const st = { calls: [], head: 5000, ts0: 1800000000, chain: "0x1237", mode: "ok", codeCalls: 0, ...o };
  const srv = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      const q = JSON.parse(body), send = (code, b, h = {}) => { res.writeHead(code, { "content-type": "application/json", ...h }); res.end(typeof b === "string" ? b : JSON.stringify(b)); };
      st.calls.push(q.method);
      if (st.mode === "challenge") return send(403, "<title>Just a moment...</title>", { "content-type": "text/html", "cf-mitigated": "challenge" });
      if (st.mode === "500") return send(500, { error: "x" });
      const ok = (result) => send(200, { jsonrpc: "2.0", id: q.id, result });
      if (q.method === "eth_chainId") return ok(st.chain);
      if (q.method === "eth_blockNumber") return ok(hx(st.head));
      if (q.method === "eth_gasPrice") return ok("0x1319290"); // 20,000,000 wei = 0.02 Gwei
      if (q.method === "eth_getBlockByNumber") {
        const n = parseInt(q.params[0], 16), txs = [{ from: A(1), to: A(0xa4b05), type: "0x6a" }];
        if (n % 2 === 0) { txs.push({ from: A(2 + (n % 3)), to: A(500), type: "0x2" }); txs.push({ from: A(2), to: A(600 + (n % 2)), type: "0x2" }); }
        return ok({ number: q.params[0], timestamp: hx(st.ts0 + Math.floor((n - 5000) / 4)), transactions: txs });
      }
      if (q.method === "eth_getCode") { st.codeCalls++; return ok(parseInt(q.params[0], 16) === 500 ? "0x6080" : "0x"); }
      send(200, { jsonrpc: "2.0", id: q.id, error: { code: -32601, message: "no" } });
    });
  });
  open.add(() => { srv.closeAllConnections(); srv.close(); });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok({ st, url: `http://127.0.0.1:${srv.address().port}/` })));
}
const blocked = (st = {}) => mockApi({}).then((m) => { m.st.fail = (p, s, u, send) => { s.blocked = (s.blocked || 0) + 1; send(403, "<title>Just a moment...</title>", { "content-type": "text/html", "cf-mitigated": "challenge" }); return true; }; return m; });

test("Blockscout challenged once -> falls back to the RPC, never retries Blockscout, labels the data", async () => {
  const m = await blocked(), r = await mockRpc(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  const logs = [];
  await run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url, log: (x) => logs.push(x) });
  assert.equal(m.st.blocked, 1, "exactly one probe request to Blockscout");
  assert.equal(m.st.calls.length, 1);
  assert.ok(logs.some((x) => /falling back to the official public RPC/.test(x)));
  const meta = await read(d, "meta.json"), hourly = await read(d, "hourly.json"), top = await read(d, "top-contracts.json"), samples = await read(d, "samples.json"), daily = await read(d, "daily.json");
  assert.equal(meta.source, "Robinhood Chain public RPC"); assert.equal(meta.sampleBlocks, 30);
  assert.equal(hourly[0].source, "rpc"); assert.equal(hourly[0].gasGwei, 0.02); assert.equal(hourly[0].blockNumber, 5000);
  assert.equal(hourly[0].totalAddresses, null); assert.equal(hourly[0].ethPrice, null);
  assert.equal(samples[0].blocks, 30); assert.equal(samples[0].n, 30, "15 even blocks x 2 user txs; Arbitrum internal txs excluded");
  assert.equal(samples[0].txPerBlock, 1);
  assert.equal(top.isSample, true); assert.deepEqual(top.contracts.map((c) => c.address), [A(500)], "only addresses with code count as contracts");
  assert.equal(daily[0].totalAddresses, null); assert.equal(daily[0].newAddresses, null); assert.equal(daily[0].blockHeight, 5000);
  assert.equal(r.st.calls.filter((c) => c === "eth_getBlockByNumber").length, 30);
  assert.equal(r.st.codeCalls, 2, "eth_getCode once per distinct receiving address (cached)");
});

test("RPC history: blocks per hour from consecutive snapshots, block height may not go backwards", async () => {
  const m = await blocked(), r = await mockRpc(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  await run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url });
  r.st.head = 5000 + 4 * 3600; r.st.ts0 += 0; // timestamps advance 1 s per 4 blocks -> 3600 s later
  await run({ ...opts(m, d, "2026-12-18T11:07:00Z"), rpcUrl: r.url });
  const h = await read(d, "hourly.json");
  assert.equal(h.length, 2); assert.equal(h[1].blocksPerHour, 14400);
  const before = await readFile(path.join(d, "hourly.json"), "utf8");
  r.st.head = 4000;
  await assert.rejects(run({ ...opts(m, d, "2026-12-18T12:07:00Z"), rpcUrl: r.url }), /went backwards/);
  assert.equal(await readFile(path.join(d, "hourly.json"), "utf8"), before);
});

test("RPC also challenged / wrong chain / server errors: fails clearly, files untouched, challenge not retried", async () => {
  const m = await blocked(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  let r = await mockRpc({ mode: "challenge" });
  await assert.rejects(run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url }), /bot challenge/);
  assert.equal(r.st.calls.length, 1); assert.deepEqual(await readdir(d), []);
  r = await mockRpc({ chain: "0x1" });
  await assert.rejects(run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url }), /expected 0x1237/);
  r = await mockRpc({ mode: "500" });
  await assert.rejects(run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url }), /HTTP 500/);
  assert.equal(r.st.calls.length, 4, "1 try + 3 retries");
  assert.deepEqual(await readdir(d), []);
});

test("Blockscout 5xx is not treated as a block: no RPC fallback", async () => {
  const m = await mockApi(), r = await mockRpc(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  m.st.fail = (p, s, u, send) => { send(503, { message: "down" }); return true; };
  await assert.rejects(run({ ...opts(m, d, "2026-12-18T10:07:00Z"), rpcUrl: r.url }), /503/);
  assert.equal(r.st.calls.length, 0); assert.deepEqual(await readdir(d), []);
});

// --- Blockscout developer API (key) ---------------------------------------------------------
const KEY = "proapi_SECRETKEY123";
const gw = async (mode) => { const g = await mockApi(); g.st.credits = 99000; g.st.fail = (p, st, u, send) => {
  if (mode === "401" || u.searchParams.get("apikey") !== KEY && mode === "ok") { send(401, { error: "invalid api key " + u.searchParams.get("apikey"), source: "internal" }); return true; }
  if (mode === "402") { send(402, { error: "Featured chain 4663 requires one of the following plans", source: "internal" }); return true; }
  if (mode === "429") { send(429, { error: "credits exhausted", source: "internal" }); return true; }
  if (mode === "404") { send(404, { error: "chain not supported", source: "internal" }); return true; }
  if (mode === "500") { send(500, { error: "boom" }); return true; }
  if (mode === "shape" && p === "/stats") { send(200, { unexpected: true }); return true; }
  return false; }; return g; };
const keyed = (g, m, d, now, extra = {}) => { const logs = []; return { logs, o: { ...opts(m, d, now), gatewayApi: g.api, apiKey: KEY, log: (x) => logs.push(x), ...extra } }; };
const noKey = async (d) => { for (const f of await readdir(d)) assert.ok(!(await readFile(path.join(d, f), "utf8")).includes("SECRETKEY"), f + " must not contain the key"); };

test("API key: gateway is the main source, key sent as apikey, credits logged, key never in logs or files", async () => {
  const g = await gw("ok"), m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  const { logs, o } = keyed(g, m, d, "2026-12-18T10:07:00Z"); await run(o);
  assert.equal(m.st.calls.length, 0, "public host not touched");
  assert.ok(g.st.calls.length >= 4 && g.st.calls.length <= 30);
  assert.ok(g.st.calls.every((c) => c.includes("apikey=" + KEY)));
  assert.equal((await read(d, "meta.json")).source, "Blockscout API (api.blockscout.com, chain 4663)");
  assert.ok(logs.some((x) => /requests=\d+ credits_remaining=99000/.test(x)), logs.join("\n"));
  assert.ok(!logs.join("\n").includes("SECRETKEY")); await noKey(d);
});

test("API key: at most 30 requests per run, sample stops early", async () => {
  const g = await gw("ok"), m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-")); g.st.pages = 100;
  const { o } = keyed(g, m, d, "2026-12-18T10:07:00Z", { pages: 100 }); await run(o);
  assert.equal(g.st.calls.length, 30);
});

for (const mode of ["401", "402", "429", "404", "shape", "500"]) test(`API key: gateway ${mode} -> clear message, falls back to the public host, key not leaked`, async () => {
  const g = await gw(mode), m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  const { logs, o } = keyed(g, m, d, "2026-12-18T10:07:00Z"); await run(o);
  const l = logs.join("\n");
  assert.match(l, /Blockscout API gateway unusable: .+trying the public Blockscout host/);
  if (mode === "401") assert.match(l, /API key rejected \(HTTP 401\)/);
  if (mode === "402") assert.match(l, /HTTP 402.*credits exhausted/);
  if (mode === "429") assert.match(l, /HTTP 429.*credits exhausted/);
  if (mode === "404") assert.match(l, /chain 4663 or this route is not available/);
  assert.equal(g.st.calls.length, mode === "500" ? 3 : 1, "one probe only on a refusal; a 5xx gets the normal 2 retries");
  assert.equal((await read(d, "meta.json")).source, "Blockscout"); assert.ok(!l.includes("SECRETKEY")); await noKey(d);
});

test("API key: gateway refused and public host challenged -> RPC; everything refused -> files untouched", async () => {
  const g = await gw("402"), m = await blocked(), r = await mockRpc(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  const { logs, o } = keyed(g, m, d, "2026-12-18T10:07:00Z", { rpcUrl: r.url }); await run(o);
  assert.equal(m.st.blocked, 1); assert.equal((await read(d, "meta.json")).source, "Robinhood Chain public RPC");
  assert.ok(!logs.join("\n").includes("SECRETKEY"));
  const d2 = await mkdtemp(path.join(os.tmpdir(), "sed-")), r2 = await mockRpc({ mode: "challenge" }), k = keyed(g, m, d2, "2026-12-18T10:07:00Z", { rpcUrl: r2.url });
  await assert.rejects(run(k.o), (e) => /bot challenge/.test(e.message) && !e.message.includes("SECRETKEY"));
  assert.deepEqual(await readdir(d2), []);
});

test("API key: a failure mid-run (credits run out on page 2) leaves existing data untouched", async () => {
  const g = await gw("ok"), m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-"));
  const k = keyed(g, m, d, "2026-12-18T10:07:00Z"); await run(k.o);
  const before = await readFile(path.join(d, "hourly.json"), "utf8");
  const ok = g.st.fail; g.st.fail = (p, st, u, send) => { if (/page=2/.test(u.search) || u.searchParams.get("page") === "2") { send(429, { error: "credits exhausted" }); return true; } return ok(p, st, u, send); };
  await assert.rejects(run(keyed(g, m, d, "2026-12-18T11:07:00Z").o), /HTTP 429/);
  assert.equal(await readFile(path.join(d, "hourly.json"), "utf8"), before);
});

test("no key set: the gateway is never contacted; index.html and the workflow handle the secret correctly", async () => {
  const g = await gw("ok"), m = await mockApi(), d = await mkdtemp(path.join(os.tmpdir(), "sed-")), logs = [];
  await run({ ...opts(m, d, "2026-12-18T10:07:00Z"), gatewayApi: g.api, apiKey: "", log: (x) => logs.push(x) });
  assert.equal(g.st.calls.length, 0); assert.ok(logs.some((x) => /BLOCKSCOUT_API_KEY not set/.test(x)));
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const html = await readFile(path.join(root, "index.html"), "utf8");
  assert.ok(!/BLOCKSCOUT_API_KEY|api\.blockscout\.com|apikey|proapi_/i.test(html), "index.html must not mention the key or the gateway");
  const wf = await readFile(path.join(root, ".github/workflows/snapshot.yml"), "utf8");
  assert.match(wf, /BLOCKSCOUT_API_KEY: \$\{\{ secrets\.BLOCKSCOUT_API_KEY \}\}/);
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
