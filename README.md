# Sedotan

A free, public tracker of [Robinhood Chain](https://docs.robinhood.com/chain) activity: latest blocks and transactions, gas, network pulse and more. No login, no wallet, no backend. Data comes from the public [Blockscout](https://robinhoodchain.blockscout.com) API and is calculated in your browser.

**Live site: <https://sedotan.site>**

> **Unofficial community project.** Sedotan is not an official Robinhood website and is not run by Robinhood. It never asks for a seed phrase, a private key or a wallet connection. Blockscout data can lag behind the chain.

## About the code

- A single static `index.html` with inline CSS and JavaScript. No framework, no build step, no analytics, no tracking.
- Available in 9 languages (English, 简体中文, Español, العربية, Русский, 日本語, 한국어, Tiếng Việt, Türkçe). Translations were made with AI and may need review by native speakers.
- The only data stored in your browser (localStorage) is your saved addresses and your language choice.
- Hosted on GitHub Pages; the custom domain is set in `CNAME`.

## Run locally

Serve the folder with any static server, e.g. `python3 -m http.server`. (Opening `index.html` directly works, except that Trends needs `fetch` of `data/*.json`, which browsers block on `file://`.)

## Hourly snapshots and open data

Blockscout only gives a live view. To show trends, a GitHub Actions workflow (`.github/workflows/snapshot.yml`) runs `scripts/snapshot.mjs` every hour (cron `7 * * * *`, also manually via *Run workflow*). The script needs Node 20 and has no npm dependencies. It reads `/stats`, the transaction and market charts, and up to 20 pages of recent transactions (300 ms between requests, 3 retries, honors `Retry-After`), then writes the files in `data/`. The workflow commits only when something changed.

If any request fails or the data looks invalid (empty sample, negative or sharply lower totals), the script exits with an error and **leaves every file untouched**. Nothing is ever overwritten with empty data.

| File | Content |
| --- | --- |
| `data/meta.json` | `updatedAt`, `trackingSince`, `source`, `sampleSize`, `schemaVersion` |
| `data/daily.json` | Up to 400 days: `date`, `totalAddresses`, `newAddresses`, `transactions`, `avgGasGwei`, `ethUsd`, `snapshots`, `partial` |
| `data/hourly.json` | Last 168 hours: `ts`, `totalAddresses`, `totalTransactions`, `gasGwei`, `ethUsd` |
| `data/top-contracts.json` | `isSample: true`, `snapshots`, `windowHours`, and `contracts[]` with `address`, `name`, `sampledTx`, `sharePct` (7-day window) |
| `data/samples.json` | Per-hour sample summaries used to build `top-contracts.json` |

Limits to keep in mind:

- History starts at `trackingSince`; earlier days are not reconstructed. Days marked `partial` (today and the first tracked day) are incomplete.
- `newAddresses` is the difference between consecutive daily totals, so it is only computed for consecutive tracked days.
- Contract rankings are **estimates from samples** of recent transactions, not complete counts. Each hour keeps only its top 10 contracts, so shares are lower bounds.
- Snapshots can be delayed or skipped when GitHub Actions is late; the site shows a notice if data is older than 3 hours.

The data is open: free to use, please credit Sedotan.

To run it yourself: `node scripts/snapshot.mjs` (add `--dry` to print without writing). Tests: `node --test scripts/snapshot.test.mjs`. Environment overrides: `SEDOTAN_API`, `SEDOTAN_DATA_DIR`, `SEDOTAN_PAGES`, `SEDOTAN_GAP_MS`, `SEDOTAN_RETRY_MS`.

## Links

- Website: <https://sedotan.site>
- X: [@usesedotan](https://x.com/usesedotan)
- Source: <https://github.com/sedotansite/sedotan>

## License

[MIT](LICENSE)
