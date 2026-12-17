import { loadEnv, bool, num } from './lib/env.js';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

loadEnv(process.env.ENV_FILE || '.env');

const required = [];
const str = (key, fallback) => {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  return v;
};

/**
 * Hybrid multi-provider auto-selection:
 *   When both GROQ_API_KEY and GEMINI_API_KEY are set (default: Groq primary,
 *   Gemini fallback): Groq serves real-time chat/JSON (~210-480ms), Whisper STT
 *   (~600ms), and Orpheus neural TTS (~1.2s); Gemini backs up any 429/5xx spike.
 *   Set AI_PROVIDER=gemini to flip primary to Gemini (voice still uses Groq when present).
 */
const GEMINI_FAST_DEFAULT = 'gemini-3.5-flash-lite';
const GEMINI_CHAIN_DEFAULT = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3-flash-preview'];
const GROQ_PLANNING_DEFAULT = 'openai/gpt-oss-120b';
const GROQ_FAST_DEFAULT = 'qwen/qwen3.8-27b';

const geminiKey = str('GEMINI_API_KEY', '');
const groqKey = str('GROQ_API_KEY', '');
const requestedProvider = str('AI_PROVIDER', '').toLowerCase();
const aiProvider = requestedProvider === 'gemini' && geminiKey
  ? 'gemini'
  : requestedProvider === 'groq' && groqKey
    ? 'groq'
    : groqKey
      ? 'groq'
      : geminiKey
        ? 'gemini'
        : 'none';
const useGemini = aiProvider === 'gemini';
const fallbackProvider = groqKey && geminiKey ? (useGemini ? 'groq' : 'gemini') : null;

const chain = str(useGemini ? 'GEMINI_MODEL_CHAIN' : 'GROQ_MODEL_CHAIN', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export const config = {
  env: str('NODE_ENV', 'development'),
  isProd: str('NODE_ENV', 'development') === 'production',
  port: num(process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT, 8080),
  host: str('HOST', '0.0.0.0'),

  dataDir: str('DATA_DIR', process.env.VERCEL ? '/tmp/data' : './data'),
  dbFile: str('DB_FILE', ''),

  // --- auth -------------------------------------------------------------
  jwtSecret: str('JWT_SECRET', ''),
  jwtTtlSeconds: num(process.env.JWT_TTL_SECONDS, 60 * 60 * 24 * 30),
  googleClientId: str('GOOGLE_CLIENT_ID', ''),

  // --- cors -------------------------------------------------------------
  corsOrigins: str('CORS_ORIGINS', str('NODE_ENV', 'development') === 'production' ? '' : '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // --- ai provider (stored under config.groq to keep callers minimal) ---
  groq: {
    provider: aiProvider,
    fallbackProvider,
    groqApiKey: groqKey,
    geminiApiKey: geminiKey,
    ttsProvider: groqKey ? 'groq' : 'browser',
    apiKey: useGemini ? geminiKey : groqKey,
    baseUrl: useGemini
      ? str('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta/openai')
      : str('GROQ_BASE_URL', 'https://api.groq.com/openai/v1'),
    planningModel: useGemini
      ? str('GEMINI_MODEL', GEMINI_FAST_DEFAULT)
      : str('GROQ_MODEL', GROQ_PLANNING_DEFAULT),
    fastModel: useGemini
      ? str('GEMINI_MODEL_FAST', GEMINI_FAST_DEFAULT)
      : str('GROQ_MODEL_FAST', GROQ_FAST_DEFAULT),
    // de-duplicated: retrying the same model twice just burns RPM on a free key
    fallbackChain: [...new Set(
      chain.length
        ? chain
        : useGemini
          ? GEMINI_CHAIN_DEFAULT
          : [GROQ_FAST_DEFAULT, 'openai/gpt-oss-20b', GROQ_PLANNING_DEFAULT]
    )],
    // Free-tier safe defaults so 1-2 concurrent users never stampede quota.
    tokensPerMinute: useGemini ? num(process.env.GEMINI_TPM, 120000) : num(process.env.GROQ_TPM, 6000),
    requestsPerMinute: useGemini ? num(process.env.GEMINI_RPM, 12) : num(process.env.GROQ_RPM, 20),
    requestsPerDay: useGemini ? num(process.env.GEMINI_RPD, 200) : num(process.env.GROQ_RPD, 900),
    maxTokensPlan: num(process.env.AI_MAX_TOKENS_PLAN || process.env.GROQ_MAX_TOKENS_PLAN, useGemini ? 1400 : 900),
    maxTokensChat: num(process.env.AI_MAX_TOKENS_CHAT || process.env.GROQ_MAX_TOKENS_CHAT, 320),
    timeoutMs: num(process.env.GROQ_TIMEOUT_MS, 25000),
    maxRetries: num(process.env.GROQ_MAX_RETRIES, fallbackProvider || useGemini ? 2 : 4),
    // gpt-oss are reasoning models; Gemini rejects reasoning_effort="none".
    reasoningEffort: useGemini ? '' : str('GROQ_REASONING_EFFORT', 'low'),
    temperature: num(process.env.GROQ_TEMPERATURE, 0.5),
    cacheTtlSeconds: num(process.env.GROQ_CACHE_TTL_SECONDS, 60 * 60 * 24 * 14),
    memoryCacheMax: num(process.env.AI_MEMORY_CACHE_MAX, 300),
    enabled: bool(process.env.AI_ENABLED ?? process.env.GROQ_ENABLED, true),
  },

  // Deterministic local engine always available (works with zero API tokens).
  engineFallback: bool(process.env.ENGINE_FALLBACK, true),

  // Per-IP throttle for expensive AI endpoints (seconds).
  aiCooldownSeconds: num(process.env.AI_COOLDOWN_SECONDS, 5),

  // Allow logged-in users to retune the governor / purge cache at runtime.
  // Single-tenant self-hosting: on is convenient. Multi-user deployments
  // should set AI_RUNTIME_TUNING=false (see docs/SECURITY_REVIEW.md).
  aiRuntimeTuning: bool(process.env.AI_RUNTIME_TUNING, false),
  adminEmails: str('ADMIN_EMAILS', '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  aiPerUserRequestsPerDay: num(process.env.AI_USER_RPD, 100),
  aiDailySpeechLimit: num(process.env.AI_DAILY_SPEECH_LIMIT, 25),
};

if (config.groq.apiKey) {
  const k = config.groq.apiKey;
  config.groq.apiKeyFingerprint = `${k.slice(0, 7)}…${k.slice(-4)}`;
}

export function missingSecrets() {
  if (!config.groq.apiKey) required.push('GEMINI_API_KEY (or GROQ_API_KEY)');
  if (config.isProd && !config.jwtSecret) required.push('JWT_SECRET');
  return [...new Set(required)];
}

/**
 * Values that must never be used as a signing key: they are public (they ship
 * in .env.example and this README), so anyone could forge a session token.
 */
const PLACEHOLDER_SECRETS = new Set([
  '', 'change-me-to-a-long-random-string', 'changeme', 'change_me',
  'secret', 'fitforge', 'jwt_secret', 'dev', 'password',
]);

/**
 * Resolve the session-signing key, in order of preference:
 *   1. a strong JWT_SECRET from the environment (you set it yourself),
 *   2. a key persisted in DATA_DIR/jwt.secret from an earlier boot,
 *   3. a freshly generated 96-char key, written to DATA_DIR/jwt.secret (0600).
 *
 * This means a first-time user who just copies .env.example gets a *random*
 * secret instead of a public placeholder, and it survives container restarts
 * because it lives on the Docker volume. Nothing to configure, nothing weak.
 *
 * @returns {{secret:string, source:'env'|'file'|'generated'|'memory', path?:string, note?:string}}
 */
export function provisionJwtSecret() {
  const fromEnv = String(process.env.JWT_SECRET || '').trim();

  if (fromEnv && !PLACEHOLDER_SECRETS.has(fromEnv.toLowerCase())) {
    const note = fromEnv.length < 32
      ? `JWT_SECRET is only ${fromEnv.length} characters; 32+ is recommended (openssl rand -hex 32).`
      : undefined;
    return { secret: fromEnv, source: 'env', note };
  }

  const path = join(resolve(config.dataDir), 'jwt.secret');
  try {
    if (existsSync(path)) {
      const stored = readFileSync(path, 'utf8').trim();
      if (stored.length >= 32 && !PLACEHOLDER_SECRETS.has(stored.toLowerCase())) {
        return { secret: stored, source: 'file', path };
      }
    }
    mkdirSync(dirname(path), { recursive: true });
    const secret = randomBytes(48).toString('hex');
    writeFileSync(path, secret, { mode: 0o600 });
    try { chmodSync(path, 0o600); } catch { /* platform-dependent */ }
    return { secret, source: 'generated', path };
  } catch (err) {
    // Unwritable data dir: still never fall back to a known key.
    return {
      secret: randomBytes(48).toString('hex'),
      source: 'memory',
      note: `could not persist a signing key (${err.message}); sessions reset on restart.`,
    };
  }
}

/** Non-fatal warnings shown at boot. */
export function auditSecrets() {
  const warn = [];
  if (!config.groq.apiKey) {
    warn.push('Neither GEMINI_API_KEY nor GROQ_API_KEY is set — plans and coach answers will come from the local engine.');
  }
  if (config.isProd && config.corsOrigins.includes('*')) {
    warn.push('CORS_ORIGINS is "*" in production; set it to your own origin if the app is internet-facing.');
  }
  return { fatal: [], warn };
}

export default config;
