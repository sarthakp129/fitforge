import { get, run } from '../db.js';
import { verifyToken } from '../lib/crypto.js';

/** Require a valid bearer token or first-party HttpOnly session cookie. */
export function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const cookieToken = String(req.headers.cookie || '').split(';').map((v) => v.trim())
    .find((v) => v.startsWith('fitforge_session='))?.slice('fitforge_session='.length);
  const token = header.startsWith('Bearer ')
    ? header.slice(7).trim()
    : (cookieToken || '');
  const claims = verifyToken(token);
  if (!claims || !claims.sub) {
    return res.status(401).json({ error: 'unauthorized', message: 'Missing or expired token.' });
  }
  const user = get('SELECT id, email, name, created_at, session_version, google_id FROM users WHERE id = ?', Number(claims.sub));
  if (!user) return res.status(401).json({ error: 'unauthorized', message: 'Account no longer exists.' });
  if (Number(claims.sv || 0) !== Number(user.session_version || 1)) {
    return res.status(401).json({ error: 'unauthorized', message: 'Session has been revoked.' });
  }
  req.user = user;
  next();
}

/** Optional auth: attaches req.user if a valid token exists, otherwise proceeds anonymously. */
export function optionalAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const cookieToken = String(req.headers.cookie || '').split(';').map((v) => v.trim())
      .find((v) => v.startsWith('fitforge_session='))?.slice('fitforge_session='.length);
    const token = header.startsWith('Bearer ')
      ? header.slice(7).trim()
      : (cookieToken || '');
    if (!token) return next();
    const claims = verifyToken(token);
    if (!claims || !claims.sub) return next();
    const user = get('SELECT id, email, name, created_at, session_version, google_id FROM users WHERE id = ?', Number(claims.sub));
    if (user && Number(claims.sv || 0) === Number(user.session_version || 1)) {
      req.user = user;
    }
  } catch {
    /* proceed anonymously */
  }
  next();
}

const guardStats = {
  rateLimited429: 0,
  shed503: 0,
  inFlight: 0,
  peakInFlight: 0,
};

export const protectionStats = () => ({ ...guardStats });

function pruneStale(map, maxKeys, isStale) {
  if (map.size <= maxKeys) return;
  for (const [k, v] of map) {
    if (isStale(v)) map.delete(k);
    if (map.size <= Math.floor(maxKeys * 0.75)) return;
  }
  // If every entry is fresh (flood of unique IPs), drop oldest FIFO entries to bound RAM.
  while (map.size > maxKeys) map.delete(map.keys().next().value);
}

/**
 * O(1) Token Bucket limiter per key with bounded memory (safe on 256 MB AppSail).
 * Keeps the legacy `rateLimit({ windowMs, max, key })` signature so existing routes
 * automatically gain burst smoothing, FIFO eviction, and standard RateLimit headers.
 */
export function rateLimit({
  windowMs = 60_000,
  max = 60,
  capacity = max,
  refillPerSec = max / Math.max(1, windowMs / 1000),
  maxKeys = 4000,
  skip = null,
  key = (req) => req.ip || 'unknown',
} = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    if (skip?.(req)) return next();
    const id = String(key(req) || 'unknown');
    const now = Date.now();
    let b = buckets.get(id);
    if (!b) {
      b = { tokens: capacity, lastRefill: now };
    } else {
      const elapsedSec = Math.max(0, (now - b.lastRefill) / 1000);
      b.tokens = Math.min(capacity, b.tokens + elapsedSec * refillPerSec);
      b.lastRefill = now;
      buckets.delete(id); // refresh LRU order
    }

    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    buckets.set(id, b);

    const remaining = Math.max(0, Math.floor(b.tokens));
    const resetSec = allowed ? 0 : Math.max(1, Math.ceil((1 - b.tokens) / Math.max(0.0001, refillPerSec)));
    res.set('RateLimit-Limit', String(capacity));
    res.set('RateLimit-Remaining', String(remaining));
    if (resetSec) res.set('RateLimit-Reset', String(resetSec));

    if (!allowed) {
      guardStats.rateLimited429 += 1;
      res.set('Retry-After', String(resetSec));
      return res.status(429).json({
        error: 'rate_limited',
        message: `Too many requests. Try again in ${resetSec}s.`,
        retryIn: resetSec,
      });
    }

    if (buckets.size > maxKeys) {
      pruneStale(buckets, maxKeys, (v) => (now - v.lastRefill) > windowMs * 2);
    }
    next();
  };
}

/** Shed excess concurrent API requests with 503 before the 256 MB instance OOMs. */
export function concurrencyGuard({ maxInFlight = 40, skip = null } = {}) {
  return (req, res, next) => {
    if (skip?.(req)) return next();
    if (guardStats.inFlight >= maxInFlight) {
      guardStats.shed503 += 1;
      res.set('Retry-After', '2');
      return res.status(503).json({
        error: 'server_busy',
        message: 'Server is handling high traffic. Please retry in 2 seconds.',
        retryIn: 2,
      });
    }
    guardStats.inFlight += 1;
    if (guardStats.inFlight > guardStats.peakInFlight) guardStats.peakInFlight = guardStats.inFlight;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      guardStats.inFlight = Math.max(0, guardStats.inFlight - 1);
    };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
}

/** Guards the expensive AI routes with a short per-user cooldown (bounded map). */
export function aiCooldown(seconds, { maxKeys = 2000 } = {}) {
  const last = new Map();
  return (req, res, next) => {
    const id = String(req.user?.id || req.ip || 'unknown');
    const prev = last.get(id) || 0;
    const now = Date.now();
    if (now - prev < seconds * 1000) {
      const wait = Math.ceil((seconds * 1000 - (now - prev)) / 1000);
      guardStats.rateLimited429 += 1;
      res.set('Retry-After', String(wait));
      return res.status(429).json({
        error: 'cooldown',
        message: `AI cooldown active. Try again in ${wait}s.`,
        retryIn: wait,
      });
    }
    last.delete(id);
    last.set(id, now);
    if (last.size > maxKeys) {
      pruneStale(last, maxKeys, (ts) => (now - ts) > Math.max(60_000, seconds * 2000));
    }
    next();
  };
}

export function requireBody(fields) {
  return (req, res, next) => {
    const missing = fields.filter((f) => {
      const v = req.body?.[f];
      return v === undefined || v === null || v === '';
    });
    if (missing.length) {
      return res.status(400).json({
        error: 'invalid_request',
        message: `Missing field(s): ${missing.join(', ')}`,
        missing,
      });
    }
    next();
  };
}

export const touchProfile = (userId) =>
  run(`UPDATE profiles SET updated_at = datetime('now') WHERE user_id = ?`, userId);
