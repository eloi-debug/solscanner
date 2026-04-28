'use strict';

/**
 * storage.js
 * Tracks alerted pair addresses to prevent duplicate alerts.
 * Persists to a local JSON file between restarts.
 */

const fs   = require('fs');
const path = require('path');

const STORAGE_FILE = path.join(__dirname, '.alerted-pairs.json');

/** @type {Set<string>} */
let alertedPairs = new Set();

/**
 * Load persisted pair addresses from disk (call once at startup).
 */
function load() {
  try {
    if (fs.existsSync(STORAGE_FILE)) {
      const raw  = fs.readFileSync(STORAGE_FILE, 'utf8');
      const list = JSON.parse(raw);
      alertedPairs = new Set(Array.isArray(list) ? list : []);
      console.log(`[Storage] Loaded ${alertedPairs.size} previously alerted pair(s).`);
    } else {
      console.log('[Storage] No previous state found — starting fresh.');
    }
  } catch (err) {
    console.warn('[Storage] Could not load alerted pairs:', err.message);
  }
}

/**
 * Persist current set to disk (called automatically after each write).
 */
function save() {
  try {
    fs.writeFileSync(STORAGE_FILE, JSON.stringify([...alertedPairs], null, 2));
  } catch (err) {
    console.warn('[Storage] Could not save alerted pairs:', err.message);
  }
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
 * Mark a pair as alerted and persist.
 * @param {string} pairAddress
 */
function markAlerted(pairAddress) {
  alertedPairs.add(pairAddress);
  save();
}

/**
 * Total number of unique pairs tracked.
 * @returns {number}
 */
function size() {
  return alertedPairs.size;
}

module.exports = { load, hasAlerted, markAlerted, size };
