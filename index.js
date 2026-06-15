'use strict';

/**
 * index.js
 * Entry point. Loads environment, initialises storage,
 * and starts the polling loop.
 */

require('dotenv').config();

const { scan, processPair } = require('./scanner');
const { load, size, flush } = require('./storage');
const { load: loadHistory } = require('./alertHistory');
const { sendOpsAlert } = require('./telegram');
const pumpListener = require('./pumpListener');
const {
  MIN_LIQUIDITY_USD,
  MIN_VOLUME_5M,
  MIN_TX_COUNT_5M,
  MAX_PAIR_AGE_MINUTES,
} = require('./filters');

const POLL_INTERVAL_SECONDS = parseInt(process.env.POLL_INTERVAL_SECONDS, 10) || 60;
// F12: number of consecutive empty ticks (no candidates from ANY source)
// before sending one edge-triggered ops warning.
const EMPTY_FEED_TICKS = parseInt(process.env.EMPTY_FEED_ALARM_TICKS, 10) || 5;

// F12 state: consecutive empty ticks + edge-trigger latch so the alarm fires
// once on the way into a stall (and once on recovery), not every tick.
let _emptyTicks = 0;
let _emptyAlarmActive = false;
// Candidates seen via the PumpPortal WS since the last tick — counts the WS as
// a live discovery source so a working WS suppresses the empty-feed alarm.
let _wsCandidatesSinceTick = 0;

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
  console.log(`[Config] PumpPortal WS:    ${String(process.env.PUMP_WS_ENABLED || 'false').toLowerCase() === 'true'}`);
  console.log(`[Config] PumpWS limiter:   max concurrency ${pumpListener._config.MAX_CONCURRENCY}, queue cap ${pumpListener._config.QUEUE_MAX}`);
  console.log('═══════════════════════════════════════════\n');

  // B3: start the PumpPortal WS listener (no-op when PUMP_WS_ENABLED=false).
  // It feeds the same filter→rugscan→alert→dedup path as the poll loop.
  pumpListener.start({
    onPair: async (pair) => {
      try { await processPair(pair); }
      catch (err) { console.warn(`[PumpWS] processPair errored: ${err.message}`); }
    },
    onCandidate: () => { _wsCandidatesSinceTick++; },
  });

  // F2: self-rescheduling loop — the next tick is only armed after the current
  // scan resolves, so scans can never overlap (no shared-state corruption,
  // no duplicate rugscan POSTs). Effective cadence becomes
  // interval + scan_duration, which is the correct trade-off.
  loop();
}

async function loop() {
  await runSafeScan();
  // F10 durability: persist the dedup set between ticks so an alerted pair is
  // never lost on an unclean exit (the debounced write may not have fired yet).
  try { flush(); } catch { /* never throw from the loop */ }
  // The poll timer is the ONLY handle keeping the event loop alive when
  // PUMP_WS_ENABLED=false. It MUST stay referenced — an unref'd timer let Node
  // exit cleanly after the first scan, which under systemd Restart=always
  // produced a restart loop that re-sent the same alert every few seconds.
  setTimeout(loop, POLL_INTERVAL_SECONDS * 1000);
}

async function runSafeScan() {
  try {
    const result = await scan();
    checkEmptyFeed(result);
  } catch (err) {
    // Surface unexpected errors without crashing the process.
    console.error('[Main] ❌ Unhandled error in scan cycle:', err.message);
  }
}

/**
 * F12: edge-triggered empty-feed alarm. If neither discovery source (the
 * DexScreener poll nor the PumpPortal WS) produced any candidates for
 * EMPTY_FEED_TICKS consecutive ticks, send ONE ops warning. Recovery sends
 * one "feed recovered" note. Avoids both silent outages and alarm spam.
 */
function checkEmptyFeed(result) {
  const candidates = (result?.candidates ?? 0) + _wsCandidatesSinceTick;
  _wsCandidatesSinceTick = 0;

  if (candidates > 0) {
    if (_emptyAlarmActive) {
      _emptyAlarmActive = false;
      sendOpsAlert(`feed recovered — ${candidates} candidate(s) seen this tick.`).catch(() => {});
    }
    _emptyTicks = 0;
    return;
  }

  _emptyTicks++;
  if (_emptyTicks >= EMPTY_FEED_TICKS && !_emptyAlarmActive) {
    _emptyAlarmActive = true;
    sendOpsAlert(
      `no candidates from any source for ${_emptyTicks} consecutive ticks ` +
      `(~${Math.round((_emptyTicks * POLL_INTERVAL_SECONDS) / 60)} min). ` +
      `Possible DexScreener outage/429 or WS down — scanner is alive but seeing nothing.`
    ).catch(() => {});
  }
}

// Flush the debounced dedup set on shutdown so no in-flight write is lost.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { flush(); } catch { /* ignore */ }
    process.exit(0);
  });
}

// Durability against ANY exit, not just signals: an 'exit' handler can only run
// synchronous code, and flush() uses writeFileSync, so this persists the dedup
// set even on a stray exit-0 or process.exit() that bypasses the signal paths.
process.on('exit', () => {
  try { flush(); } catch { /* ignore */ }
});

// Defense in depth: a stray rejection/exception must degrade safely with the
// dedup set intact rather than silently exiting and re-alerting on restart.
process.on('unhandledRejection', (reason) => {
  console.error('[Main] ❌ Unhandled promise rejection:', reason);
  try { flush(); } catch { /* ignore */ }
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  console.error('[Main] ❌ Uncaught exception:', err);
  try { flush(); } catch { /* ignore */ }
  process.exit(1);
});

// Only auto-start when run directly (`node index.js`). When required by a test
// the loop/handlers are exercised explicitly without booting the poller.
if (require.main === module) {
  main().catch((err) => {
    console.error('[Main] Fatal startup error:', err);
    process.exit(1);
  });
}

module.exports = { loop, runSafeScan, main };
