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
 *   - CEBER section renders when present, including cold-start visibility
 *   - MSIS section renders with spec-aligned "MEV Sandwich Intensity" naming
 *     and the new sandwiched_volume_pct line (with count-based fallback)
 *   - CMSS section renders a visible PASS/FAIL line on alerts
 *   - All four are suppressed cleanly when disabled / skipped
 */

const test   = require('node:test');
const assert = require('node:assert/strict');

const {
  buildBcvsSection,
  buildCeberSection,
  buildMsisSection,
  buildCmssSection,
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

test('CEBER: insufficient_history renders a visible cold-start line', () => {
  const out = buildCeberSection({
    enabled: true, ok: true, band: null, penalty: 0,
    skipped_reason: 'insufficient_history',
    details: { rugged_cohorts_compared: 12 },
  });
  assert.match(out, /Creator Eligibility \(CEBER\)/);
  assert.match(out, /Building history/);
  assert.match(out, /12 rugged cohorts learned/);
});

test('CEBER: insufficient_history without cohort count still renders', () => {
  const out = buildCeberSection({
    enabled: true, ok: true, band: null, penalty: 0,
    skipped_reason: 'insufficient_history', details: {},
  });
  assert.match(out, /Creator Eligibility \(CEBER\)/);
  assert.match(out, /Building history — cold start/);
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

test('MSIS: section header is spec-aligned "MEV Sandwich Intensity"', () => {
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
  assert.match(out, /MEV Sandwich Intensity \(MSIS\)/);
  // Confirm the legacy mis-name is gone from the header.
  assert.doesNotMatch(out, /Multi-Swap Insider/);
});

test('MSIS: FAIL band renders sandwich triplets (count fallback) + attackers', () => {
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
  assert.match(out, /Status: 🔴 \*FAIL\*/);
  assert.match(out, /Sandwich triplets: \*5\* in \*100\* txs/);
  assert.match(out, /Attacker wallets: \*2\*/);
  assert.match(out, /Sample slot:/);
  assert.match(out, /-10/);
});

test('MSIS: prefers sandwiched_volume_pct over count when present (spec-aligned)', () => {
  const out = buildMsisSection({
    enabled: true, ok: false, band: 'FAIL', penalty: 10,
    skipped_reason: '',
    details: {
      sandwiched_volume_pct: 47.3,
      incidents: 5,
      txs_inspected: 100,
      attacker_wallets: [],
    },
  });
  assert.match(out, /Sandwiched volume: \*47\.3%\* across \*100\* txs/);
  // When percentage line is present, the count-based fallback must NOT render.
  assert.doesNotMatch(out, /Sandwich triplets:/);
});

test('MSIS: WARN band with single incident, no sample', () => {
  const out = buildMsisSection({
    enabled: true, ok: false, band: 'warn', penalty: 5,
    skipped_reason: '',
    details: { incidents: 1, txs_inspected: 80, attacker_wallets: [] },
  });
  assert.match(out, /Status: 🟡 \*WARN\*/);
  assert.match(out, /Sandwich triplets: \*1\* in \*80\* txs/);
  assert.doesNotMatch(out, /Attacker wallets:/);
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

// ─── CMSS ──────────────────────────────────────────────────

test('CMSS: PASS renders a visible 🪞 PASS line', () => {
  const out = buildCmssSection({ ok: true, band: 'PASS', reason: '', details: {} });
  assert.match(out, /Copycat Check \(CMSS\)/);
  assert.match(out, /Status: 🟢 \*PASS\*/);
  assert.match(out, /distinct from trending/);
});

test('CMSS: PASS (lowercase band) is normalized', () => {
  const out = buildCmssSection({ ok: true, band: 'pass', reason: '', details: {} });
  assert.match(out, /Status: 🟢 \*PASS\*/);
});

test('CMSS: FAIL renders matched name (for completeness; usually filtered)', () => {
  const out = buildCmssSection({
    ok: false, band: 'FAIL', reason: 'levenshtein',
    details: { matched: { name: 'NIKOGE', symbol: 'NIKOGE' } },
  });
  assert.match(out, /Status: 🔴 \*FAIL\*/);
  assert.match(out, /NIKOGE/);
});

test('CMSS: SKIPPED (CMSS_ENABLED=false) suppresses entirely', () => {
  const out = buildCmssSection({ ok: true, band: 'SKIPPED', reason: 'CMSS_ENABLED=false', details: {} });
  assert.equal(out, '');
});

test('CMSS: suppressed when payload missing or empty', () => {
  assert.equal(buildCmssSection(null), '');
  assert.equal(buildCmssSection(undefined), '');
  assert.equal(buildCmssSection({}), '');
});
