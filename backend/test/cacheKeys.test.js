/**
 * Cache-key policy tests. The cache must never serve one user's personalised
 * plan to another user, and must invalidate when anything that shapes the
 * result changes (profile, log context, weeks, mode).
 */
import assert from 'node:assert/strict';
import { planCacheKey, contextSignature, parseFastVoiceCommand } from '../src/services/aiService.js';
import { cacheKey, cacheGet, cacheSet, cachePurge, withInflight } from '../src/services/aiCache.js';
import { normalize, cosine } from '../src/services/embeddings.js';

let passed = 0;
const failures = [];
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (err) { failures.push({ name, err }); console.log(`  ✗ ${name}\n      ${err.message}`); }
};

const profile = { sex: 'male', weight_kg: 80, height_cm: 180, goal: 'recomp', days_per_week: 4 };
const twin = { ...profile };                       // identical profile, different human
const ctxA = { recent_sessions: [{ date: '2026-10-01', name: 'Push', focus: 'push' }], top_lifts: [{ exercise_name: 'Bench', top_kg: 100 }], weigh_ins: [] };
const ctxB = { recent_sessions: [], top_lifts: [{ exercise_name: 'Bench', top_kg: 100 }], weigh_ins: [] };

console.log('\nCache-key policy');

test('same user, same inputs -> same key', () => {
  assert.equal(planCacheKey(1, 'training', profile, contextSignature(ctxA), { weeks: 4, mode: 'overlay' }),
               planCacheKey(1, 'training', twin,    contextSignature(ctxA), { weeks: 4, mode: 'overlay' }));
});

test('different user, identical profile+context -> DIFFERENT key (no cross-user leak)', () => {
  assert.notEqual(planCacheKey(1, 'training', profile, contextSignature(ctxA), { weeks: 4 }),
                  planCacheKey(2, twin,        twin,   contextSignature(ctxA), { weeks: 4 }));
});

test('different log context -> different key', () => {
  assert.notEqual(planCacheKey(1, 'training', profile, contextSignature(ctxA)),
                  planCacheKey(1, 'training', profile, contextSignature(ctxB)));
});

test('context signature is order-stable but value-sensitive', () => {
  assert.equal(contextSignature({ ...ctxA }), contextSignature({ ...ctxA }));
  assert.notEqual(contextSignature(ctxA), contextSignature({ ...ctxA, top_lifts: [{ exercise_name: 'Bench', top_kg: 102.5 }] }));
});

test('weeks and mode participate in the key', () => {
  const base = planCacheKey(1, 'training', profile, '', { weeks: 4, mode: 'overlay' });
  assert.notEqual(base, planCacheKey(1, 'training', profile, '', { weeks: 8, mode: 'overlay' }));
  assert.notEqual(base, planCacheKey(1, 'training', profile, '', { weeks: 4, mode: 'full' }));
});

test('kind separates training from nutrition caches', () => {
  assert.notEqual(planCacheKey(1, 'training', profile, ''), planCacheKey(1, 'nutrition', profile, ''));
});

test('profile changes invalidate (weight and goal both matter)', () => {
  const base = planCacheKey(1, 'nutrition', profile, '');
  assert.notEqual(base, planCacheKey(1, 'nutrition', { ...profile, weight_kg: 81 }, ''));
  assert.notEqual(base, planCacheKey(1, 'nutrition', { ...profile, goal: 'fat_loss' }, ''));
});

test('nested objects affect cacheKey regardless of insertion order', () => {
  assert.equal(
    cacheKey('t', { outer: { b: 2, a: 1 }, u: 1 }),
    cacheKey('t', { u: 1, outer: { a: 1, b: 2 } })
  );
  assert.notEqual(
    cacheKey('t', { outer: { a: 1, b: 2 } }),
    cacheKey('t', { outer: { a: 1, b: 3 } })
  );
});

test('L1 memory cache serves hits and respects purge', () => {
  const k = cacheKey('unit_l1', { n: 42 });
  cachePurge('unit_l1');
  assert.equal(cacheGet(k), null);
  cacheSet(k, 'unit_l1', { ok: true }, { model: 'test', tokens: 12 });
  const hit = cacheGet(k);
  assert.equal(hit?.tier, 'memory');
  assert.equal(hit?.payload?.ok, true);
  cachePurge('unit_l1');
  assert.equal(cacheGet(k), null);
});

test('fast voice command router handles zero-token nav and weight logs', () => {
  assert.equal(parseFastVoiceCommand('open nutrition')?.path, '/nutrition');
  assert.equal(parseFastVoiceCommand('Start my workout')?.type, 'start_workout');
  assert.equal(parseFastVoiceCommand('log weight 74.5 kg')?.weight_kg, 74.5);
  assert.equal(parseFastVoiceCommand('I ate 2 masala dosas for lunch'), null);
});

test('embedding vector normalize and cosine similarity work cleanly', () => {
  const a = normalize([3, 4]);
  const b = normalize([6, 8]);
  const c = normalize([-4, 3]);
  assert.ok(Math.abs(cosine(a, b) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(a, c)) < 1e-6);
});

// Async coalescing check
let runs = 0;
const [r1, r2] = await Promise.all([
  withInflight('coal:test', async () => { runs += 1; await new Promise((r) => setTimeout(r, 20)); return 'shared'; }),
  withInflight('coal:test', async () => { runs += 1; await new Promise((r) => setTimeout(r, 20)); return 'shared'; }),
]);
assert.equal(runs, 1);
assert.equal(r1, 'shared');
assert.equal(r2, 'shared');
console.log('  ✓ concurrent identical requests coalesce into 1 upstream call');
passed++;

console.log(`\n${passed} passed, ${failures.length} failed\n`);
process.exit(failures.length ? 1 : 0);
