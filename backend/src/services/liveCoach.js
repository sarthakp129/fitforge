/**
 * liveCoach — authenticated WebSocket proxy to Gemini Live API
 * (`models/gemini-2.5-flash-native-audio-latest`, Unlimited RPM/RPD, 1M TPM).
 *
 * Security:
 *  - GEMINI_API_KEY stays strictly server-side.
 *  - Upgrade requires a valid fitforge_session HttpOnly cookie (or bearer token via
 *    Sec-WebSocket-Protocol fallback? No: cookie-only same-origin avoids leaking JWTs in URLs).
 *  - Validates Origin header against same-host / localhost / Catalyst AppSail to block CSWSH.
 *  - Tool calls are strictly allowlisted, clamped, and executed against the signed-in user's id.
 */
import { WebSocketServer } from 'ws';
import config from '../config.js';
import { get, all, run, today, tx } from '../db.js';
import { verifyToken } from '../lib/crypto.js';
import { ageFrom, macroTargets, clamp, round } from './nutrition.js';

const LIVE_MODEL = 'models/gemini-2.5-flash-native-audio-latest';
const MAX_TOTAL_SESSIONS = 4;
const MAX_SESSION_MS = 10 * 60 * 1000;
const ALLOW_PATHS = new Set(['/dashboard', '/training', '/nutrition', '/progress', '/settings']);
const ALLOW_MEALS = new Set(['breakfast', 'lunch', 'dinner', 'snack', 'pre_workout', 'post_workout']);

const activeByUser = new Map();
const stats = { totalSessions: 0, toolCalls: 0 };

export const liveStats = () => ({
  live_model: config.groq.geminiApiKey ? LIVE_MODEL.replace('models/', '') : null,
  active_sessions: activeByUser.size,
  total_sessions: stats.totalSessions,
  tool_calls: stats.toolCalls,
});

function parseCookie(header = '', name = 'fitforge_session') {
  return String(header).split(';').map((v) => v.trim()).find((v) => v.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}

function isAllowedOrigin(origin, hostHeader) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (hostHeader && u.host === hostHeader) return true;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
    if (u.hostname.endsWith('.catalystappsail.in') || u.hostname.endsWith('.catalystappsail.com')) return true;
    if ((config.corsOrigins || []).includes(origin)) return true;
    return !config.isProd;
  } catch {
    return false;
  }
}

function getAthleteSnapshot(userId) {
  const p = get('SELECT * FROM profiles WHERE user_id = ?', userId) || {};
  const profile = { ...p, age: ageFrom(p.birth_date) };
  const targets = macroTargets(profile);
  const intake = get(
    `SELECT ROUND(COALESCE(SUM(calories),0)) AS calories,
            ROUND(COALESCE(SUM(protein_g),0),1) AS protein_g,
            ROUND(COALESCE(SUM(carbs_g),0),1) AS carbs_g,
            ROUND(COALESCE(SUM(fat_g),0),1) AS fat_g
     FROM nutrition_logs WHERE user_id = ? AND date = ?`,
    userId, today()
  ) || { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  const recent = all(
    `SELECT date, name, focus FROM workout_logs WHERE user_id = ? ORDER BY date DESC LIMIT 4`,
    userId
  );
  return {
    profile: {
      goal: profile.goal || 'recomp',
      weight_kg: profile.weight_kg,
      height_cm: profile.height_cm,
      days_per_week: profile.days_per_week || 4,
      diet_pref: profile.diet_pref || 'omnivore',
      injuries: profile.injuries || '',
      equipment: profile.equipment || 'full_gym',
    },
    targets,
    today_intake: intake,
    remaining: {
      calories: Math.max(0, Math.round(targets.calories - intake.calories)),
      protein_g: Math.max(0, round(targets.protein_g - intake.protein_g, 1)),
    },
    recent_workouts: recent,
  };
}

const TOOL_DECLS = [{
  functionDeclarations: [
    {
      name: 'get_today_summary',
      description: 'Read today logged calories, protein, remaining macros, and recent workouts.',
      parameters: { type: 'OBJECT', properties: {} },
    },
    {
      name: 'log_meal',
      description: 'Log one or more food items eaten today. Estimate realistic home-cooked Indian/global macros.',
      parameters: {
        type: 'OBJECT',
        properties: {
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                food_name: { type: 'STRING' },
                meal_type: { type: 'STRING', description: 'breakfast, lunch, dinner, snack, pre_workout, or post_workout' },
                grams: { type: 'NUMBER' },
                calories: { type: 'NUMBER' },
                protein_g: { type: 'NUMBER' },
                carbs_g: { type: 'NUMBER' },
                fat_g: { type: 'NUMBER' },
              },
              required: ['food_name', 'grams', 'calories'],
            },
          },
        },
        required: ['items'],
      },
    },
    {
      name: 'log_weight',
      description: 'Log athlete bodyweight in kilograms for today.',
      parameters: {
        type: 'OBJECT',
        properties: {
          weight_kg: { type: 'NUMBER' },
          body_fat_pct: { type: 'NUMBER' },
        },
        required: ['weight_kg'],
      },
    },
    {
      name: 'navigate',
      description: 'Navigate the FitForge UI to /dashboard, /training, /nutrition, /progress, or /settings.',
      parameters: {
        type: 'OBJECT',
        properties: { path: { type: 'STRING' } },
        required: ['path'],
      },
    },
    {
      name: 'start_workout',
      description: 'Open the active workout logger to start today training session.',
      parameters: { type: 'OBJECT', properties: {} },
    },
  ],
}];

function executeTool(userId, name, args, sendClient) {
  stats.toolCalls += 1;
  const date = today();
  if (name === 'get_today_summary') {
    return getAthleteSnapshot(userId);
  }
  if (name === 'log_weight') {
    const kg = round(Number(args?.weight_kg), 1);
    if (!Number.isFinite(kg) || kg < 25 || kg > 350) return { error: 'Weight must be 25-350 kg.' };
    const bf = args?.body_fat_pct != null && Number.isFinite(Number(args.body_fat_pct))
      ? clamp(round(Number(args.body_fat_pct), 1), 3, 65) : null;
    run(
      `INSERT INTO metrics (user_id, date, weight_kg, body_fat_pct)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, date) DO UPDATE SET weight_kg = excluded.weight_kg,
         body_fat_pct = COALESCE(excluded.body_fat_pct, metrics.body_fat_pct)`,
      userId, date, kg, bf
    );
    sendClient({ type: 'ui_action', action: 'refresh', kind: 'progress' });
    return { ok: true, date, weight_kg: kg, body_fat_pct: bf };
  }
  if (name === 'log_meal') {
    const items = (Array.isArray(args?.items) ? args.items : []).slice(0, 8).map((it) => {
      const food_name = String(it?.food_name || '').trim().slice(0, 100);
      if (!food_name) return null;
      return {
        food_name,
        meal_type: ALLOW_MEALS.has(it.meal_type) ? it.meal_type : 'snack',
        grams: clamp(Math.round(Number(it.grams) || 100), 1, 3000),
        calories: clamp(Math.round(Number(it.calories) || 0), 0, 5000),
        protein_g: clamp(round(Number(it.protein_g) || 0, 1), 0, 500),
        carbs_g: clamp(round(Number(it.carbs_g) || 0, 1), 0, 500),
        fat_g: clamp(round(Number(it.fat_g) || 0, 1), 0, 500),
      };
    }).filter(Boolean);
    if (!items.length) return { error: 'No valid meal items supplied.' };
    tx(() => {
      for (const it of items) {
        run(
          `INSERT INTO nutrition_logs (user_id, date, meal_type, food_name, grams, calories, protein_g, carbs_g, fat_g, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live_voice')`,
          userId, date, it.meal_type, it.food_name, it.grams, it.calories, it.protein_g, it.carbs_g, it.fat_g
        );
      }
    });
    sendClient({ type: 'ui_action', action: 'refresh', kind: 'nutrition' });
    return { ok: true, logged: items.length, total_kcal: Math.round(items.reduce((s, i) => s + i.calories, 0)), items };
  }
  if (name === 'navigate') {
    const path = String(args?.path || '').trim();
    if (!ALLOW_PATHS.has(path)) return { error: 'Invalid route.' };
    sendClient({ type: 'ui_action', action: 'navigate', path });
    return { ok: true, path };
  }
  if (name === 'start_workout') {
    sendClient({ type: 'ui_action', action: 'start_workout' });
    return { ok: true };
  }
  return { error: `Unknown tool: ${name}` };
}

export { TOOL_DECLS, executeTool, getAthleteSnapshot };

export async function mintLiveToken(user) {
  if (!config.groq.geminiApiKey) throw new Error('GEMINI_API_KEY is not configured.');
  const expireTime = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(Date.now() + 60 * 1000).toISOString();
  const r = await fetch('https://generativelanguage.googleapis.com/v1alpha/auth_tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.groq.geminiApiKey },
    body: JSON.stringify({ uses: 1, expireTime, newSessionExpireTime }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data?.name) {
    throw new Error(data?.error?.message || `Ephemeral token failed (${r.status})`);
  }
  const snap = getAthleteSnapshot(user.id);
  stats.totalSessions += 1;
  return {
    token: data.name,
    model: LIVE_MODEL,
    wsUrl: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(data.name)}`,
    setup: {
      model: LIVE_MODEL,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{
          text: `You are FitForge Live Coach speaking directly with ${user.name || 'the athlete'}.
Keep every spoken answer punchy, friendly, and under 35 words. Use their real numbers.
Call the provided tools whenever they ask to log food, log weight, open a page, start a workout, or check today's totals.
No medical diagnosis; refer out for sharp pain or injury.
ATHLETE SNAPSHOT: ${JSON.stringify(snap)}`,
        }],
      },
      tools: TOOL_DECLS,
    },
  };
}

export function attachLiveCoach(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url || '', 'http://localhost').pathname; } catch { socket.destroy(); return; }
    if (pathname !== '/api/ai/live') return;

    if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
    }
    if (!config.groq.geminiApiKey) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return;
    }

    const token = parseCookie(req.headers.cookie);
    const claims = verifyToken(token);
    if (!claims?.sub) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
    }
    const user = get('SELECT id, name, session_version FROM users WHERE id = ?', Number(claims.sub));
    if (!user || Number(claims.sv || 0) !== Number(user.session_version || 1)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return;
    }
    if (activeByUser.size >= MAX_TOTAL_SESSIONS && !activeByUser.has(user.id)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); socket.destroy(); return;
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      handleLiveSession(client, user);
    });
  });
}

function handleLiveSession(client, user) {
  // Replace any older live session from the same user.
  const prev = activeByUser.get(user.id);
  if (prev) { try { prev.close(1000, 'Replaced by new session'); } catch { /* ignore */ } }
  activeByUser.set(user.id, client);
  stats.totalSessions += 1;

  const sendClient = (obj) => {
    if (client.readyState === 1) client.send(JSON.stringify(obj));
  };

  const snap = getAthleteSnapshot(user.id);
  const upstream = new WebSocket(
    `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(config.groq.geminiApiKey)}`
  );

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(killTimer);
    if (activeByUser.get(user.id) === client) activeByUser.delete(user.id);
    try { if (upstream.readyState <= 1) upstream.close(); } catch { /* ignore */ }
    try { if (client.readyState <= 1) client.close(); } catch { /* ignore */ }
  };
  const killTimer = setTimeout(() => {
    sendClient({ type: 'error', message: 'Live voice session reached 10-minute cap.' });
    cleanup();
  }, MAX_SESSION_MS);

  upstream.addEventListener('open', () => {
    upstream.send(JSON.stringify({
      setup: {
        model: LIVE_MODEL,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [{
            text: `You are FitForge Live Coach speaking directly with ${user.name || 'the athlete'}.
Keep every spoken answer punchy, friendly, and under 35 words. Use their real numbers.
Call the provided tools whenever they ask to log food, log weight, open a page, start a workout, or check today's totals.
No medical diagnosis; refer out for sharp pain or injury.
ATHLETE SNAPSHOT: ${JSON.stringify(snap)}`,
          }],
        },
        tools: TOOL_DECLS,
      },
    }));
  });

  upstream.addEventListener('message', async (ev) => {
    let msg;
    try {
      const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
      msg = JSON.parse(raw);
    } catch { return; }

    if (msg.setupComplete) {
      sendClient({ type: 'ready', model: LIVE_MODEL.replace('models/', '') });
      return;
    }
    if (msg.toolCall?.functionCalls?.length) {
      const responses = msg.toolCall.functionCalls.map((fc) => {
        const result = executeTool(user.id, fc.name, fc.args || {}, sendClient);
        sendClient({ type: 'tool', name: fc.name, args: fc.args || {}, result });
        return { id: fc.id, name: fc.name, response: { result } };
      });
      if (upstream.readyState === 1) {
        upstream.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      }
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) sendClient({ type: 'interrupted' });
    if (sc.inputTranscription?.text) sendClient({ type: 'transcript', role: 'user', text: sc.inputTranscription.text });
    if (sc.outputTranscription?.text) sendClient({ type: 'transcript', role: 'assistant', text: sc.outputTranscription.text });
    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data) {
        sendClient({ type: 'audio', data: p.inlineData.data, mimeType: p.inlineData.mimeType || 'audio/pcm;rate=24000' });
      }
    }
    if (sc.turnComplete) sendClient({ type: 'turn_complete' });
  });

  upstream.addEventListener('error', () => {
    sendClient({ type: 'error', message: 'Live voice upstream connection failed.' });
    cleanup();
  });
  upstream.addEventListener('close', (e) => {
    if (!closed && e.code && e.code !== 1000) {
      sendClient({ type: 'error', message: e.reason || `Live voice closed (${e.code}).` });
    }
    cleanup();
  });

  client.on('message', (rawBuf) => {
    if (upstream.readyState !== 1) return;
    let msg;
    try { msg = JSON.parse(rawBuf.toString()); } catch { return; }
    if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length < 300_000) {
      upstream.send(JSON.stringify({
        realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: msg.data }] },
      }));
    } else if (msg.type === 'text' && typeof msg.text === 'string') {
      const text = msg.text.trim().slice(0, 600);
      if (text) {
        upstream.send(JSON.stringify({
          clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true },
        }));
      }
    } else if (msg.type === 'end') {
      cleanup();
    }
  });
  client.on('close', cleanup);
  client.on('error', cleanup);
}
