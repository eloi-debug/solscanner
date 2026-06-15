'use strict';

/**
 * pumpListener.js — B3 (F16/F5/F6): push-based discovery of new Pump.fun
 * tokens via the free PumpPortal WebSocket (wss://pumpportal.fun/api/data,
 * no auth). Each new-token event is normalised into the DexScreener-pair
 * shape the rest of the pipeline expects and handed to the same
 * filter → rugscan → alert path (with the same dedup) as the poll loop.
 *
 * DexScreener polling stays as backfill. Gated behind PUMP_WS_ENABLED
 * (default off). Reconnects with exponential backoff. Never throws —
 * a flaky WS must never take down the scanner; the poll loop is the safety net.
 */

const WS_URL = 'https://pumpportal.fun/api/data'.replace(/^http/, 'ws');

const ENABLED = String(process.env.PUMP_WS_ENABLED || 'false').toLowerCase() === 'true';

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS  = 60_000;

/**
 * Normalise a PumpPortal new-token event into a minimal DexScreener pair
 * object. PumpPortal events vary in field naming across versions, so we read
 * several candidate keys. Fields the downstream filters need:
 *   - chainId, pairAddress, baseToken.{address,name,symbol},
 *     pairCreatedAt, liquidity.usd, volume.m5, txns.m5
 * Pump.fun mints rarely carry 5m volume/tx history at creation, so those
 * default to 0 — the age-graded filter work (B11, backlog) is what lets these
 * through; until then they pass the WS feed into the same gates as the poll.
 *
 * @param {object} ev raw parsed PumpPortal message
 * @returns {object|null} pair-shaped object, or null if unusable
 */
function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;

  const mint = ev.mint || ev.mint_address || ev.ca || ev.address;
  if (!mint) return null;

  // Prefer the AMM/pool/pair id PumpPortal provides; fall back to the mint so
  // dedup still keys on something stable per token.
  const pairAddress = ev.pool || ev.pairAddress || ev.bonding_curve || ev.pump_pool || mint;

  const liquidityUsd =
    ev.liquidity?.usd ?? ev.usd_liquidity ?? ev.liquidityUsd ?? ev.vSolInBondingCurve ?? 0;

  return {
    chainId: 'solana',
    dexId: 'pumpfun',
    pairAddress,
    url: `https://pump.fun/${mint}`,
    baseToken: {
      address: mint,
      name:    ev.name   || ev.token_name   || '',
      symbol:  ev.symbol || ev.token_symbol || ev.ticker || '',
    },
    pairCreatedAt: Number(ev.created_timestamp) || Number(ev.timestamp) || Date.now(),
    liquidity: { usd: Number(liquidityUsd) || 0 },
    volume: { m5: Number(ev.volume?.m5 ?? ev.volume_5m ?? 0) || 0 },
    txns:   { m5: { buys: 0, sells: 0 } },
    _source: 'pumpportal',
  };
}

/**
 * Start the PumpPortal listener.
 *
 * @param {object} opts
 * @param {(pair: object) => Promise<void>} opts.onPair  invoked per normalised pair
 * @param {() => void} [opts.onCandidate]  invoked whenever a usable event arrives
 *        (feeds the F12 empty-feed alarm so the WS counts as a live source).
 * @returns {{ stop: () => void }}
 */
function start({ onPair, onCandidate } = {}) {
  if (!ENABLED) {
    console.log('[PumpWS] PUMP_WS_ENABLED=false — push discovery disabled.');
    return { stop() {} };
  }

  let WebSocket;
  try {
    WebSocket = require('ws');
  } catch (err) {
    console.warn(`[PumpWS] 'ws' module unavailable (${err.message}) — push discovery disabled.`);
    return { stop() {} };
  }

  let ws = null;
  let stopped = false;
  let attempt = 0;
  let reconnectTimer = null;

  function scheduleReconnect() {
    if (stopped) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
    attempt++;
    console.warn(`[PumpWS] reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt})`);
    reconnectTimer = setTimeout(connect, delay);
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
  }

  function connect() {
    if (stopped) return;
    console.log(`[PumpWS] connecting to ${WS_URL}…`);
    try {
      ws = new WebSocket(WS_URL);
    } catch (err) {
      console.warn(`[PumpWS] connect threw: ${err.message}`);
      scheduleReconnect();
      return;
    }

    ws.on('open', () => {
      attempt = 0;
      console.log('[PumpWS] connected — subscribing to new tokens.');
      try {
        ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      } catch (err) {
        console.warn(`[PumpWS] subscribe failed: ${err.message}`);
      }
    });

    ws.on('message', async (raw) => {
      let ev;
      try { ev = JSON.parse(raw.toString()); }
      catch { return; }
      // Ignore subscription acks / status frames.
      if (ev && (ev.message || ev.errors)) return;

      const pair = normalizeEvent(ev);
      if (!pair) return;
      if (typeof onCandidate === 'function') {
        try { onCandidate(); } catch { /* ignore */ }
      }
      try {
        if (typeof onPair === 'function') await onPair(pair);
      } catch (err) {
        console.warn(`[PumpWS] onPair errored for ${pair.pairAddress}: ${err.message}`);
      }
    });

    ws.on('error', (err) => {
      console.warn(`[PumpWS] socket error: ${err.message}`);
    });

    ws.on('close', () => {
      if (stopped) return;
      console.warn('[PumpWS] socket closed.');
      scheduleReconnect();
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { ws?.close(); } catch { /* ignore */ }
    },
  };
}

module.exports = { start, normalizeEvent, _ENABLED: ENABLED };
