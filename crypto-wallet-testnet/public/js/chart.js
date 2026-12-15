/* ============================================================
   NovaWallet — Live candlestick chart (v5 API)
   Uses Lightweight Charts v5 (self-hosted) + exchange WebSocket
   Pair-switching safe: generation counter kills stale streams
   No globals clash with orders.js
   ============================================================ */

let binanceWs = null;
let candleChart = null;
let candleSeries = null;
let currentSymbol = 'btcusdt';
let currentBybitSymbol = 'BTCUSDT';
let currentPairForLabel = 'BTC/USDT';
let lastPriceUpdate = 0;
let currentInterval = '1m';
const BYBIT_INTERVALS = { '1m':'1', '5m':'5', '15m':'15', '1h':'60', '4h':'240', '1d':'D' };


// Increments on every pair switch. Any WS/interval that doesn't
// match this value is stale and must not touch the chart.
let chartStreamGen = 0;
let simulatedStreamHandle = null;

/* ---------------- HELPERS ---------------- */
function toBinanceSymbol(pair) {
  return pair.replace('/', '').toLowerCase();     // BTC/USDT -> btcusdt
}
function toBybitSymbol(pair) {
  return pair.replace('/', '').toUpperCase();     // BTC/USDT -> BTCUSDT
}

/* ---------------- CHART INIT (v5 API) ---------------- */
function initCandleChart() {
  const container = document.getElementById('candle-chart');
  if (!container) {
    console.warn('candle-chart container not found');
    return false;
  }
  if (typeof LightweightCharts === 'undefined') {
    console.warn('Lightweight Charts not loaded — check /js/lightweight-charts.js');
    container.innerHTML = '<div class="empty" style="padding:20px;">Chart library not loaded</div>';
    return false;
  }

  if (candleChart) {
    candleChart.remove();
    candleChart = null;
    candleSeries = null;
  }

  candleChart = LightweightCharts.createChart(container, {
    width: container.clientWidth,
    height: 380,
    layout: { background: { color: 'transparent' }, textColor: '#94a3b8' },
    grid: {
      vertLines: { color: 'rgba(148,163,184,0.08)' },
      horzLines: { color: 'rgba(148,163,184,0.08)' }
    },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    rightPriceScale: { borderColor: 'rgba(148,163,184,0.2)' },
    timeScale: {
      borderColor: 'rgba(148,163,184,0.2)',
      timeVisible: true,
      secondsVisible: false
    }
  });

  candleSeries = candleChart.addSeries(LightweightCharts.CandlestickSeries, {
    upColor: '#4ade80',
    downColor: '#ef4444',
    borderUpColor: '#4ade80',
    borderDownColor: '#ef4444',
    wickUpColor: '#4ade80',
    wickDownColor: '#ef4444'
  });

  window.addEventListener('resize', () => {
    if (candleChart && container) {
      candleChart.applyOptions({ width: container.clientWidth });
    }
  });

  return true;
}

/* ---------------- HISTORICAL CANDLES ---------------- */
let candleRequestController = null;
let historicalCandlesAvailable = false;
function stopCurrentStream() {
  if (simulatedStreamHandle) { clearInterval(simulatedStreamHandle); simulatedStreamHandle = null; }
  if (binanceWs) {
    try { binanceWs.onopen = binanceWs.onmessage = binanceWs.onerror = binanceWs.onclose = null; binanceWs.close(); } catch {}
    binanceWs = null;
  }
  if (candleRequestController) { try { candleRequestController.abort(); } catch {} candleRequestController = null; }
}
function normalizeBinanceCandles(rows) {
  return rows.map(k => ({ time: Math.floor(Number(k[0]) / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4] }))
    .filter(c => Number.isFinite(c.time) && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0);
}
function normalizeBybitCandles(rows) {
  return rows.slice().reverse().map(k => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4] }))
    .filter(c => Number.isFinite(c.time) && c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0);
}
async function loadHistoricalCandles(pair, myGen = chartStreamGen) {
  const status = document.getElementById('chart-status');
  historicalCandlesAvailable = false;
  if (status) status.textContent = 'Loading live exchange candles…';
  const interval = currentInterval;
  const symbol = toBybitSymbol(pair);
  const bybitInterval = BYBIT_INTERVALS[interval];
  const controller = new AbortController();
  candleRequestController = controller;
  const timeout = setTimeout(() => controller.abort(), 9000);
  const providers = [
    ['Binance', async () => {
      const r = await fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${encodeURIComponent(interval)}&limit=150`, { signal: controller.signal, cache: 'no-store' });
      if (!r.ok) throw new Error(`Binance HTTP ${r.status}`);
      return normalizeBinanceCandles(await r.json());
    }],
    ['Bybit', async () => {
      const r = await fetch(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=${bybitInterval}&limit=150`, { signal: controller.signal, cache: 'no-store' });
      if (!r.ok) throw new Error(`Bybit HTTP ${r.status}`);
      const j = await r.json();
      if (j.retCode !== 0) throw new Error(j.retMsg || 'Bybit candle request failed');
      return normalizeBybitCandles(j.result?.list || []);
    }]
  ];
  try {
    let candles = [], source = '';
    const errors = [];
    for (const [name, getCandles] of providers) {
      if (myGen !== chartStreamGen) return false;
      try {
        candles = await getCandles();
        if (candles.length) { source = name; break; }
        throw new Error('No candles returned');
      } catch (e) { errors.push(`${name}: ${e.message}`); }
    }
    if (myGen !== chartStreamGen) return false;
    if (!candles.length) throw new Error(errors.join(' · ') || 'No exchange candle data available');
    if (candleSeries && candleChart) {
      candleSeries.setData(candles);
      candleChart.timeScale().fitContent();
    }
    historicalCandlesAvailable = true;
    const latest = candles[candles.length - 1];
    updatePriceDisplay(latest.close, pair);
    if (status) status.textContent = `Live market candles · ${source}`;
    return true;
  } catch (e) {
    if (myGen !== chartStreamGen || e.name === 'AbortError') return false;
    console.error(`Historical candles unavailable for ${pair}:`, e.message);
    historicalCandlesAvailable = false;
    if (status) status.textContent = 'Historical market data unavailable · trying live exchange stream';
    if (candleSeries && candleChart) candleSeries.setData([]);
    const priceEl = document.getElementById('pair-price');
    if (priceEl) priceEl.textContent = '—';
    window.__livePair = null;
    return false;
  } finally {
    clearTimeout(timeout);
    if (candleRequestController === controller) candleRequestController = null;
  }
}

/* ---------------- LIVE STREAM ---------------- */
async function startLiveStream(pair, myGen = chartStreamGen) {
  if (myGen !== chartStreamGen) return;
  currentSymbol = toBinanceSymbol(pair);
  currentBybitSymbol = toBybitSymbol(pair);
  currentPairForLabel = pair;
  // Binance first; Bybit is the only exchange fallback. Never treat a price API as a kline socket.
  startBinanceStream(myGen);
}

function startBinanceStream(myGen) {
  if (myGen !== chartStreamGen) return;
  const symbol = currentSymbol.toUpperCase();
  const interval = currentInterval;
  const url = `wss://stream.binance.com:9443/ws/${currentSymbol}@kline_${interval}`;
  let ws;
  try { ws = new WebSocket(url); } catch (e) { console.warn('Binance WS unavailable:', e.message); startBybitStream(myGen); return; }
  binanceWs = ws;
  let opened = false;
  const openTimer = setTimeout(() => { if (!opened && myGen === chartStreamGen) { try { ws.close(); } catch {} startBybitStream(myGen); } }, 7000);
  ws.onopen = () => { opened = true; clearTimeout(openTimer); };
  ws.onmessage = event => {
    if (myGen !== chartStreamGen || currentSymbol.toUpperCase() !== symbol || currentInterval !== interval) return;
    try {
      const data = JSON.parse(event.data); if (!data.k || data.k.s !== symbol) return;
      const k = data.k;
      const candle = { time: Math.floor(k.t / 1000), open: +k.o, high: +k.h, low: +k.l, close: +k.c };
      if (candleSeries) candleSeries.update(candle);
      updatePriceDisplay(candle.close, currentPairForLabel);
      const status = document.getElementById('chart-status'); if (status) status.textContent = historicalCandlesAvailable ? 'Live market data · Binance' : 'Live price stream · Binance (history unavailable)';
    } catch {}
  };
  ws.onerror = () => { if (myGen === chartStreamGen) { clearTimeout(openTimer); startBybitStream(myGen); } };
  ws.onclose = () => { clearTimeout(openTimer); if (myGen === chartStreamGen && binanceWs === ws) startBybitStream(myGen); };
}

function startBybitStream(myGen) {
  if (myGen !== chartStreamGen) return;
  if (binanceWs) {
    const old = binanceWs; binanceWs = null;
    try { old.onopen = old.onmessage = old.onerror = old.onclose = null; old.close(); } catch {}
  }
  const symbol = currentBybitSymbol;
  const interval = currentInterval;
  let ws;
  try { ws = new WebSocket('wss://stream.bybit.com/v5/public/spot'); }
  catch (e) { console.warn('Bybit WS unavailable:', e.message); setStreamUnavailable(myGen); return; }
  binanceWs = ws;
  const openTimer = setTimeout(() => { if (ws.readyState !== WebSocket.OPEN && myGen === chartStreamGen) { try { ws.close(); } catch {} setStreamUnavailable(myGen); } }, 7000);
  ws.onopen = () => {
    if (myGen !== chartStreamGen) return;
    clearTimeout(openTimer);
    ws.send(JSON.stringify({ op: 'subscribe', args: [`kline.${BYBIT_INTERVALS[interval]}.${symbol}`] }));
  };
  ws.onmessage = event => {
    if (myGen !== chartStreamGen || currentBybitSymbol !== symbol || currentInterval !== interval) return;
    try {
      const data = JSON.parse(event.data);
      if (data.topic !== `kline.${BYBIT_INTERVALS[interval]}.${symbol}` || !data.data?.[0]) return;
      const k = data.data[0];
      const candle = { time: Math.floor(+k.start / 1000), open: +k.open, high: +k.high, low: +k.low, close: +k.close };
      if (candleSeries) candleSeries.update(candle);
      updatePriceDisplay(candle.close, currentPairForLabel);
      const status = document.getElementById('chart-status'); if (status) status.textContent = historicalCandlesAvailable ? 'Live market data · Bybit' : 'Live price stream · Bybit (history unavailable)';
    } catch {}
  };
  ws.onerror = () => { clearTimeout(openTimer); if (myGen === chartStreamGen) setStreamUnavailable(myGen); };
  ws.onclose = () => { clearTimeout(openTimer); if (myGen === chartStreamGen && binanceWs === ws) setStreamUnavailable(myGen); };
}
function setStreamUnavailable(myGen) {
  if (myGen !== chartStreamGen) return;
  if (binanceWs) { const old = binanceWs; binanceWs = null; try { old.onopen = old.onmessage = old.onerror = old.onclose = null; old.close(); } catch {} }
  const status = document.getElementById('chart-status');
  if (status) status.textContent = historicalCandlesAvailable ? 'Historical candles loaded · live stream unavailable' : 'Market data unavailable · Binance and Bybit are unreachable';
}

/* ---------------- PRICE DISPLAY ---------------- */
function updatePriceDisplay(price, pair) {
  const priceEl = document.getElementById('pair-price');
  if (priceEl) {
    priceEl.textContent = `$${price.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}`;
  }
  const labelEl = document.getElementById('chart-pair-label');
  if (labelEl) labelEl.textContent = `· ${pair}`;

  window.__livePrice = price;
  window.__livePair = pair;
}

/* ---------------- PUBLIC API ---------------- */
window.initTradeChart = async function (pair) {
  const myGen = ++chartStreamGen;
  stopCurrentStream();
  currentPairForLabel = pair;
  initCandleChart();
  await loadHistoricalCandles(pair, myGen);
  if (myGen === chartStreamGen) await startLiveStream(pair, myGen);
};

window.setTradeChartInterval = async function (interval) {
  if (!BYBIT_INTERVALS[interval] || interval === currentInterval) return;
  currentInterval = interval;
  const pair = currentPairForLabel;
  const myGen = ++chartStreamGen;
  stopCurrentStream();
  if (!candleChart) initCandleChart();
  await loadHistoricalCandles(pair, myGen);
  if (myGen === chartStreamGen) await startLiveStream(pair, myGen);
};

window.switchTradePair = async function (pair) {
  if (!pair || pair === currentPairForLabel && window.__livePair === pair) return;
  const myGen = ++chartStreamGen; // invalidate old messages before changing labels or awaiting network
  stopCurrentStream();
  currentPairForLabel = pair;
  window.__livePair = null;
  const priceEl = document.getElementById('pair-price'); if (priceEl) priceEl.textContent = '—';
  const labelEl = document.getElementById('chart-pair-label'); if (labelEl) labelEl.textContent = `· ${pair}`;
  if (!candleChart) initCandleChart();
  await loadHistoricalCandles(pair, myGen);
  if (myGen === chartStreamGen) await startLiveStream(pair, myGen);
};
