'use strict';

/**
 * index.js
 * Entry point. Loads environment, initialises storage,
 * and starts the polling loop.
 */

require('dotenv').config();

const { scan }  = require('./scanner');
const { load, size } = require('./storage');
const { load: loadHistory } = require('./alertHistory');
const {
  MIN_LIQUIDITY_USD,
  MIN_VOLUME_5M,
  MIN_TX_COUNT_5M,
  MAX_PAIR_AGE_MINUTES,
} = require('./filters');

const POLL_INTERVAL_SECONDS = parseInt(process.env.POLL_INTERVAL_SECONDS, 10) || 60;

// ─── Validation ───────────────────────────────────────────────────────────────

function validateEnv() {
  const warnings = [];
  if (!process.env.TELEGRAM_BOT_TOKEN) warnings.push('TELEGRAM_BOT_TOKEN is not set');
  if (!process.env.TELEGRAM_CHAT_ID)   warnings.push('TELEGRAM_CHAT_ID is not set');
  if (warnings.length) {
    warnings.forEach((w) => console.warn(`[Config] ⚠️  ${w} — alerts will be skipped`));
  }

  // Digest recorder is optional but easy to forget. When it's not wired,
  // solscanner runs fine but the scanner-digest DB stays empty for Solana,
  // which in turn starves CEBER (F2) of rugged-cohort history and keeps it
  // permanently in cold start. Surface a loud one-liner at boot so the
  // operator notices.
  if (!process.env.DIGEST_RECORDER_PATH) {
    console.warn(
      '[Config] ⚠️  DIGEST_RECORDER_PATH is not set — Solana alerts will NOT be '
      + 'recorded to the digest DB. CEBER (F2) will stay in cold start until this '
      + 'is wired. Fix: add DIGEST_RECORDER_PATH=/path/to/scanners/digest/src/recorder '
      + 'to .env and restart.'
    );
  } else {
    console.log(`[Config] Digest recorder:  ${process.env.DIGEST_RECORDER_PATH}`);
  }
}

// ─── Start ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('═══════════════════════════════════════════');
  console.log('  🚀  Solana Token Scanner');
  console.log('═══════════════════════════════════════════');

  validateEnv();
  load();        // Load previously alerted pairs from disk
  loadHistory(); // F3 CMSS: load name/symbol alert history

  console.log(`[Config] Poll interval:    ${POLL_INTERVAL_SECONDS}s`);
  console.log(`[Config] Max pair age:     ${MAX_PAIR_AGE_MINUTES} min`);
  console.log(`[Config] Min liquidity:    $${MIN_LIQUIDITY_USD.toLocaleString()}`);
  console.log(`[Config] Min 5m volume:    $${MIN_VOLUME_5M.toLocaleString()}`);
  console.log(`[Config] Min 5m tx count:  ${MIN_TX_COUNT_5M}`);
  console.log(`[Config] Known pairs (DB): ${size()}`);
  console.log(`[Config] CMSS enabled:     ${String(process.env.CMSS_ENABLED || 'false').toLowerCase() === 'true'}`);
  console.log('═══════════════════════════════════════════\n');

  // Run first scan immediately, then on interval.
  await runSafeScan();

  setInterval(runSafeScan, POLL_INTERVAL_SECONDS * 1000);
}

async function runSafeScan() {
  try {
    await scan();
  } catch (err) {
    // Surface unexpected errors without crashing the process.
    console.error('[Main] ❌ Unhandled error in scan cycle:', err.message);
  }
}

main().catch((err) => {
  console.error('[Main] Fatal startup error:', err);
  process.exit(1);
});
