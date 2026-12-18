import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rateLimit, concurrencyGuard, aiCooldown, protectionStats } from '../src/middleware/auth.js';

function makeRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.body = null;
  res.set = (k, v) => { res.headers[k.toLowerCase()] = String(v); return res; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.emit('finish'); return res; };
  return res;
}

const run = (mw, req) => {
  const res = makeRes();
  let nexted = false;
  mw(req, res, () => { nexted = true; });
  return { res, nexted };
};

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

console.log('\nRate limiting & overload protection');

await test('token bucket allows bursts up to capacity then returns 429 with headers', () => {
  const lim = rateLimit({ windowMs: 10_000, max: 3, capacity: 3, refillPerSec: 1 });
  for (let i = 0; i < 3; i++) {
    const r = run(lim, { ip: '1.1.1.1', path: '/x' });
    assert.equal(r.nexted, true);
    assert.equal(r.res.headers['ratelimit-limit'], '3');
    assert.equal(r.res.headers['ratelimit-remaining'], String(2 - i));
  }
  const blocked = run(lim, { ip: '1.1.1.1', path: '/x' });
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.body.error, 'rate_limited');
  assert.ok(Number(blocked.res.headers['retry-after']) >= 1);
  assert.ok(Number(blocked.res.headers['ratelimit-reset']) >= 1);
});

await test('token bucket refills tokens over time', async () => {
  const lim = rateLimit({ windowMs: 1_000, max: 1, capacity: 1, refillPerSec: 10 });
  assert.equal(run(lim, { ip: '2.2.2.2', path: '/x' }).nexted, true);
  assert.equal(run(lim, { ip: '2.2.2.2', path: '/x' }).res.statusCode, 429);
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(run(lim, { ip: '2.2.2.2', path: '/x' }).nexted, true);
});

await test('token bucket caps memory under unique-IP flood', () => {
  const lim = rateLimit({ windowMs: 60_000, max: 2, maxKeys: 20 });
  for (let i = 0; i < 200; i++) {
    assert.equal(run(lim, { ip: `10.0.0.${i}`, path: '/x' }).nexted, true);
  }
  // No throw, and subsequent traffic continues normally.
  assert.equal(run(lim, { ip: '10.9.9.9', path: '/x' }).nexted, true);
});

await test('concurrencyGuard sheds overflow with 503 and releases on finish', () => {
  const g = concurrencyGuard({ maxInFlight: 2 });
  const r1 = run(g, { path: '/work' });
  const r2 = run(g, { path: '/work' });
  assert.equal(r1.nexted, true);
  assert.equal(r2.nexted, true);
  const r3 = run(g, { path: '/work' });
  assert.equal(r3.nexted, false);
  assert.equal(r3.res.statusCode, 503);
  assert.equal(r3.res.headers['retry-after'], '2');
  r1.res.emit('finish');
  const r4 = run(g, { path: '/work' });
  assert.equal(r4.nexted, true);
  r2.res.emit('close');
  r4.res.emit('finish');
  assert.equal(protectionStats().inFlight, 0);
  assert.ok(protectionStats().shed503 >= 1);
});

await test('aiCooldown blocks rapid repeats and prunes map cleanly', () => {
  const cd = aiCooldown(5, { maxKeys: 10 });
  assert.equal(run(cd, { user: { id: 99 }, ip: '5.5.5.5' }).nexted, true);
  const blocked = run(cd, { user: { id: 99 }, ip: '5.5.5.5' });
  assert.equal(blocked.nexted, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.equal(blocked.res.body.error, 'cooldown');
  assert.ok(Number(blocked.res.headers['retry-after']) >= 1);
  for (let i = 0; i < 50; i++) assert.equal(run(cd, { user: { id: 100 + i }, ip: '5.5.5.5' }).nexted, true);
});

console.log(`\n${passed} passed, 0 failed\n`);
