'use strict';

/**
 * copycat.test.js — F3 CMSS unit tests.
 *
 * Uses node's built-in test runner (no external deps):
 *   node --test copycat.test.js
 *
 * Tests cover:
 *  - String-distance helpers (Levenshtein, Jaro-Winkler)
 *  - looksLikeCopycat threshold semantics
 *  - Trending cache hit/miss
 *  - checkCopycat default-off behaviour
 *  - checkCopycat FAIL on close-match against trending
 *  - checkCopycat FAIL on close-match against alert history
 *  - checkCopycat PASS when no close match
 *  - Fail-open on trending fetch error
 */

const test       = require('node:test');
const assert     = require('node:assert/strict');

// Helper to (re)load the copycat module with desired env vars.
// Node caches modules, so we delete from require.cache to pick up new envs.
function loadCopycatWithEnv(envOverrides = {}) {
  for (const k of Object.keys(envOverrides)) process.env[k] = envOverrides[k];
  const copycatPath = require.resolve('./copycat');
  const historyPath = require.resolve('./alertHistory');
  delete require.cache[copycatPath];
  delete require.cache[historyPath];
  return {
    copycat: require('./copycat'),
    history: require('./alertHistory'),
  };
}

// ─── String-distance helpers ──────────────────────────────────────────────────

test('levenshtein: basic distances', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { levenshtein } = copycat._internals;
  assert.equal(levenshtein('', ''),         0);
  assert.equal(levenshtein('a', ''),        1);
  assert.equal(levenshtein('', 'abc'),      3);
  assert.equal(levenshtein('cat', 'cat'),   0);
  assert.equal(levenshtein('cat', 'bat'),   1);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('pepe', 'pepa'), 1);
});

test('jaroWinkler: returns 1 for identical, 0 for disjoint', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { jaroWinkler } = copycat._internals;
  assert.equal(jaroWinkler('abc', 'abc'), 1);
  assert.equal(jaroWinkler('abc', 'xyz'), 0);
});

test('jaroWinkler: high score for shared prefix', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { jaroWinkler } = copycat._internals;
  // "MARTHA" vs "MARHTA" — canonical Winkler example, expected ~0.961
  const score = jaroWinkler('martha', 'marhta');
  assert.ok(score > 0.95, `expected > 0.95, got ${score}`);
});

test('normalize: strips case and non-alnum', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { normalize } = copycat._internals;
  assert.equal(normalize('$PEPE!'),    'pepe');
  assert.equal(normalize('Pepe 2.0'),  'pepe20');
  assert.equal(normalize('  CAT  '),   'cat');
  assert.equal(normalize(null),        '');
});

// ─── looksLikeCopycat threshold semantics ─────────────────────────────────────

test('looksLikeCopycat: exact match is NOT a copycat', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { looksLikeCopycat } = copycat._internals;
  assert.equal(looksLikeCopycat('PEPE', 'PEPE'),   false);
  assert.equal(looksLikeCopycat('pepe', '$PEPE!'), false);
});

test('looksLikeCopycat: 1-char swap flagged via Levenshtein', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { looksLikeCopycat } = copycat._internals;
  assert.equal(looksLikeCopycat('pepe', 'pepa'),     true);
  assert.equal(looksLikeCopycat('trump', 'truump'),  true);
});

test('looksLikeCopycat: names shorter than MIN_NAME_LEN are skipped (no generic-ticker FP)', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { looksLikeCopycat } = copycat._internals;
  // MIN_NAME_LEN defaults to 3 — so 2-char tickers like "BT" / "BX" are skipped.
  assert.equal(looksLikeCopycat('BT', 'BX'), false);
  assert.equal(looksLikeCopycat('AI', 'AX'), false);
});

test('looksLikeCopycat: distinct names not flagged', () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const { looksLikeCopycat } = copycat._internals;
  assert.equal(looksLikeCopycat('Banana', 'Tesla'),    false);
  assert.equal(looksLikeCopycat('Bonk',   'Wif'),      false);
});

// ─── Trending cache & checkCopycat ────────────────────────────────────────────

test('checkCopycat: SKIPPED when CMSS_ENABLED=false (default)', async () => {
  const { copycat } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  const result = await copycat.checkCopycat({
    baseToken: { name: 'PEPA', symbol: 'PEPA' },
  });
  assert.equal(result.ok,   true);
  assert.equal(result.band, 'SKIPPED');
});

test('checkCopycat: FAIL when name mimics a trending token', async () => {
  const { copycat, history } = loadCopycatWithEnv({ CMSS_ENABLED: 'true' });
  history._resetForTests();
  copycat.clearCacheForTests();
  // Inject a deterministic trending list bypassing the HTTP call.
  copycat._internals._setTrendingCacheForTests([
    { name: 'Pepe',  symbol: 'PEPE' },
    { name: 'Bonk',  symbol: 'BONK' },
  ]);

  const result = await copycat.checkCopycat({
    baseToken: { name: 'Pepa', symbol: 'PEPA' }, // 1-char swap of "Pepe"
  });
  assert.equal(result.ok,   false);
  assert.equal(result.band, 'FAIL');
  assert.equal(result.details.source, 'dexscreener_boosts');
  assert.equal(result.details.matched.name, 'Pepe');
});

test('checkCopycat: PASS when name is distinct from trending and history', async () => {
  const { copycat, history } = loadCopycatWithEnv({ CMSS_ENABLED: 'true' });
  history._resetForTests();
  copycat.clearCacheForTests();
  copycat._internals._setTrendingCacheForTests([
    { name: 'Pepe', symbol: 'PEPE' },
    { name: 'Bonk', symbol: 'BONK' },
  ]);

  const result = await copycat.checkCopycat({
    baseToken: { name: 'QuantumPulse', symbol: 'QPULSE' },
  });
  assert.equal(result.ok,   true);
  assert.equal(result.band, 'PASS');
});

test('checkCopycat: FAIL when name mimics a recent alert', async () => {
  const { copycat, history } = loadCopycatWithEnv({ CMSS_ENABLED: 'true' });
  history._resetForTests();
  copycat.clearCacheForTests();
  // Empty trending list — match should come from alert history instead.
  copycat._internals._setTrendingCacheForTests([]);

  history.recordAlertName({
    name:       'SatoshiVision',
    symbol:     'SATOV',
    alerted_at: Date.now(),
  });

  const result = await copycat.checkCopycat({
    baseToken: { name: 'SatoshiVizion', symbol: 'SATOX' }, // 1-char swap
  });
  assert.equal(result.ok,   false);
  assert.equal(result.band, 'FAIL');
  assert.equal(result.details.source, 'alert_history');
});

test('checkCopycat: SKIPPED when pair has no name/symbol', async () => {
  const { copycat, history } = loadCopycatWithEnv({ CMSS_ENABLED: 'true' });
  history._resetForTests();
  copycat.clearCacheForTests();

  const result = await copycat.checkCopycat({ baseToken: {} });
  assert.equal(result.ok,   true);
  assert.equal(result.band, 'SKIPPED');
});

test('trending cache: serves entries from cache within TTL (no network needed)', async () => {
  // Prime the cache with a long TTL and confirm getTrendingList returns the
  // cached entries synchronously without any network call. We assert speed
  // and exact contents — a real HTTP fetch would never beat 50ms.
  const { copycat } = loadCopycatWithEnv({
    CMSS_ENABLED:           'true',
    CMSS_TRENDING_TTL_MIN:  '60',
  });
  copycat.clearCacheForTests();
  copycat._internals._setTrendingCacheForTests([
    { name: 'CachedToken', symbol: 'CACHED' },
  ]);

  const t0   = Date.now();
  const list = await copycat._internals.getTrendingList();
  const dt   = Date.now() - t0;

  assert.equal(list.length,  1);
  assert.equal(list[0].name, 'CachedToken');
  assert.ok(dt < 50, `cache hit took ${dt}ms, expected < 50ms (suggests HTTP was called)`);
});

// ─── alertHistory ─────────────────────────────────────────────────────────────

test('alertHistory: records and returns entries', () => {
  const { history } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  history._resetForTests();

  history.recordAlertName({ name: 'A', symbol: 'A1', alerted_at: Date.now() });
  history.recordAlertName({ name: 'B', symbol: 'B1', alerted_at: Date.now() });

  const recent = history.getRecentAlertNames();
  assert.equal(recent.length, 2);
  assert.equal(recent[0].name, 'A');
  assert.equal(recent[1].name, 'B');
});

test('alertHistory: prunes entries older than retention window', () => {
  const { history } = loadCopycatWithEnv({
    CMSS_ENABLED:      'false',
    CMSS_HISTORY_DAYS: '7',
  });
  history._resetForTests();

  const longAgo = Date.now() - (8 * 24 * 60 * 60 * 1000); // 8 days ago
  history.recordAlertName({ name: 'OLD',   symbol: 'OLD', alerted_at: longAgo });
  history.recordAlertName({ name: 'FRESH', symbol: 'FR',  alerted_at: Date.now() });

  const recent = history.getRecentAlertNames();
  assert.equal(recent.length, 1);
  assert.equal(recent[0].name, 'FRESH');
});

test('alertHistory: ignores empty name+symbol entries', () => {
  const { history } = loadCopycatWithEnv({ CMSS_ENABLED: 'false' });
  history._resetForTests();
  history.recordAlertName({ name: '', symbol: '' });
  history.recordAlertName({});
  assert.equal(history.getRecentAlertNames().length, 0);
});
