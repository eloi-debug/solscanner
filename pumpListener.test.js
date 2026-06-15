'use strict';

/**
 * pumpListener.test.js — backpressure/limiter/dedup tests for the B3
 * PumpPortal WS fix.
 *
 *   node --test pumpListener.test.js
 *
 * Covers the invariants that protect the shared VM from the firehose:
 *  - enqueue beyond QUEUE_MAX drops the OLDEST without growing unbounded;
 *  - concurrency never exceeds the configured cap;
 *  - the same mint is deduped (not queued/run twice within the TTL);
 *  - liquidity mapping no longer trusts vSolInBondingCurve (SOL) as USD.
 */

const test   = require('node:test');
const assert = require('node:assert/strict');

const { WorkQueue, normalizeEvent } = require('./pumpListener');

const tick = () => new Promise((r) => setImmediate(r));
const pairFor = (mint) => ({ baseToken: { address: mint }, pairAddress: mint });

test('queue never grows beyond QUEUE_MAX and drops the oldest', async () => {
  // Worker that blocks until released so items pile up in the queue.
  let release;
  const gate = new Promise((r) => { release = r; });
  let dropped = 0;

  const q = new WorkQueue({
    worker: async () => { await gate; },
    maxConcurrency: 1,
    queueMax: 5,
    dedupTtlMs: 60_000,
    onDrop: (n) => { dropped += n; },
  });

  // Enqueue 100 distinct mints. 1 goes active immediately; the rest queue,
  // and anything beyond the cap is dropped.
  for (let i = 0; i < 100; i++) q.enqueue(pairFor(`mint-${i}`));

  assert.ok(q.queue.length <= 5, `queue should stay <= 5, got ${q.queue.length}`);
  assert.ok(dropped > 0, 'excess events should have been dropped');

  // Oldest-drop policy: the most recently enqueued mint must survive in queue.
  const keys = q.queue.map((p) => p.baseToken.address);
  assert.ok(keys.includes('mint-99'), 'newest event should survive eviction');
  assert.ok(!keys.includes('mint-1'), 'oldest queued event should be evicted');

  release();
  await tick();
});

test('concurrency never exceeds the configured cap', async () => {
  let active = 0;
  let peak = 0;
  const resolvers = [];

  const q = new WorkQueue({
    worker: () => new Promise((resolve) => {
      active++;
      peak = Math.max(peak, active);
      resolvers.push(() => { active--; resolve(); });
    }),
    maxConcurrency: 2,
    queueMax: 100,
    dedupTtlMs: 60_000,
  });

  for (let i = 0; i < 20; i++) q.enqueue(pairFor(`m-${i}`));
  await tick();

  assert.ok(peak <= 2, `peak concurrency ${peak} should not exceed cap 2`);
  assert.equal(active, 2, 'exactly cap workers should be running');

  // Drain: release workers one at a time, each pull should keep cap respected.
  while (resolvers.length) {
    const r = resolvers.shift();
    r();
    await tick();
    assert.ok(active <= 2, `concurrency ${active} exceeded cap during drain`);
  }
  assert.ok(peak <= 2, `final peak ${peak} exceeded cap`);
});

test('same mint is deduped while in-flight / recently seen', async () => {
  let runs = 0;
  let release;
  const gate = new Promise((r) => { release = r; });

  const q = new WorkQueue({
    worker: async () => { runs++; await gate; },
    maxConcurrency: 4,
    queueMax: 100,
    dedupTtlMs: 60_000,
  });

  const first = q.enqueue(pairFor('dupe-mint'));
  const second = q.enqueue(pairFor('dupe-mint'));
  const third = q.enqueue(pairFor('dupe-mint'));

  assert.equal(first, true, 'first enqueue accepted');
  assert.equal(second, false, 'duplicate rejected while in-flight');
  assert.equal(third, false, 'duplicate rejected while in-flight');
  await tick();
  assert.equal(runs, 1, 'worker ran exactly once for the duplicated mint');

  release();
  await tick();
});

test('enqueue with no usable key is dropped (never throws)', () => {
  const q = new WorkQueue({
    worker: async () => {},
    maxConcurrency: 1,
    queueMax: 10,
    dedupTtlMs: 1000,
  });
  assert.equal(q.enqueue({}), false);
  assert.equal(q.enqueue(null), false);
  assert.equal(q.queue.length, 0);
});

test('liquidity mapping does NOT treat vSolInBondingCurve as USD', () => {
  // A brand-new creation event with only a raw SOL bonding-curve balance.
  const pair = normalizeEvent({ mint: 'NewMint111', vSolInBondingCurve: 42 });
  assert.equal(pair.liquidity.usd, 0, 'SOL amount must not leak into liquidity.usd');
});

test('liquidity mapping still honours an explicit USD field', () => {
  const pair = normalizeEvent({ mint: 'NewMint222', usd_liquidity: 12345 });
  assert.equal(pair.liquidity.usd, 12345);
});
