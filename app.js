const COINBASE_CANDLES = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60";
const KALSHI_MARKETS = "https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=100";
const REFRESH_MS = 10_000;
const STORAGE_KEY = "btc-signal-lab-session-v1";
const $ = (id) => document.getElementById(id);
let candles = [];
let market = null;
let spot = null;
let lastSignal = { direction: "WAIT", strength: 0 };
let refreshTimer;

function setText(id, value) { $(id).textContent = value; }
function usd(value, digits = 2) {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}
function readSession() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{"predictions":[]}');
    return Array.isArray(data.predictions) ? data : { predictions: [] };
  } catch (error) {
    console.warn("Could not read local session tracking.", error);
    return { predictions: [] };
  }
}
function saveSession(data) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    renderTracking();
    return true;
  } catch (error) {
    console.error("Could not save local session tracking.", error);
    return false;
  }
}
function renderTracking() {
  const predictions = readSession().predictions;
  const settled = predictions.filter((p) => Boolean(p.outcome));
  const directional = settled.filter((p) => (p.outcome === "UP" || p.outcome === "DOWN") && (p.direction === "UP" || p.direction === "DOWN"));
  const hits = directional.filter((p) => p.direction === p.outcome).length;
  setText("prediction-count", predictions.length);
  setText("settled-count", settled.length);
  setText("hit-rate", directional.length ? `${Math.round(hits / directional.length * 100)}%` : "Not enough data");
}
function percentChange(from, to) {
  return Number.isFinite(from) && from !== 0 && Number.isFinite(to) ? ((to - from) / from) * 100 : null;
}
function fmtPercent(value) { return value === null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(3)}%`; }
function getMomentum(count) {
  if (candles.length <= count) return null;
  return percentChange(candles[candles.length - 1 - count].close, candles[candles.length - 1].close);
}
function calculateRsi(period = 14) {
  if (candles.length < period + 1) return null;
  const changes = [];
  for (let i = candles.length - period; i < candles.length; i++) changes.push(candles[i].close - candles[i - 1].close);
  const gains = changes.reduce((sum, change) => sum + Math.max(change, 0), 0) / period;
  const losses = changes.reduce((sum, change) => sum + Math.max(-change, 0), 0) / period;
  if (losses === 0) return gains === 0 ? 50 : 100;
  return 100 - 100 / (1 + gains / losses);
}
function marketStrike(candidate) {
  const numeric = [candidate.floor_strike, candidate.strike, candidate.strike_price]
    .find((v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)));
  if (numeric !== undefined) return Number(numeric);
  const title = `${candidate.title || ""} ${candidate.subtitle || ""} ${candidate.yes_sub_title || ""}`;
  const match = title.replace(/,/g, "").match(/\$?\s*(\d{4,6}(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}
function marketEnd(candidate) {
  const value = candidate.close_time || candidate.expiration_time || candidate.end_date;
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
}
function marketMidpoint(candidate) {
  if (candidate.yes_bid_dollars == null && candidate.yes_bid == null) return null;
  if (candidate.yes_ask_dollars == null && candidate.yes_ask == null) return null;
  const bid = Number(candidate.yes_bid_dollars ?? candidate.yes_bid);
  const ask = Number(candidate.yes_ask_dollars ?? candidate.yes_ask);
  const dollars = candidate.yes_bid_dollars != null || candidate.yes_ask_dollars != null;
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  return (bid + ask) / 2 * (dollars ? 100 : 1);
}
function chooseMarket(markets) {
  const now = Date.now();
  return markets.filter((m) => {
    const end = marketEnd(m);
    return end !== null && end > now;
  }).sort((a, b) => marketEnd(a) - marketEnd(b))[0] || null;
}
function scoreSignal(momentums, rsi, strikeGap, yesMid) {
  const components = [
    [momentums[0], 0.25, 0.04], [momentums[1], 0.32, 0.04], [momentums[2], 0.23, 0.04],
    [strikeGap, 0.12, 0.08], [yesMid === null ? null : yesMid - 50, 0.08, 20],
  ];
  let score = 0;
  let weight = 0;
  for (const [value, coefficient, scale] of components) {
    if (value === null || !Number.isFinite(value)) continue;
    score += Math.max(-1, Math.min(1, value / scale)) * coefficient;
    weight += coefficient;
  }
  if (rsi !== null) {
    score += Math.max(-1, Math.min(1, (rsi - 50) / 25)) * 0.08;
    weight += 0.08;
  }
  if (weight === 0) return { direction: "WAIT", strength: 0, detail: "Waiting for enough live price data." };
  const normalized = score / weight;
  const strength = Math.round(Math.abs(normalized) * 100);
  const direction = strength >= 18 ? (normalized > 0 ? "UP" : "DOWN") : "WAIT";
  return {
    direction,
    strength,
    detail: direction === "WAIT"
      ? "Price signals are mixed or too weak for a directional read."
      : `${direction === "UP" ? "Upward" : "Downward"} pressure across momentum, price position, and available market data.`,
  };
}
function latestCandlePattern() {
  const completed = candles.filter((c) => c.time + 60 <= Math.floor(Date.now() / 60) * 60);
  if (!completed.length) return null;
  const current = completed[completed.length - 1];
  const prior = completed.slice(-6, -1);
  const body = Math.abs(current.close - current.open);
  const range = current.high - current.low;
  if (!range) return { text: "Flat candle · no meaningful range", wick: "No clear wick signal", risk: 10 };
  const upper = current.high - Math.max(current.open, current.close);
  const lower = Math.min(current.open, current.close) - current.low;
  let text = current.close >= current.open ? "Green candle · close above open" : "Red candle · close below open";
  let wick = body / range < 0.2 ? "Small body · indecision" : "No outsized wick";
  let risk = 18;
  if (upper / range > 0.55) { text = "Long upper wick · higher prices rejected"; wick = "Upper wick rejection"; risk = 56; }
  if (lower / range > 0.55) { text = "Long lower wick · lower prices rejected"; wick = "Lower wick rejection"; risk = Math.max(risk, 56); }
  if (body / range < 0.18) { text = "Small body with wicks · indecision"; wick = "Both sides tested"; risk = Math.max(risk, 44); }
  const recentHigh = prior.length ? Math.max(...prior.map((c) => c.high)) : null;
  const recentLow = prior.length ? Math.min(...prior.map((c) => c.low)) : null;
  if (recentHigh !== null && current.high > recentHigh && current.close < recentHigh) {
    text = "Possible upside break-and-close reversal"; wick = "Break above recent high, close back below"; risk = 78;
  } else if (recentLow !== null && current.low < recentLow && current.close > recentLow) {
    text = "Possible downside break-and-close reversal"; wick = "Break below recent low, close back above"; risk = 78;
  }
  return { text, wick, risk };
}
function updateSignal() {
  const m1 = getMomentum(1), m5 = getMomentum(5), m15 = getMomentum(15);
  const rsi = calculateRsi();
  const strike = market ? marketStrike(market) : null;
  const gap = strike && spot ? percentChange(strike, spot) : null;
  const mid = market ? marketMidpoint(market) : null;
  const result = scoreSignal([m1, m5, m15], rsi, gap, mid);
  if (!market || !Number.isFinite(strike)) {
    result.direction = "WAIT";
    result.detail = market ? "Market strike is not available from the public market feed." : "Waiting for an active KXBTC15M market.";
  }
  lastSignal = result;
  const signalWord = $("signal-word");
  signalWord.textContent = result.direction;
  signalWord.className = `signal-word ${result.direction.toLowerCase()}`;
  setText("signal-strength", result.strength ? `${result.strength} / 100` : "— / 100");
  setText("signal-detail", result.detail);
  $("strength-bar").style.width = `${result.strength}%`;
  $("strength-bar").className = result.direction.toLowerCase();
  setText("momentum-1", fmtPercent(m1));
  setText("momentum-5", fmtPercent(m5));
  setText("momentum-15", fmtPercent(m15));
  setText("rsi", rsi === null ? "—" : rsi.toFixed(1));
  setText("yes-midpoint", mid === null ? "—" : `${mid.toFixed(1)}¢`);
  setText("yes-midpoint-2", mid === null ? "—" : `${mid.toFixed(1)}¢`);
  setText("active-market", market ? market.ticker || "Available" : "Unavailable");
  setText("market-state", market ? "ACTIVE MARKET" : "ACTIVE MARKET UNAVAILABLE");
  setText("market-ticker", market ? market.ticker || "KXBTC15M" : "KXBTC15M · unavailable");
  setText("strike-price", strike ? usd(strike, 0) : "—");
  setText("from-strike", gap === null ? "—" : `${gap > 0 ? "+" : ""}${gap.toFixed(3)}%`);
  const end = market ? marketEnd(market) : null;
  setText("time-left", end ? formatTimeLeft(end - Date.now()) : "—");
  renderChart();
  updateFakeout(end);
}
function formatTimeLeft(ms) {
  if (ms <= 0) return "SETTLED";
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function updateFakeout(end) {
  const pattern = latestCandlePattern();
  const risk = pattern ? pattern.risk : null;
  setText("fakeout-risk", risk === null ? "—" : `${risk}/100`);
  setText("pattern-summary", pattern ? pattern.text : "Waiting for candle pattern data");
  setText("wick-signal", pattern ? pattern.wick : "—");
  const badge = $("fakeout-badge");
  badge.textContent = risk === null ? "— RISK" : risk >= 60 ? "ELEVATED RISK" : risk <= 25 ? "LOW RISK" : "MODERATE RISK";
  badge.className = `risk-badge ${risk === null ? "" : risk >= 60 ? "high" : risk <= 25 ? "low" : ""}`;
  const remaining = end ? Math.max(0, end - Date.now()) : 0;
  const estimate = risk === null || remaining === 0 ? "—" : (risk >= 60 ? 1 : risk >= 40 ? 0.5 : 0.2).toFixed(1);
  setText("fakeout-estimate", estimate);
  setText("risk-window", risk !== null && risk >= 55 && remaining > 0 ? "Next 1–3 min" : risk !== null && remaining > 0 ? "No clear window" : "—");
}
function renderChart() {
  const canvas = $("price-chart");
  const empty = $("chart-empty");
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio; canvas.height = height * ratio;
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.clearRect(0, 0, width, height);
  if (!candles.length) { empty.hidden = false; return; }
  empty.hidden = true;
  const pad = { top: 12, right: 12, bottom: 24, left: 12 };
  const chartW = width - pad.left - pad.right, chartH = height - pad.top - pad.bottom;
  const values = candles.flatMap((c) => [c.low, c.high]);
  const strike = market ? marketStrike(market) : null;
  if (strike) values.push(strike);
  let min = Math.min(...values), max = Math.max(...values);
  const padding = (max - min) * .1 || max * .001;
  min -= padding; max += padding;
  const y = (value) => pad.top + (max - value) / (max - min) * chartH;
  const x = (index) => pad.left + index / Math.max(1, candles.length - 1) * chartW;
  ctx.strokeStyle = "#1c2832"; ctx.lineWidth = 1;
  for (let i = 0; i < 4; i++) {
    const gy = pad.top + chartH * i / 3;
    ctx.beginPath(); ctx.moveTo(pad.left, gy); ctx.lineTo(width - pad.right, gy); ctx.stroke();
  }
  if (strike) {
    ctx.setLineDash([5, 5]); ctx.strokeStyle = "#dcae57a8";
    ctx.beginPath(); ctx.moveTo(pad.left, y(strike)); ctx.lineTo(width - pad.right, y(strike)); ctx.stroke();
    ctx.setLineDash([]);
  }
  const candleWidth = Math.max(2, Math.min(8, chartW / candles.length * .55));
  candles.forEach((candle, index) => {
    const cx = x(index), color = candle.close >= candle.open ? "#39d6a0" : "#ff6a73";
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx, y(candle.high)); ctx.lineTo(cx, y(candle.low)); ctx.stroke();
    const top = y(Math.max(candle.open, candle.close));
    const bodyHeight = Math.max(1.5, Math.abs(y(candle.open) - y(candle.close)));
    ctx.fillRect(cx - candleWidth / 2, top, candleWidth, bodyHeight);
  });
  ctx.fillStyle = "#667580"; ctx.font = "9px 'DM Mono', monospace";
  const start = candles[0].time, finish = candles[candles.length - 1].time;
  ctx.fillText(new Date(start * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }), pad.left, height - 5);
  const lastLabel = new Date(finish * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  ctx.fillText(lastLabel, width - ctx.measureText(lastLabel).width - pad.right, height - 5);
}
async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json();
}
async function refresh() {
  const status = $("feed-status").parentElement;
  status.className = "feed-status";
  setText("feed-status", "CONNECTING TO PUBLIC DATA");
  const results = await Promise.allSettled([fetchJson(COINBASE_CANDLES), fetchJson(KALSHI_MARKETS)]);
  const errors = [];
  if (results[0].status === "fulfilled") {
    const rows = results[0].value;
    candles = rows.filter((row) => Array.isArray(row) && row.length >= 6).map((row) => ({
      time: Number(row[0]), low: Number(row[1]), high: Number(row[2]), open: Number(row[3]), close: Number(row[4]), volume: Number(row[5]),
    })).filter((c) => Object.values(c).every(Number.isFinite)).sort((a, b) => a.time - b.time).slice(-60);
    if (candles.length) {
      spot = candles[candles.length - 1].close;
      setText("spot-price", usd(spot));
      const change = percentChange(candles[0].open, spot);
      setText("spot-change", `${change >= 0 ? "+" : ""}${change.toFixed(3)}% over recent chart`);
      $("spot-change").className = change >= 0 ? "positive" : "negative";
      setText("feed-updated", `as of ${new Date(candles[candles.length - 1].time * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`);
    } else errors.push("Coinbase returned no candle data");
  } else errors.push(`Coinbase: ${results[0].reason.message}`);
  if (results[1].status === "fulfilled") {
    const items = results[1].value.markets || [];
    market = chooseMarket(items);
    if (!market) errors.push("No open KXBTC15M market found");
  } else { market = null; errors.push(`Kalshi: ${results[1].reason.message}`); }
  const now = new Date();
  setText("last-updated", now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  setText("feed-status", errors.length === 0 ? "PUBLIC FEEDS LIVE" : errors.length === 2 ? "PUBLIC FEEDS UNAVAILABLE" : "PARTIAL DATA");
  status.className = `feed-status ${errors.length === 0 ? "connected" : errors.length === 2 ? "error" : ""}`;
  if (errors.length) console.warn("Market data update:", errors.join("; "));
  updateSignal();
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, REFRESH_MS);
}
function openDialog(kind) {
  const dialog = $("tracking-dialog");
  const isOutcome = kind === "outcome";
  setText("dialog-title", isOutcome ? "Enter settled outcome" : "Record current signal");
  setText("dialog-copy", isOutcome
    ? "Choose the settled direction for your most recent ungraded prediction. This stays in this browser only."
    : `Save the current ${lastSignal.direction} signal locally. It will not place a trade.`);
  $("direction-field").hidden = isOutcome;
  $("outcome-field").hidden = !isOutcome;
  $("direction-select").value = lastSignal.direction;
  $("tracking-form").dataset.kind = kind;
  if (isOutcome) {
    const pending = readSession().predictions.some((p) => !p.outcome);
    if (!pending) {
      setText("dialog-copy", "There are no ungraded predictions to update. Record a signal first.");
      $("outcome-field").hidden = true;
      $("dialog-confirm").hidden = true;
    } else $("dialog-confirm").hidden = false;
  } else $("dialog-confirm").hidden = false;
  dialog.showModal();
}
$("tracking-form").addEventListener("submit", (event) => {
  if (event.submitter?.value === "cancel") return;
  event.preventDefault();
  const data = readSession();
  if ($("tracking-form").dataset.kind === "outcome") {
    const prediction = [...data.predictions].reverse().find((p) => !p.outcome);
    if (prediction) prediction.outcome = $("outcome-select").value;
  } else {
    data.predictions.push({ direction: $("direction-select").value, strength: lastSignal.strength, recordedAt: new Date().toISOString(), outcome: null });
  }
  if (saveSession(data)) $("tracking-dialog").close();
});
$("record-button").addEventListener("click", () => openDialog("record"));
$("outcome-button").addEventListener("click", () => openDialog("outcome"));
$("refresh-button").addEventListener("click", () => { clearTimeout(refreshTimer); refresh(); });
window.addEventListener("resize", renderChart);
setInterval(() => { if (market) { setText("time-left", formatTimeLeft(marketEnd(market) - Date.now())); } }, 1000);
renderTracking();
refresh();
