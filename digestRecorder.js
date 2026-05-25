'use strict';

/**
 * digestRecorder.js — optional adapter that loads the scanner-digest
 * recorder if it's available on disk, otherwise no-ops.
 *
 * The digest service lives in a sibling repo (eloi-debug/scanners). When
 * both are deployed on the same VM, set DIGEST_RECORDER_PATH in this
 * project's .env, e.g.:
 *
 *     DIGEST_RECORDER_PATH=/home/agencyboldsights/scanners/digest/src/recorder
 *
 * If the env var is unset, or the path doesn't resolve, recordAlert
 * silently becomes a no-op — solscanner continues to run normally without
 * the digest repo being present.
 */

let _impl = null;
let _checked = false;

function load() {
  if (_checked) return _impl;
  _checked = true;
  const p = process.env.DIGEST_RECORDER_PATH;
  if (!p) {
    console.log('[digestRecorder] DIGEST_RECORDER_PATH not set — digest logging disabled.');
    return null;
  }
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const mod = require(p);
    if (typeof mod.recordAlert !== 'function') {
      console.warn(`[digestRecorder] ${p} did not export recordAlert; disabling.`);
      return null;
    }
    _impl = mod;
    console.log(`[digestRecorder] loaded from ${p}`);
    return _impl;
  } catch (err) {
    console.warn(`[digestRecorder] could not load ${p}: ${err.message} — disabling.`);
    return null;
  }
}

function recordAlert(alert) {
  const impl = load();
  if (!impl) return { recorded: false, alertId: null };
  try {
    return impl.recordAlert(alert);
  } catch (err) {
    console.warn('[digestRecorder] recordAlert threw (ignored):', err.message);
    return { recorded: false, alertId: null, error: err.message };
  }
}

module.exports = { recordAlert };
