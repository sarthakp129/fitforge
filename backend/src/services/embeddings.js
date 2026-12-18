/**
 * Gemini embeddings (gemini-embedding-001 @ 256 dims) for:
 *  - semantic caching of repeat/paraphrased coach questions (0 LLM tokens on hit)
 *  - semantic exercise search ("lower back hinge" -> Romanian Deadlift)
 *
 * Strictly in-memory + unit-normalized Float32Array dot products (no external vector DB).
 * Degrades cleanly to null/[] when GEMINI_API_KEY is absent or quota hits.
 */
import config from '../config.js';

const EMBED_MODEL = 'gemini-embedding-001';
const vecCache = new Map();       // text -> Float32Array
const qaCache = new Map();        // scope -> Array<{ vec, text, payload, at }>
let exIndex = null;               // Promise<Array<{ ex, vec }>>
const stats = { lookups: 0, hits: 0, embedCalls: 0 };

const VEC_MAX = 400;
const QA_PER_SCOPE_MAX = 25;
const QA_SCOPE_MAX = 30;
const QA_TTL_MS = 1000 * 60 * 60 * 6; // 6h

const normText = (t) => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 600);

export function normalize(arr) {
  const out = new Float32Array(arr.length);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
  const mag = Math.sqrt(sum) || 1;
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / mag;
  return out;
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export async function embedText(text) {
  const key = config.groq.geminiApiKey;
  const clean = normText(text);
  if (!key || !clean) return null;
  if (vecCache.has(clean)) return vecCache.get(clean);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:embedContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          content: { parts: [{ text: clean }] },
          outputDimensionality: 256,
        }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const values = data?.embedding?.values;
    if (!Array.isArray(values) || !values.length) return null;
    const vec = normalize(values);
    vecCache.set(clean, vec);
    while (vecCache.size > VEC_MAX) vecCache.delete(vecCache.keys().next().value);
    stats.embedCalls += 1;
    return vec;
  } catch {
    return null;
  }
}

export async function findSemanticMatch(scope, queryText, threshold = 0.90) {
  const entries = qaCache.get(scope);
  if (!entries?.length || !config.groq.geminiApiKey) return null;
  const now = Date.now();
  const valid = entries.filter((e) => now - e.at <= QA_TTL_MS);
  if (valid.length !== entries.length) qaCache.set(scope, valid);
  if (!valid.length) return null;

  stats.lookups += 1;
  const qVec = await embedText(queryText);
  if (!qVec) return null;

  let best = null;
  let bestScore = threshold;
  for (const e of valid) {
    const s = cosine(qVec, e.vec);
    if (s >= bestScore) {
      bestScore = s;
      best = e;
    }
  }
  if (!best) return null;
  stats.hits += 1;
  return { payload: best.payload, score: Math.round(bestScore * 1000) / 1000, matched: best.text };
}

export async function storeSemanticEntry(scope, queryText, payload) {
  if (!config.groq.geminiApiKey) return;
  const vec = await embedText(queryText);
  if (!vec) return;
  const list = qaCache.get(scope) || [];
  list.push({ vec, text: normText(queryText), payload, at: Date.now() });
  while (list.length > QA_PER_SCOPE_MAX) list.shift();
  qaCache.set(scope, list);
  while (qaCache.size > QA_SCOPE_MAX) qaCache.delete(qaCache.keys().next().value);
}

/** Lazy batch embed exercises once into RAM using Gemini batchEmbedContents. */
async function ensureExerciseIndex(exercises) {
  if (exIndex) return exIndex;
  const key = config.groq.geminiApiKey;
  if (!key || !exercises?.length) return [];
  const subset = exercises.slice(0, 80);
  exIndex = (async () => {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:batchEmbedContents`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            requests: subset.map((e) => ({
              model: `models/${EMBED_MODEL}`,
              content: { parts: [{ text: `${e.name}. Muscles: ${(e.muscles || []).join(', ')}. Equipment: ${e.equipment || ''}. ${e.cue || ''}` }] },
              outputDimensionality: 256,
            })),
          }),
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!res.ok) { exIndex = null; return []; }
      const data = await res.json();
      const embs = data?.embeddings || [];
      stats.embedCalls += 1;
      return subset.map((ex, i) => (embs[i]?.values?.length ? { ex, vec: normalize(embs[i].values) } : null)).filter(Boolean);
    } catch {
      exIndex = null;
      return [];
    }
  })();
  return exIndex;
}

export async function semanticExerciseSearch(query, exercises, topK = 5) {
  if (!config.groq.geminiApiKey || !String(query || '').trim()) return [];
  const [qVec, index] = await Promise.all([embedText(query), ensureExerciseIndex(exercises)]);
  if (!qVec || !index.length) return [];
  return index
    .map(({ ex, vec }) => ({
      id: ex.id,
      name: ex.name,
      muscles: ex.muscles,
      equipment: ex.equipment,
      score: Math.round(cosine(qVec, vec) * 1000) / 1000,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(10, Math.max(1, topK)));
}

export function semanticStats() {
  let entries = 0;
  for (const list of qaCache.values()) entries += list.length;
  return {
    embed_model: config.groq.geminiApiKey ? EMBED_MODEL : null,
    vector_cache_entries: vecCache.size,
    semantic_qa_entries: entries,
    semantic_lookups: stats.lookups,
    semantic_hits: stats.hits,
    embed_calls: stats.embedCalls,
  };
}
