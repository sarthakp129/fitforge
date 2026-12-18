import express from 'express';
import cors from 'cors';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import config, { missingSecrets, auditSecrets, provisionJwtSecret } from './config.js';
import { seedDemo, DEMO_EMAIL } from '../scripts/seed.js';
import { db, dbInfo, get } from './db.js';
import { notFound, errorHandler, ApiError } from './middleware/errors.js';
import { rateLimit, concurrencyGuard, protectionStats } from './middleware/auth.js';
import tokenBudget from './services/tokenBudget.js';
import { attachLiveCoach, liveStats } from './services/liveCoach.js';
import { semanticStats } from './services/embeddings.js';

import authRoutes from './routes/auth.js';
import profileRoutes from './routes/profile.js';
import trainingRoutes from './routes/training.js';
import nutritionRoutes from './routes/nutrition.js';
import progressRoutes from './routes/progress.js';
import aiRoutes from './routes/ai.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();

// Only enable proxy-derived client addressing when a deployment explicitly
// declares its trusted hop count (or when running behind Catalyst AppSail's proxy).
const trustProxyHops = process.env.TRUST_PROXY_HOPS !== undefined && process.env.TRUST_PROXY_HOPS !== ''
  ? (Number.isInteger(Number(process.env.TRUST_PROXY_HOPS)) ? Number(process.env.TRUST_PROXY_HOPS) : false)
  : (process.env.X_ZOHO_CATALYST_LISTEN_PORT ? 1 : false);
app.set('trust proxy', trustProxyHops);
app.disable('x-powered-by');

const allowedOrigins = config.corsOrigins || [];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes('*') || allowedOrigins.includes(origin) || process.env.VERCEL) {
      return callback(null, true);
    }
    try {
      const u = new URL(origin);
      if (
        u.hostname === 'localhost' ||
        u.hostname === '127.0.0.1' ||
        u.hostname.endsWith('.vercel.app') ||
        u.hostname.endsWith('.catalystappsail.com') ||
        u.hostname.endsWith('.catalystappsail.in')
      ) {
        return callback(null, true);
      }
    } catch {}
    if (!config.isProd) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
  exposedHeaders: ['retry-after', 'content-disposition'],
}));
// Baseline security headers for deployments that do NOT sit behind nginx
// (nginx.conf sets the same set for the web tier).
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:* wss://generativelanguage.googleapis.com wss://*.catalystappsail.in wss://*.catalystappsail.com https://api.groq.com https://accounts.google.com https://oauth2.googleapis.com https://www.googleapis.com; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' https://accounts.google.com; frame-src https://accounts.google.com; base-uri 'self'; frame-ancestors 'self'; form-action 'self'",
  });
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));

const jsonLogs = process.env.LOG_FORMAT === 'json' || config.isProd;
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    if (!req.path.startsWith('/api')) return;
    if (jsonLogs) {
      if (req.path === '/api/health/live') return;
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: Date.now() - t,
        ip: req.ip,
      }));
    } else {
      console.log(`${req.method} ${req.path} → ${res.statusCode} (${Date.now() - t}ms)`);
    }
  });
  next();
});

/* -------------------------------- health -------------------------------- */

app.get('/api/health/live', (_req, res) => {
  res.json({ ok: true, status: 'live', uptime_s: Math.round(process.uptime()) });
});

app.get('/api/health/ready', (_req, res) => {
  try {
    get('SELECT 1 AS ok');
    res.json({ ok: true, status: 'ready', db: 'up', uptime_s: Math.round(process.uptime()) });
  } catch (err) {
    res.status(503).json({ ok: false, status: 'not_ready', db: 'down', error: err.message });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    demo: Boolean(get('SELECT id FROM users WHERE email = ?', DEMO_EMAIL)),
    service: 'fitforge-api',
    version: '1.0.0',
    time: new Date().toISOString(),
    db: dbInfo.path,
    protection: protectionStats(),
    ai: {
      provider: config.groq.provider,
      fallback_provider: config.groq.fallbackProvider,
      tts_provider: config.groq.ttsProvider,
      live_model: liveStats().live_model,
      embed_model: semanticStats().embed_model,
      configured: Boolean(config.groq.apiKey),
      enabled: config.groq.enabled,
      planning_model: config.groq.planningModel,
      fast_model: config.groq.fastModel,
      budget: tokenBudget.snapshot(),
    },
  });
});

app.get('/api', (req, res) => {
  res.json({
    name: 'FitForge API',
    docs: '/api/health',
    routes: [
      'POST   /api/auth/register | /api/auth/login',
      'GET    /api/auth/me',
      'GET/PUT/api/profile',
      'POST   /api/profile/onboard',
      'GET    /api/training/exercises | /api/training/next',
      'GET/POST/PUT/DELETE /api/training/workouts',
      'GET    /api/nutrition/foods | /api/nutrition/daily | /api/nutrition/range',
      'POST   /api/nutrition/log | /api/nutrition/log-batch | /api/nutrition/copy-day',
      'GET/POST/DELETE /api/progress/metrics',
      'GET    /api/progress/stats/overview | /volume | /prs | /heatmap | /muscles',
      'GET    /api/progress/export | /api/progress/export.csv | POST /api/progress/import',
      'GET    /api/ai/status | /api/ai/models | /api/ai/usage | /api/ai/insight',
      'POST   /api/ai/test',
      'POST   /api/ai/plans/training | /api/ai/plans/nutrition   (?stream=1 for SSE)',
      'GET    /api/ai/plans | /api/ai/plans/:id | /api/ai/plans/active/:kind',
      'POST   /api/ai/coach | GET /api/ai/chat',
    ],
  });
});

/* --------------------------------- api ---------------------------------- */

// Global overload protection: cap concurrent API work and smooth per-IP bursts.
const skipHealth = (req) => req.path === '/health';
app.use('/api', concurrencyGuard({ maxInFlight: 40, skip: skipHealth }));
app.use('/api', rateLimit({ windowMs: 60_000, max: 120, capacity: 120, refillPerSec: 2, skip: skipHealth }));

app.use('/api/auth', rateLimit({ windowMs: 60_000, max: 60 }), authRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/training', trainingRoutes);
app.use('/api/nutrition', nutritionRoutes);
app.use('/api/progress', progressRoutes);
app.use('/api/ai', aiRoutes);

/* --------------------------- optional SPA host -------------------------- */

const dist = resolve(join(here, '../../frontend/dist'));
if (existsSync(join(dist, 'index.html'))) {
  app.use(express.static(dist, { maxAge: '1h', index: false }));
  console.log(`[fitforge] serving frontend build from ${dist}`);
}

app.use('/api', notFound);

app.use((req, res, next) => {
  if (existsSync(join(dist, 'index.html'))) {
    return res.sendFile(join(dist, 'index.html'), (err) => { if (err) next(err); });
  }
  res.status(404).json({ error: 'not_found', message: `${req.method} ${req.path}` });
});

app.use(errorHandler);

/* --------------------------------- boot --------------------------------- */

// Session-signing key: use yours if you set a strong one, otherwise a random
// key is generated once and persisted next to the database. A known placeholder
// is never used, so a fresh install is secure with zero configuration.
const jwtProvision = provisionJwtSecret();
config.jwtSecret = jwtProvision.secret;
config.jwtSecretSource = jwtProvision.source;

const audit = auditSecrets();
for (const w of audit.warn) console.warn(`[fitforge] ⚠ ${w}`);
if (jwtProvision.note) console.warn(`[fitforge] ⚠ ${jwtProvision.note}`);

// Demo account: convenience for local/dev/demo installs ONLY. A published
// password must never auto-exist on a production box.
if (config.env !== 'production' || process.env.DEMO_ACCOUNT === 'true' || process.env.VERCEL) {
  try {
    if (!get('SELECT id FROM users WHERE email = ?', DEMO_EMAIL)) {
      seedDemo({ verbose: false });
      console.log('[fitforge] demo account ready: xyz@gmail.com / xyz');
    }
  } catch (err) {
    console.warn('[fitforge] demo seed skipped:', err.message);
  }
}

let server;
if (!process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  server = app.listen(config.port, config.host, () => {
    const secrets = missingSecrets();
    console.log('');
    console.log('  ███████ ██ ████████  ██████  ██████   ██████  ███████');
    console.log('  ██      ██    ██    ██      ██       ██       ██');
    console.log('  █████   ██    ██    ██      ██   ███ ██   ███ █████');
    console.log('  ██      ██    ██    ██      ██    ██ ██    ██ ██');
    console.log('  ██      ██    ██     ██████  ██████   ██████  ███████  API');
    console.log('');
    console.log(`  env        ${config.env}`);
    console.log(`  listening  http://${config.host}:${config.port}`);
    console.log(`  database   ${dbInfo.path}`);
    console.log(`  jwt        ${jwtProvision.source === 'env' ? 'from JWT_SECRET env' :
      jwtProvision.source === 'file' ? `persisted key (${jwtProvision.path})` :
      jwtProvision.source === 'generated' ? `generated & saved to ${jwtProvision.path}` :
      'in-memory only (sessions reset on restart)'}`);
    console.log(`  groq key   ${config.groq.apiKeyFingerprint || 'NOT SET (engine-only mode)'}`);
    console.log(`  models     plan=${config.groq.planningModel}  chat=${config.groq.fastModel}`);
    console.log(`  budget     ${tokenBudget.tpm} TPM · ${tokenBudget.rpm} RPM · ${tokenBudget.rpd} RPD`);
    if (secrets.length) console.log(`  ⚠ missing   ${secrets.join(', ')}`);
    console.log('');
  });
  attachLiveCoach(server);
}

const shutdown = (signal) => {
  console.log(jsonLogs
    ? JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'shutdown', signal })
    : `\n[fitforge] ${signal} received, closing…`);
  const closeDb = () => { try { db.close?.(); } catch { /* already closed */ } process.exit(0); };
  if (server) server.close(closeDb);
  else closeDb();
  setTimeout(() => process.exit(1), 5000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => console.error('[fitforge] unhandled rejection:', e));

export default app;
