#!/usr/bin/env node
// Compares the keys of every i18n/<lang>.json with the English text embedded in index.html (var T={en:{...}}).
// Reports missing keys, extra keys, non-string values and placeholder ({name}) mismatches. Exit code 1 if anything is wrong.
// Node 20+, no dependencies.   Usage: node scripts/check-i18n.mjs
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function check(root = ROOT) {
  const problems = [];
  const html = await readFile(path.join(root, "index.html"), "utf8");
  const a = html.indexOf("\nvar T={"), b = html.indexOf("\n}};", a);
  if (a < 0 || b < 0) return ["cannot find `var T={...}};` in index.html"];
  const en = new Function(html.slice(a, b + 4) + "\nreturn T.en;")();
  const seg = (/var LANGS=\[(.*?)\],LK=/s.exec(html) || /var LANGS=\[(.*?)\];/s.exec(html) || [0, ""])[1];
  const langs = [...seg.matchAll(/\["([\w-]+)","[^"]*","[^"]*","[^"]*","(\w+)"\]/g)].map((m) => m[2]).filter((c) => c !== "en");
  if (!langs.length) problems.push("cannot read the language list (LANGS) from index.html");
  const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join(",");
  const files = (await readdir(path.join(root, "i18n"))).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  for (const c of files) if (!langs.includes(c)) problems.push(`i18n/${c}.json is not a language listed in index.html`);
  for (const c of langs) {
    let j;
    try { j = JSON.parse(await readFile(path.join(root, "i18n", c + ".json"), "utf8")); }
    catch (e) { problems.push(`i18n/${c}.json: ${e.code === "ENOENT" ? "file is missing" : "invalid JSON (" + e.message + ")"}`); continue; }
    const miss = Object.keys(en).filter((k) => !(k in j)), extra = Object.keys(j).filter((k) => !(k in en));
    if (miss.length) problems.push(`${c}: ${miss.length} missing key(s): ${miss.slice(0, 12).join(", ")}${miss.length > 12 ? ", ..." : ""}`);
    if (extra.length) problems.push(`${c}: ${extra.length} extra key(s): ${extra.slice(0, 12).join(", ")}${extra.length > 12 ? ", ..." : ""}`);
    for (const k of Object.keys(j)) {
      if (typeof j[k] !== "string") problems.push(`${c}: "${k}" is not a string`);
      else if (k in en && ph(j[k]) !== ph(en[k])) problems.push(`${c}: "${k}" has different {placeholders} than English (${ph(en[k]) || "none"} vs ${ph(j[k]) || "none"})`);
    }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const p = await check();
  if (p.length) { console.error("i18n check failed:\n- " + p.join("\n- ")); process.exit(1); }
  console.log("i18n check ok: all language files match the English keys.");
}
