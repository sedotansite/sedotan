// Run with: node --test scripts/i18n.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "./check-i18n.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

test("every i18n/*.json has exactly the English keys and placeholders", async () => {
  assert.deepEqual(await check(ROOT), []);
});

test("the checker reports missing, extra and mismatching entries", async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), "i18n-"));
  await mkdir(path.join(d, "i18n"));
  await writeFile(path.join(d, "index.html"), 'x\nvar LANGS=[["en","English","EN","en-US","en"],["es","Español","ES","es-ES","es"]];\nvar T={\nen:{"a":"One {n}","b":"Two"\n}};\ny');
  await writeFile(path.join(d, "i18n", "es.json"), JSON.stringify({ a: "Uno", c: "Tres" }));
  const p = (await check(d)).join("\n");
  assert.match(p, /es: 1 missing key\(s\): b/);
  assert.match(p, /es: 1 extra key\(s\): c/);
  assert.match(p, /"a" has different \{placeholders\}/);
});

test("index.html no longer embeds the other languages and loads them with a versioned URL", async () => {
  const html = await readFile(path.join(ROOT, "index.html"), "utf8");
  assert.ok(!/\n(zh|es|ar|ru|ja|ko|vi|tr):\{"/.test(html));
  assert.match(html, /var I18N_V="\d+"/);
  assert.match(html, /i18n\/"\+c\+"\.json\?v="\+I18N_V/);
  assert.ok(!/fonts\.(googleapis|gstatic)\.com/.test(html));
});
