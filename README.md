# Sedotan

A free, public tracker of [Robinhood Chain](https://docs.robinhood.com/chain) activity: latest blocks and transactions, gas, network pulse and more. No login, no wallet, no backend. Data comes from the public [Blockscout](https://robinhoodchain.blockscout.com) API and is calculated in your browser.

**Live site: <https://sedotan.site>**

> **Unofficial community project.** Sedotan is not an official Robinhood website and is not run by Robinhood. It never asks for a seed phrase, a private key or a wallet connection. Blockscout data can lag behind the chain.

## About the code

- A single static `index.html` with inline CSS and JavaScript. No framework, no build step, no analytics, no tracking.
- Available in 9 languages (English, 简体中文, Español, العربية, Русский, 日本語, 한국어, Tiếng Việt, Türkçe). Translations were made with AI and may need review by native speakers.
- **Fonts are self-hosted.** Sora and DM Sans are served from `fonts/` (woff2, `latin` and `latin-ext` subsets, only the weights the site uses), so visiting the site sends nothing to Google. Both fonts are licensed under the SIL Open Font License 1.1; the license texts are in `fonts/OFL-Sora.txt` and `fonts/OFL-DM-Sans.txt`. The files come from the npm packages `@fontsource/sora` and `@fontsource/dm-sans`. These fonts have no separate Vietnamese subset, so Vietnamese letters with stacked diacritics use the system fallback fonts.
- **Translations are loaded on demand.** English is embedded in `index.html` (default language, search engines, fallback). The other eight languages live in `i18n/<code>.json` (`zh`, `es`, `ar`, `ru`, `ja`, `ko`, `vi`, `tr`) and are fetched once, only when the language is chosen or stored in `localStorage` (`sedotan.lang`). If a file cannot be loaded the current language stays and a small notice appears next to the language button.
- The only data stored in your browser (localStorage) is your saved addresses and your language choice.
- Hosted on GitHub Pages; the custom domain is set in `CNAME`.

## Editing translations

1. Add or change the English text in the `T.en` object in `index.html`, and the same keys in every `i18n/*.json`.
2. Run `node scripts/check-i18n.mjs`. It reports missing keys, extra keys, non-string values and `{placeholder}` mismatches in every language file (exit code 1 on any problem). It also runs in `node --test scripts/i18n.test.mjs`.
3. **Bump `I18N_V`** (a single constant at the top of the head script in `index.html`) whenever any `i18n/*.json` file changes. It is added to the file URLs (`i18n/es.json?v=1`) so browsers do not keep serving an old translation from their cache.

## Run locally

Serve the folder with any static server, e.g. `python3 -m http.server`. Opening `index.html` directly from disk shows English only: browsers block `fetch` on `file://`, which the translation files and Trends (`data/*.json`) need.

## Hourly snapshots and open data

Blockscout only gives a live view. To show trends, a GitHub Actions workflow (`.github/workflows/snapshot.yml`) runs `scripts/snapshot.mjs` every hour (cron `7 * * * *`, also manually via *Run workflow*). The script needs Node 20 and has no npm dependencies. It reads `/stats`, the transaction and market charts, and up to 20 pages of recent transactions (300 ms between requests, 3 retries, honors `Retry-After`), then writes the files in `data/`. The workflow commits only when something changed.

If any request fails or the data looks invalid (empty sample, negative or sharply lower totals), the script exits with an error and **leaves every file untouched**. Nothing is ever overwritten with empty data.

| File | Content |
| --- | --- |
| `data/meta.json` | `updatedAt`, `trackingSince`, `source`, `sampleSize`, `schemaVersion` |
| `data/daily.json` | Up to 400 days: `date`, `totalAddresses`, `newAddresses`, `transactions`, `avgGasGwei`, `ethPrice`, `blockHeight`, `avgBlocksPerHour`, `snapshots`, `partial` |
| `data/hourly.json` | Last 168 hours: `ts`, `totalAddresses`, `totalTransactions`, `gasGwei`, `ethPrice`, and for RPC rows `source`, `blockNumber`, `blockTs`, `blocksPerHour` |
| `data/top-contracts.json` | `isSample: true`, `snapshots`, `windowHours`, and `contracts[]` with `address`, `name`, `sampledTx`, `sharePct` (7-day window) |
| `data/samples.json` | Per-hour sample summaries used to build `top-contracts.json` |

**Data sources, in order.** Each source gets one light probe (`/stats`); a refusal is logged with a clear message and the next source is tried. Nothing is written until one source has delivered a complete, valid snapshot, and the source used is recorded in `data/meta.json` (`source`).

1. **Blockscout developer API with a key** (used only when `BLOCKSCOUT_API_KEY` is set): `https://api.blockscout.com/4663/api/v2/...?apikey=...`, see <https://docs.blockscout.com/devs/blockscout-api-responses-and-routes.md>. A wrong key (401), exhausted credits or a plan/chain restriction (402/429) or an unsupported chain (404) fall through to the next source. At most 30 requests per run (about 600 credits at the default 20 credits per call, against 100K free credits per day), 300 ms between requests; the log shows the request count and `x-credits-remaining` when the API sends it.
2. **Public Blockscout host without a key** (`robinhoodchain.blockscout.com`): one probe, never repeated on 403 or a Cloudflare challenge.
3. **Official public RPC** (below).

Setting the key: in the GitHub repository go to *Settings → Secrets and variables → Actions* and add a repository secret named `BLOCKSCOUT_API_KEY` (free key from <https://dev.blockscout.com/>). The workflow passes it to the script as an environment variable. The key is only used by this script on the runner: it is never printed, never written to `data/`, and never part of `index.html`; the website in the browser keeps using the public host without a key. Locally: `BLOCKSCOUT_API_KEY=... node scripts/snapshot.mjs --dry`.

**Fallback to the official RPC.** The script first makes one light request to Blockscout `/stats`. If Blockscout answers with a Cloudflare challenge or HTTP 403, the script does not retry it and does not try to get around it; it switches to the official public Robinhood Chain RPC (`https://rpc.mainnet.chain.robinhood.com/`, from <https://docs.robinhood.com/chain/add-network-to-wallet>). It checks `eth_chainId` = `0x1237` (4663), then reads the block height, `eth_gasPrice`, and the latest 30 blocks with full transactions (300 ms apart, 15 s timeout, up to 3 retries for temporary errors; a challenge from the RPC is never retried). Arbitrum system transactions (type `0x6a`) are not counted. Receiving addresses are classified with `eth_getCode` (cached per run, at most 40 lookups).

- Exact on-chain values: block height, gas price, blocks per hour (from consecutive snapshots, only when they are 10 min to 6 h apart).
- Sample values (30 blocks, a few seconds of chain time): transactions per block, unique senders, busiest contracts. Block time is the average over that window, so it is coarse (block timestamps have 1 s resolution).
- Not available from RPC, so stored as `null`: total addresses, new addresses, total transactions, daily transaction counts, ETH price. Rows written this way have `"source": "rpc"` in `hourly.json`; `meta.json` shows the latest source.

Limits to keep in mind:

- History starts at `trackingSince`; earlier days are not reconstructed. Days marked `partial` (today and the first tracked day) are incomplete.
- `newAddresses` is the difference between consecutive daily totals, so it is only computed for consecutive tracked days.
- Contract rankings are **estimates from samples** of recent transactions, not complete counts. Each hour keeps only its top 10 contracts, so shares are lower bounds.
- Snapshots can be delayed or skipped when GitHub Actions is late; the site shows a notice if data is older than 3 hours.

The data is open: free to use, please credit Sedotan.

To run it yourself: `node scripts/snapshot.mjs` (add `--dry` to print without writing). Tests: `node --test scripts/snapshot.test.mjs`. Environment overrides: `BLOCKSCOUT_API_KEY`, `SEDOTAN_GATEWAY`, `SEDOTAN_API`, `SEDOTAN_RPC`, `SEDOTAN_DATA_DIR`, `SEDOTAN_PAGES`, `SEDOTAN_GAP_MS`, `SEDOTAN_RETRY_MS`.

## Links

- Website: <https://sedotan.site>
- X: [@usesedotan](https://x.com/usesedotan)
- Source: <https://github.com/sedotansite/sedotan>

## License

[MIT](LICENSE)
