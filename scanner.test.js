'use strict';

/**
 * scanner.test.js — F4 + F11 unit tests for checkRug verdict logic.
 *
 *   node --test scanner.test.js
 *
 * Covers:
 *  - F11: SAFE_SCORE_THRESHOLD boundary (49 fail / 50 pass; Danger always fail)
 *  - F4: definitive vs transient classification
 *      • real score present       → definitive:true  (eligible for blacklist)
 *      • rugscan unreachable       → definitive:false (retry next tick)
 *      • empty response            → definitive:false (retry next tick)
 *
 * axios is stubbed by replacing post() on the cached module before scanner
 * is required, so no network calls are made.
 */

const test   = require('node:test');
const assert = require('node:assert/strict');

const axios = require('axios');

// Load scanner fresh with a deterministic threshold and a stubbed axios.post.
function loadScannerWithRug(postImpl, env = {}) {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  axios.post = postImpl;
  const p = require.resolve('./scanner');
  delete require.cache[p];
  return require('./scanner');
}

const okResponse = (score, label) => async () => ({
  data: {
    risk: { score, label, checks: [] },
    bundles: null,
    volume_authenticity: null,
    risk_modifiers: {},
  },
});

test('F11: score below threshold → not safe, but definitive', async () => {
  const { checkRug } = loadScannerWithRug(okResponse(49, 'Warning'), { SAFE_SCORE_THRESHOLD: '50' });
  const r = await checkRug('Mint1111111111111111111111111111111111111');
  assert.equal(r.safe, false);
  assert.equal(r.definitive, true);
});

test('F11: score at threshold → safe', async () => {
  const { checkRug } = loadScannerWithRug(okResponse(50, 'Warning'), { SAFE_SCORE_THRESHOLD: '50' });
  const r = await checkRug('Mint2222222222222222222222222222222222222');
  assert.equal(r.safe, true);
  assert.equal(r.definitive, true);
});

test('F11: Danger label always fails even with high score', async () => {
  const { checkRug } = loadScannerWithRug(okResponse(95, 'Danger'), { SAFE_SCORE_THRESHOLD: '50' });
  const r = await checkRug('Mint3333333333333333333333333333333333333');
  assert.equal(r.safe, false);
  assert.equal(r.definitive, true); // a real score present → definitive
});

test('F11: custom SAFE_SCORE_THRESHOLD is honoured', async () => {
  const { checkRug } = loadScannerWithRug(okResponse(70, 'Warning'), { SAFE_SCORE_THRESHOLD: '80' });
  const r = await checkRug('Mint4444444444444444444444444444444444444');
  assert.equal(r.safe, false);
});

test('F4: rugscan unreachable → transient (definitive:false), not safe', async () => {
  const { checkRug } = loadScannerWithRug(async () => { throw new Error('ECONNREFUSED'); });
  const r = await checkRug('Mint5555555555555555555555555555555555555');
  assert.equal(r.safe, false);
  assert.equal(r.definitive, false);
  assert.ok(r.flags.includes('rugscan unreachable'));
});

test('F4: empty response → transient (definitive:false)', async () => {
  const { checkRug } = loadScannerWithRug(async () => ({ data: null }));
  const r = await checkRug('Mint6666666666666666666666666666666666666');
  assert.equal(r.safe, false);
  assert.equal(r.definitive, false);
  assert.ok(r.flags.includes('rugscan returned empty response'));
});

// Restore axios.post after the suite so other test files are unaffected.
test.after(() => { delete require.cache[require.resolve('./scanner')]; });
