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

// ─── Backpressure config ────────────────────────────────────────────────────
// PumpPortal's subscribeNewToken is a firehose — it emits an event for EVERY
// new Pump.fun token (dozens/sec). Dispatching a scan per message with no cap
// saturated the event loop/memory on a shared VM and flooded rugscan +
// DexScreener. These bound the work: at most MAX_CONCURRENCY scans run at once,
// fed from a queue capped at QUEUE_MAX. When the queue is full the oldest
// pending events are dropped so the listener can never outrun downstream.
const MAX_CONCURRENCY = Math.max(1, parseInt(process.env.PUMP_WS_MAX_CONCURRENCY, 10) || 2);
const QUEUE_MAX       = Math.max(1, parseInt(process.env.PUMP_WS_QUEUE_MAX, 10) || 50);
// Throttle the "dropped N events" warning so a sustained firehose doesn't spam
// the log; emit at most once per this window with a running count.
const DROP_LOG_WINDOW_MS = 5_000;
// How long a mint stays in the recent-seen set so the same token isn't queued
// repeatedly while in-flight or just after.
const DEDUP_TTL_MS = 60_000;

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

  // Brand-new PumpPortal creation events carry no real DexScreener USD
  // liquidity yet. Only trust an explicitly-USD field. Do NOT fall back to
  // ev.vSolInBondingCurve — that is a raw SOL amount (not USD); mapping it into
  // liquidity.usd gave zero-liquidity mints a bogus USD value that wrongly
  // passed the min-liquidity filter, turning rejected events into real scans.
  // Default to 0 so the existing min-liquidity gate rejects them correctly; a
  // real USD liquidity arrives later via the DexScreener poll backfill.
  const liquidityUsd =
    ev.liquidity?.usd ?? ev.usd_liquidity ?? ev.liquidityUsd ?? 0;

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
 * Bounded work queue with a concurrency limiter and per-mint dedup.
 *
 * Decouples the WS message handler (which must return immediately) from the
 * downstream scan (slow, rate-limited). Invariants:
 *   - at most `maxConcurrency` workers run `worker(pair)` at any time;
 *   - the pending queue never holds more than `queueMax` items — when full,
 *     the OLDEST pending items are dropped (FIFO eviction) so the newest
 *     events win and memory stays bounded;
 *   - the same mint is never queued/run twice while in-flight or recently
 *     seen (dedup TTL), so a token that keeps re-emitting can't pile up.
 *
 * `enqueue` never throws and never blocks — a full queue just drops.
 */
class WorkQueue {
  constructor({ worker, maxConcurrency, queueMax, dedupTtlMs, onDrop } = {}) {
    this.worker = worker;
    this.maxConcurrency = maxConcurrency;
    this.queueMax = queueMax;
    this.dedupTtlMs = dedupTtlMs;
    this.onDrop = onDrop || (() => {});
    this.queue = [];          // pending pairs (FIFO)
    this.active = 0;          // workers currently running
    this.seen = new Map();    // mint/key -> expiry timestamp (dedup)
  }

  _key(pair) {
    return pair?.baseToken?.address || pair?.pairAddress || null;
  }

  /** Returns true if enqueued, false if dropped (duplicate or queue full). */
  enqueue(pair) {
    const key = this._key(pair);
    if (!key) return false;

    const now = Date.now();
    const exp = this.seen.get(key);
    if (exp && exp > now) return false; // dedup: in-flight or recently seen
    this.seen.set(key, now + this.dedupTtlMs);

    this.queue.push(pair);
    // Bound the queue: drop the OLDEST excess so the newest events survive.
    if (this.queue.length > this.queueMax) {
      const dropped = this.queue.splice(0, this.queue.length - this.queueMax);
      this.onDrop(dropped.length);
    }
    this._pump();
    return true;
  }

  _pump() {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const pair = this.queue.shift();
      this.active++;
      Promise.resolve()
        .then(() => this.worker(pair))
        .catch(() => { /* worker is expected to swallow its own errors */ })
        .finally(() => {
          this.active--;
          // Let the dedup entry expire naturally (TTL) so rapid re-emits of
          // the same mint are suppressed for a short window after completion.
          this._sweep();
          this._pump();
        });
    }
  }

  _sweep() {
    const now = Date.now();
    for (const [k, exp] of this.seen) {
      if (exp <= now) this.seen.delete(k);
    }
  }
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

  // Throttled drop-warning state: accumulate dropped count and flush at most
  // once per DROP_LOG_WINDOW_MS.
  let droppedSinceLog = 0;
  let lastDropLog = 0;
  function noteDropped(n) {
    droppedSinceLog += n;
    const now = Date.now();
    if (now - lastDropLog >= DROP_LOG_WINDOW_MS) {
      console.warn(
        `[PumpWS] queue full — dropped ${droppedSinceLog} event(s) in the last ` +
        `${Math.round((now - lastDropLog) / 1000)}s (queue cap ${QUEUE_MAX}, ` +
        `concurrency ${MAX_CONCURRENCY}). Listener is shedding load to protect downstream.`
      );
      droppedSinceLog = 0;
      lastDropLog = now;
    }
  }

  // Bounded queue feeding processPair via onPair. The WS handler only enqueues;
  // it never awaits the scan, so a slow/flooded downstream can never block the
  // socket or the poll loop.
  const queue = new WorkQueue({
    maxConcurrency: MAX_CONCURRENCY,
    queueMax: QUEUE_MAX,
    dedupTtlMs: DEDUP_TTL_MS,
    onDrop: noteDropped,
    worker: async (pair) => {
      if (typeof onPair !== 'function') return;
      try {
        await onPair(pair);
      } catch (err) {
        console.warn(`[PumpWS] onPair errored for ${pair.pairAddress}: ${err.message}`);
      }
    },
  });

  console.log(
    `[PumpWS] backpressure: max concurrency ${MAX_CONCURRENCY}, queue cap ${QUEUE_MAX} ` +
    `(env PUMP_WS_MAX_CONCURRENCY / PUMP_WS_QUEUE_MAX).`
  );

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

    // Synchronous: parse, normalise, enqueue, return. NEVER await the scan —
    // awaiting here is exactly what let the firehose saturate the VM.
    ws.on('message', (raw) => {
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
        queue.enqueue(pair);
      } catch (err) {
        // enqueue is designed never to throw; guard anyway so a flaky WS frame
        // can never crash the process.
        console.warn(`[PumpWS] enqueue errored for ${pair.pairAddress}: ${err.message}`);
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

module.exports = {
  start,
  normalizeEvent,
  WorkQueue,
  _ENABLED: ENABLED,
  _config: { MAX_CONCURRENCY, QUEUE_MAX, DEDUP_TTL_MS },
};
