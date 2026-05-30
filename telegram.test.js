'use strict';

/**
 * telegram.test.js
 *
 * Unit tests for the risk-modifier renderers in telegram.js.
 * Run with:  node --test telegram.test.js
 *
 * Covers the bugs from the NIKOGE alert:
 *   - BCVS status no longer "UNKNOWN" when band is lowercase OR uppercase
 *   - BCVS reads time_to_grad_seconds (legacy) as well as time_to_grad_s (new)
 *   - "Buy steps: 1000" is now "Curve events: 1000+" when truncated
 *   - CEBER section renders when present
 *   - MSIS section renders when present
 *   - All three are suppressed cleanly when disabled / skipped
 */

const test   = require('node:test');
const assert = require('node:assert/strict');

const {
  buildBcvsSection,
  buildCeberSection,
  buildMsisSection,
} = require('./telegram');

// ─── BCVS ───────────────────────────────────────────────────────────────────

test('BCVS: lowercase band ("warn") still renders as WARN (not UNKNOWN)', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'warn', penalty: 7,
    details: { time_to_grad_seconds: 300, steps_to_grad: 200 },
  });
  assert.match(out, /Status: 🟡 \*WARN\*/);
  assert.doesNotMatch(out, /UNKNOWN/);
});

test('BCVS: uppercase band ("FAIL") renders correctly', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'FAIL', penalty: 15,
    details: { time_to_grad_s: 30, steps_to_grad: 40 },
  });
  assert.match(out, /Status: 🔴 \*FAIL\*/);
  assert.match(out, /-15/);
});

test('BCVS: reads legacy time_to_grad_seconds key', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'PASS', penalty: 0,
    details: { time_to_grad_seconds: 125, steps_to_grad: 600 },
  });
  // 125s → "2m 5s"
  assert.match(out, /Time to graduation: \*2m 5s\*/);
});

test('BCVS: reads new time_to_grad_s key', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'PASS', penalty: 0,
    details: { time_to_grad_s: 45, steps_to_grad: 600 },
  });
  assert.match(out, /Time to graduation: \*45s\*/);
});

test('BCVS: "Buy steps" is now "Curve events", and truncation shows "+"', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'warn', penalty: 7,
    details: { time_to_grad_s: 200, steps_to_grad: 1000, steps_truncated: true },
  });
  assert.match(out, /Curve events: +\*1000\+\*/);
  assert.doesNotMatch(out, /Buy steps/);
});

test('BCVS: no "+" when not truncated', () => {
  const out = buildBcvsSection({
    enabled: true, ok: true, band: 'pass', penalty: 0,
    details: { time_to_grad_s: 200, steps_to_grad: 472, steps_truncated: false },
  });
  assert.match(out, /Curve events: +\*472\*/);
});

test('BCVS: suppressed when not pump.fun', () => {
  const out = buildBcvsSection({
    enabled: true, ok: false, band: '', penalty: 0,
    skipped_reason: 'not_pumpfun', details: {},
  });
  assert.equal(out, '');
});

test('BCVS: suppressed when disabled', () => {
  const out = buildBcvsSection({
    enabled: false, ok: true, band: null, penalty: 0,
    skipped_reason: 'disabled', details: {},
  });
  assert.equal(out, '');
});

test('BCVS: suppressed when payload missing', () => {
  assert.equal(buildBcvsSection(null), '');
  assert.equal(buildBcvsSection(undefined), '');
});

// ─── CEBER ──────────────────────────────────────────────────────────────────

test('CEBER: FAIL band renders full block with overlap + matches', () => {
  const out = buildCeberSection({
    enabled: true, ok: false, band: 'FAIL', penalty: 12,
    skipped_reason: '',
    details: {
      overlap_pct: 35,
      overlap_count: 7,
      buyers_sampled: 20,
      rugged_cohorts_compared: 50,
      matched_rugs: ['ABCDEFGHIJ', 'KLMNOPQRST'],
    },
  });
  assert.match(out, /Creator Eligibility \(CEBER\)/);
  assert.match(out, /Status: 🔴 \*FAIL\*/);
  assert.match(out, /Rugged-buyer overlap: \*35\.0%\* \(7 wallets\)/);
  assert.match(out, /Sample: \*20\* buyers vs \*50\* rugged cohorts/);
  assert.match(out, /-12/);
});

test('CEBER: suppressed on insufficient_history (cold start)', () => {
  const out = buildCeberSection({
    enabled: true, ok: true, band: null, penalty: 0,
    skipped_reason: 'insufficient_history', details: {},
  });
  assert.equal(out, '');
});

test('CEBER: suppressed when disabled', () => {
  const out = buildCeberSection({
    enabled: false, ok: true, band: null, penalty: 0,
    skipped_reason: 'disabled', details: {},
  });
  assert.equal(out, '');
});

test('CEBER: suppressed when payload missing', () => {
  assert.equal(buildCeberSection(null), '');
  assert.equal(buildCeberSection({}), '');
});

// ─── MSIS ───────────────────────────────────────────────────────────────────

test('MSIS: FAIL band renders incidents + wallets', () => {
  const out = buildMsisSection({
    enabled: true, ok: false, band: 'FAIL', penalty: 10,
    skipped_reason: '',
    details: {
      incidents: 5,
      txs_inspected: 100,
      attacker_wallets: ['11111111aaaaaaaa', '22222222bbbbbbbb'],
      sample_incident: { slot: 312345678 },
    },
  });
  assert.match(out, /Multi-Swap Insider \(MSIS\)/);
  assert.match(out, /Status: 🔴 \*FAIL\*/);
  assert.match(out, /Insider incidents: \*5\* in \*100\* txs/);
  assert.match(out, /Wallets: \*2\*/);
  assert.match(out, /Sample slot:/);
  assert.match(out, /-10/);
});

test('MSIS: WARN band with single incident, no sample', () => {
  const out = buildMsisSection({
    enabled: true, ok: false, band: 'warn', penalty: 5,
    skipped_reason: '',
    details: { incidents: 1, txs_inspected: 80, attacker_wallets: [] },
  });
  assert.match(out, /Status: 🟡 \*WARN\*/);
  assert.match(out, /Insider incidents: \*1\* in \*80\* txs/);
  assert.doesNotMatch(out, /Wallets:/);
  assert.doesNotMatch(out, /Sample slot:/);
});

test('MSIS: suppressed when disabled', () => {
  const out = buildMsisSection({
    enabled: false, ok: true, band: null, penalty: 0,
    skipped_reason: 'disabled', details: {},
  });
  assert.equal(out, '');
});

test('MSIS: suppressed when payload missing', () => {
  assert.equal(buildMsisSection(null), '');
  assert.equal(buildMsisSection({}), '');
});
