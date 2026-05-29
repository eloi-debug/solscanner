'use strict';

/**
 * alertHistory.js
 * Persistent record of name/symbol of each alerted token, used by
 * F3 CMSS copycat detection. JSON-backed (same pattern as storage.js)
 * to avoid adding a native SQLite dependency.
 *
 * Schema (in-memory + on-disk):
 *   { entries: [{ name, symbol, alerted_at }, ...] }
 *
 * Retention:
 *   - Entries older than CMSS_HISTORY_DAYS (default 7) are pruned on every write
 *   - Total entries capped at CMSS_HISTORY_MAX (default 500); oldest pruned first
 */

const fs   = require('fs');
const path = require('path');

const STORAGE_FILE = path.join(__dirname, '.alert-history.json');

const HISTORY_DAYS = parseInt(process.env.CMSS_HISTORY_DAYS, 10) || 7;
const HISTORY_MAX  = parseInt(process.env.CMSS_HISTORY_MAX,  10) || 500;
const HISTORY_MS   = HISTORY_DAYS * 24 * 60 * 60 * 1000;

/** @type {Array<{name: string, symbol: string, alerted_at: number}>} */
let entries = [];
let loaded  = false;

function load() {
  try {
    if (fs.existsSync(STORAGE_FILE)) {
      const raw  = fs.readFileSync(STORAGE_FILE, 'utf8');
      const data = JSON.parse(raw);
      entries = Array.isArray(data?.entries) ? data.entries : [];
      console.log(`[AlertHistory] Loaded ${entries.length} historical alert(s).`);
    } else {
      entries = [];
      console.log('[AlertHistory] No previous history — starting fresh.');
    }
  } catch (err) {
    console.warn('[AlertHistory] Could not load:', err.message);
    entries = [];
  }
  loaded = true;
}

function _ensureLoaded() {
  if (!loaded) load();
}

function _prune() {
  const cutoff = Date.now() - HISTORY_MS;
  entries = entries.filter((e) => typeof e.alerted_at === 'number' && e.alerted_at >= cutoff);
  if (entries.length > HISTORY_MAX) {
    entries.sort((a, b) => b.alerted_at - a.alerted_at);
    entries = entries.slice(0, HISTORY_MAX);
  }
}

function save() {
  try {
    fs.writeFileSync(STORAGE_FILE, JSON.stringify({ entries }, null, 2));
  } catch (err) {
    console.warn('[AlertHistory] Could not save:', err.message);
  }
}

/**
 * Append a new alert to history. Soft-fails — never throws.
 * @param {{name?: string, symbol?: string, alerted_at?: number}} entry
 */
function recordAlertName(entry) {
  try {
    _ensureLoaded();
    const name   = entry?.name   ? String(entry.name)   : '';
    const symbol = entry?.symbol ? String(entry.symbol) : '';
    if (!name && !symbol) return;
    entries.push({
      name,
      symbol,
      alerted_at: typeof entry.alerted_at === 'number' ? entry.alerted_at : Date.now(),
    });
    _prune();
    save();
  } catch (err) {
    console.warn('[AlertHistory] recordAlertName failed:', err.message);
  }
}

/**
 * Return a copy of all alert records within the retention window.
 * @returns {Array<{name: string, symbol: string, alerted_at: number}>}
 */
function getRecentAlertNames() {
  _ensureLoaded();
  _prune();
  return entries.slice();
}

/** Test helper — wipe in-memory state. */
function _resetForTests() {
  entries = [];
  loaded  = true;
}

module.exports = {
  load,
  recordAlertName,
  getRecentAlertNames,
  _resetForTests,
};
