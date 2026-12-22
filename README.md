# BTC Signal Lab

A read-only, rules-based Bitcoin 15-minute market dashboard. It reads public Coinbase BTC-USD candle data and the public Kalshi market feed, refreshes about every 10 seconds, and stores optional session tracking locally in the browser.

The directional score is a heuristic strength score, not a calibrated probability or financial advice. The page never places trades. Public data can be delayed, unavailable, or differ from the market's final settlement terms.

## Run locally

Open `index.html` in a browser, or serve this directory with any static file server.

## Publish with GitHub Pages

The Pages workflow deploys the contents of the `main` branch on each push. In the repository settings, set **Pages → Build and deployment → Source** to **GitHub Actions**. The resulting site is available at `https://rivasmary221-netizen.github.io/btc-signal-lab/`.
