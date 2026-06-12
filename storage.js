'use strict';

/**
 * storage.js
 * Tracks alerted (and definitively-rugged) pair addresses to prevent
 * duplicate alerts. Persists to a local JSON file between restarts.
 *
 * F10: entries are stored as { pairAddress: firstSeenTs } and pruned to a
 * rolling window (default 24h, never below MAX_PAIR_AGE_MINUTES). A pair
 * older than the freshness window can never re-enter the new-pair filter, so
 * keeping it in the dedup set forever is wasted memory + a growing file. The
 * window is clamped so it always exceeds the pair-age filter — pruning can
 * never make an in-window pair re-alertable.
 *
 * Writes are debounced (async) instead of a full synchronous rewrite per
 * alert, removing an fsync stall from the hot path.
 */

const fs   = require('fs');
const path = require('path');

const STORAGE_FILE = path.join(__dirname, '.alerted-pairs.json');

const MAX_PAIR_AGE_MINUTES = parseInt(process.env.MAX_PAIR_AGE_MINUTES, 10) || 30;
const PRUNE_WINDOW_HOURS   = parseInt(process.env.DEDUP_WINDOW_HOURS, 10)   || 24;
// Never prune below the freshness window or a pair could be re-alerted.
const PRUNE_WINDOW_MS = Math.max(
  PRUNE_WINDOW_HOURS * 60 * 60 * 1000,
  MAX_PAIR_AGE_MINUTES * 60 * 1000,
);

const WRITE_DEBOUNCE_MS = 2_000;

/** @type {Map<string, number>} pairAddress -> firstSeen epoch ms */
let alertedPairs = new Map();
let _writeTimer = null;

/**
 * Load persisted pair addresses from disk (call once at startup).
 * Accepts both the new object form and the legacy array form.
 */
function load() {
  try {
    if (fs.existsSync(STORAGE_FILE)) {
      const raw  = fs.readFileSync(STORAGE_FILE, 'utf8');
      const data = JSON.parse(raw);
      alertedPairs = new Map();
      if (Array.isArray(data)) {
        // Legacy format: no timestamps. Seed with "now" so they age out
        // gracefully under the new prune window.
        const now = Date.now();
        for (const addr of data) alertedPairs.set(addr, now);
      } else if (data && typeof data === 'object') {
        for (const [addr, ts] of Object.entries(data)) {
          alertedPairs.set(addr, typeof ts === 'number' ? ts : Date.now());
        }
      }
      _prune();
      console.log(`[Storage] Loaded ${alertedPairs.size} previously alerted pair(s).`);
    } else {
      console.log('[Storage] No previous state found — starting fresh.');
    }
  } catch (err) {
    console.warn('[Storage] Could not load alerted pairs:', err.message);
  }
}

/** Drop entries older than the prune window. */
function _prune() {
  const cutoff = Date.now() - PRUNE_WINDOW_MS;
  for (const [addr, ts] of alertedPairs) {
    if (ts < cutoff) alertedPairs.delete(addr);
  }
}

/** Serialise the current set (called by the debounced flush + on shutdown). */
function _flush() {
  try {
    const obj = Object.fromEntries(alertedPairs);
    fs.writeFileSync(STORAGE_FILE, JSON.stringify(obj));
  } catch (err) {
    console.warn('[Storage] Could not save alerted pairs:', err.message);
  }
}

/** Debounced async write — batches rapid writes within WRITE_DEBOUNCE_MS. */
function _scheduleSave() {
  if (_writeTimer) return;
  _writeTimer = setTimeout(() => {
    _writeTimer = null;
    _flush();
  }, WRITE_DEBOUNCE_MS);
  if (typeof _writeTimer.unref === 'function') _writeTimer.unref();
}

/**
 * Check whether a pair has already been alerted.
 * @param {string} pairAddress
 * @returns {boolean}
 */
function hasAlerted(pairAddress) {
  return alertedPairs.has(pairAddress);
}

/**
 * Mark a pair as alerted and schedule a debounced persist.
 * @param {string} pairAddress
 */
function markAlerted(pairAddress) {
  if (!alertedPairs.has(pairAddress)) alertedPairs.set(pairAddress, Date.now());
  _prune();
  _scheduleSave();
}

/**
 * Total number of unique pairs tracked.
 * @returns {number}
 */
function size() {
  return alertedPairs.size;
}

/** Force an immediate synchronous flush (e.g. on shutdown). */
function flush() {
  if (_writeTimer) { clearTimeout(_writeTimer); _writeTimer = null; }
  _flush();
}

module.exports = { load, hasAlerted, markAlerted, size, flush };
