import { createHash } from 'node:crypto';
import { get, run } from '../db.js';
import config from '../config.js';

// L1 in-memory LRU cache (0ms, 0 tokens, avoids SQLite hits for hot repeats)
const l1 = new Map();
const inflight = new Map();
const memStats = { l1Hits: 0, l2Hits: 0, coalesced: 0 };

function canonical(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonical);
  const out = {};
  for (const k of Object.keys(v).sort()) {
    if (v[k] !== undefined) out[k] = canonical(v[k]);
  }
  return out;
}

function l1Set(key, entry) {
  const max = Math.max(20, config.groq.memoryCacheMax || 300);
  if (l1.has(key)) l1.delete(key);
  l1.set(key, entry);
  while (l1.size > max) l1.delete(l1.keys().next().value);
}

/** Content-addressed cache key with recursive key sorting so nested fields participate. */
export function cacheKey(kind, payload) {
  const normalised = JSON.stringify(canonical(payload ?? {}));
  return `${kind}:${createHash('sha256').update(normalised).digest('hex').slice(0, 40)}`;
}

export function cacheGet(key, { ttlSeconds } = {}) {
  const ttl = ttlSeconds ?? config.groq.cacheTtlSeconds;
  const now = Date.now();
  const mem = l1.get(key);
  if (mem) {
    if (now - mem.at <= ttl * 1000) {
      mem.hits += 1;
      memStats.l1Hits += 1;
      l1Set(key, mem);
      return { payload: mem.payload, model: mem.model, tokens: mem.tokens, hits: mem.hits, tier: 'memory' };
    }
    l1.delete(key);
  }

  const row = get('SELECT * FROM ai_cache WHERE key = ?', key);
  if (!row) return null;
  const ageSec = (now - Date.parse(row.created_at.replace(' ', 'T') + 'Z')) / 1000;
  if (Number.isFinite(ageSec) && ageSec > ttl) {
    run('DELETE FROM ai_cache WHERE key = ?', key);
    return null;
  }
  run('UPDATE ai_cache SET hits = hits + 1 WHERE key = ?', key);
  try {
    const payload = JSON.parse(row.payload);
    const hits = row.hits + 1;
    memStats.l2Hits += 1;
    l1Set(key, { payload, model: row.model, tokens: row.tokens, hits, at: Date.parse(row.created_at.replace(' ', 'T') + 'Z') || now });
    return { payload, model: row.model, tokens: row.tokens, hits, tier: 'sqlite' };
  } catch {
    return null;
  }
}

export function cacheSet(key, kind, payload, { model = '', tokens = 0 } = {}) {
  const tok = Number(tokens) || 0;
  l1Set(key, { kind, payload, model, tokens: tok, hits: 0, at: Date.now() });
  try {
    run(
      `INSERT INTO ai_cache (key, kind, model, payload, tokens)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         payload = excluded.payload, model = excluded.model,
         tokens = excluded.tokens, created_at = datetime('now')`,
      key, kind, model, JSON.stringify(payload), tok
    );
  } catch (err) {
    console.warn('[cache] write failed:', err.message);
  }
}

/** Share one upstream call when concurrent requests ask for the same key. */
export function withInflight(key, fn) {
  const pending = inflight.get(key);
  if (pending) {
    memStats.coalesced += 1;
    return pending;
  }
  const p = Promise.resolve().then(fn).finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

export function cachePurge(kind) {
  if (!kind) {
    l1.clear();
  } else {
    for (const [k] of l1) if (k.startsWith(`${kind}:`)) l1.delete(k);
  }
  return kind ? run('DELETE FROM ai_cache WHERE kind = ?', kind) : run('DELETE FROM ai_cache');
}

export function cacheStats() {
  const db = get(
    `SELECT COUNT(*) AS entries, COALESCE(SUM(hits),0) AS hits, COALESCE(SUM(tokens),0) AS tokens_saved
     FROM ai_cache`
  );
  return {
    ...db,
    l1_entries: l1.size,
    l1_hits: memStats.l1Hits,
    l2_hits: memStats.l2Hits,
    inflight_coalesced: memStats.coalesced,
  };
}
