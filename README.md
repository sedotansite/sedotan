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

Open `index.html` in a browser, or serve the folder with any static server.

## Links

- Website: <https://sedotan.site>
- X: [@usesedotan](https://x.com/usesedotan)
- Source: <https://github.com/sedotansite/sedotan>

## License

[MIT](LICENSE)
