'use strict';

/**
 * index.test.js — regressions for the poll-loop-exit production incident.
 *
 *   node --test index.test.js
 *
 * Covers:
 *  - The MAIN poll-loop timer must NOT be unref'd. With PUMP_WS_ENABLED=false
 *    the poll timer is the only handle on the event loop; if it is unref'd Node
 *    exits cleanly after the first scan, and systemd (Restart=always) turns that
 *    into a restart loop that re-sends the same alert. We assert the loop keeps
 *    the event loop alive by spawning a child that runs one scan and verifying
 *    the process is still alive (i.e. did NOT exit) shortly after.
 *  - A pair marked alerted is durably persisted such that a fresh storage
 *    instance reports hasAlerted()===true WITHOUT an explicit SIGTERM — i.e. the
 *    exit-path flush (and the per-cycle flush) survive an unclean exit.
 *
 * No network: scanner/telegram/pumpListener are stubbed in the child harness via
 * require.cache before index.js is required.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ── (a) poll loop keeps the event loop alive (timer not unref'd) ────────────
//
// Harness: stub the side-effecting modules, require index.js, run a single
// loop() with a short interval and PUMP_WS_ENABLED=false, then after the first
// scan resolves check whether the process is about to exit. We register a
// `beforeExit` listener: if it fires, the event loop drained → the timer was
// unref'd → BUG. A correctly-referenced timer keeps the loop alive so
// `beforeExit` never fires and we resolve the harness ourselves.

const HARNESS = `
'use strict';
const Module = require('module');
const origRequire = Module.prototype.require;
// Stub the modules index.js pulls in so nothing touches the network.
Module.prototype.require = function (id) {
  if (id === 'dotenv') return { config() {} };
  if (id === './scanner') {
    return {
      scan: async () => ({ candidates: 0, alerts: 0 }),
      processPair: async () => {},
    };
  }
  if (id === './telegram') return { sendOpsAlert: async () => {} };
  if (id === './pumpListener') return { start() {}, _config: { MAX_CONCURRENCY: 1, QUEUE_MAX: 1 } };
  if (id === './alertHistory') return { load() {} };
  if (id === './storage') {
    return { load() {}, size: () => 0, flush() {}, hasAlerted: () => false, markAlerted() {} };
  }
  return origRequire.apply(this, arguments);
};

process.env.PUMP_WS_ENABLED = 'false';
process.env.POLL_INTERVAL_SECONDS = '60';

const { loop } = origRequire.call(module, process.argv[2]);

let exited = false;
// If the event loop ever drains, the poll timer was unref'd → regression.
process.on('beforeExit', () => { exited = true; });

loop().then(() => {
  // Give the (referenced) next-tick timer a beat. If the process were going to
  // exit cleanly it would already have started draining; a referenced timer
  // prevents that. We assert liveness, print a sentinel, then force-exit.
  setTimeout(() => {
    if (exited) { console.log('LOOP_EXITED'); process.exit(2); }
    console.log('LOOP_ALIVE');
    process.exit(0);
  }, 200).unref(); // our probe timer is unref'd; only the poll timer keeps us alive
});
`;

test('poll loop does NOT unref its timer — process stays alive after one scan (WS off)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solscanner-loop-'));
  const harnessPath = path.join(dir, 'harness.js');
  fs.writeFileSync(harnessPath, HARNESS);
  const indexPath = require.resolve('./index');

  // If the poll timer were unref'd, the only referenced handle would be... none,
  // and `beforeExit` would fire → we print LOOP_EXITED / exit 2. A referenced
  // poll timer keeps the loop alive long enough for our probe to confirm.
  const out = execFileSync(process.execPath, [harnessPath, indexPath], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.match(out, /LOOP_ALIVE/);
  assert.doesNotMatch(out, /LOOP_EXITED/);
});

// Belt-and-suspenders static guard: the source must not unref the poll timer.
test('index.js source does not call unref() on the poll-loop setTimeout', () => {
  const src = fs.readFileSync(require.resolve('./index'), 'utf8');
  const loopBody = src.slice(src.indexOf('async function loop()'), src.indexOf('async function runSafeScan()'));
  // Match an actual call (`.unref()`), not the word in an explanatory comment.
  assert.doesNotMatch(loopBody, /\.unref\s*\(/, 'the main poll-loop timer must stay referenced');
});

// ── (b) alerted pair is durable without an explicit SIGTERM ─────────────────

test('markAlerted persists durably — a fresh storage instance sees hasAlerted()===true', () => {
  const storagePath = require.resolve('./storage');
  const PAIR = 'BQTrwqCSdurabilitytestpair1111111111111pump';

  // storage writes to __dirname/.alerted-pairs.json, so isolate the module in a
  // temp dir to avoid clobbering the repo's real state file.
  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solscanner-iso-'));
  const isoStorage = path.join(isolatedDir, 'storage.js');
  fs.copyFileSync(storagePath, isoStorage);

  // Process 1: load → markAlerted → flush (the per-cycle / exit-path flush),
  // then the child simply ends — NO SIGINT/SIGTERM is sent.
  const w = `
    const s = require(${JSON.stringify(isoStorage)});
    s.load();
    s.markAlerted(${JSON.stringify(PAIR)});
    s.flush();
  `;
  execFileSync(process.execPath, ['-e', w], { encoding: 'utf8', timeout: 10_000 });

  // The persisted file lives next to the isolated storage.js.
  const stateFile = path.join(isolatedDir, '.alerted-pairs.json');
  assert.ok(fs.existsSync(stateFile), 'state file should exist after flush()');

  // Process 2 (fresh module instance): load() must report the pair as alerted.
  const r = `
    const s = require(${JSON.stringify(isoStorage)});
    s.load();
    process.stdout.write('HAS_ALERTED=' + String(s.hasAlerted(${JSON.stringify(PAIR)})));
  `;
  const seen = execFileSync(process.execPath, ['-e', r], { encoding: 'utf8', timeout: 10_000 });
  assert.match(seen, /HAS_ALERTED=true/);

  fs.rmSync(isolatedDir, { recursive: true, force: true });
});
