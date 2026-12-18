import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import useStore from '../store/useStore.js';
import api from '../lib/api.js';
import { Button, Chip, Icon, Input, Spinner } from './ui.jsx';

function floatToPcm16Base64(input, inRate, outRate = 16000) {
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const s = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)] || 0));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(pcm.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function base64Pcm16ToFloat32(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 0x8000;
  return out;
}

/**
 * Real-time Gemini Live native-audio voice coach.
 * Uses a single-use server-minted ephemeral token (POST /api/ai/live/token) to
 * connect directly to Gemini Live WS — works on Catalyst HTTPS, mobile, and
 * localhost without ever exposing GEMINI_API_KEY to the browser. Tool calls
 * execute server-side via authenticated POST /api/ai/live/tool.
 */
export default function LiveCoachPanel() {
  const navigate = useNavigate();
  const { toast } = useStore();
  const [status, setStatus] = useState('idle'); // idle | connecting | live | error
  const [micOn, setMicOn] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [lines, setLines] = useState([]);
  const [typed, setTyped] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const wsRef = useRef(null);
  const streamRef = useRef(null);
  const capCtxRef = useRef(null);
  const procRef = useRef(null);
  const playCtxRef = useRef(null);
  const nextPlayAtRef = useRef(0);
  const sourcesRef = useRef(new Set());
  const scrollRef = useRef(null);

  useEffect(() => {
    scrollRef.current?.scrollTo?.({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [lines]);

  const stopAudioQueue = () => {
    for (const s of sourcesRef.current) { try { s.stop(); } catch { /* ended */ } }
    sourcesRef.current.clear();
    nextPlayAtRef.current = 0;
    setSpeaking(false);
  };

  const stopMic = () => {
    try { procRef.current?.disconnect(); } catch { /* ignore */ }
    procRef.current = null;
    try { streamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    streamRef.current = null;
    try { capCtxRef.current?.close(); } catch { /* ignore */ }
    capCtxRef.current = null;
    setMicOn(false);
  };

  const disconnect = () => {
    stopMic();
    stopAudioQueue();
    if (wsRef.current) {
      try { wsRef.current.close(); } catch { /* ignore */ }
      wsRef.current = null;
    }
    try { playCtxRef.current?.close(); } catch { /* ignore */ }
    playCtxRef.current = null;
    setStatus('idle');
  };

  useEffect(() => disconnect, []);

  const queuePcm = (b64, mimeType = '') => {
    const m = /rate=(\d+)/.exec(mimeType);
    const rate = m ? Number(m[1]) : 24000;
    if (!playCtxRef.current || playCtxRef.current.state === 'closed') {
      const AC = window.AudioContext || window.webkitAudioContext;
      playCtxRef.current = new AC();
      nextPlayAtRef.current = 0;
    }
    const ctx = playCtxRef.current;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const f32 = base64Pcm16ToFloat32(b64);
    const buf = ctx.createBuffer(1, f32.length, rate);
    buf.getChannelData(0).set(f32);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.02, nextPlayAtRef.current);
    nextPlayAtRef.current = startAt + buf.duration;
    sourcesRef.current.add(src);
    setSpeaking(true);
    src.onended = () => {
      sourcesRef.current.delete(src);
      if (!sourcesRef.current.size) setSpeaking(false);
    };
    src.start(startAt);
  };

  const appendLine = (role, text, merge = false) => {
    setLines((prev) => {
      if (merge && prev.length && prev[prev.length - 1].role === role) {
        const copy = prev.slice();
        copy[copy.length - 1] = { ...copy[copy.length - 1], text: `${copy[copy.length - 1].text}${text}` };
        return copy;
      }
      return [...prev.slice(-24), { role, text }];
    });
  };

  const runUiAction = (uiAction) => {
    if (!uiAction) return;
    if (uiAction.action === 'navigate' && uiAction.path) navigate(uiAction.path);
    else if (uiAction.action === 'start_workout') navigate('/training', { state: { autoStart: true } });
    else if (uiAction.action === 'refresh') {
      window.dispatchEvent(new CustomEvent('fitforge:data-changed', { detail: { kind: uiAction.kind } }));
    }
  };

  const startMic = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      toast('Microphone unavailable here — type below to hear Live AI voice.', 'warn');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => {
        if (wsRef.current?.readyState !== 1) return;
        const b64 = floatToPcm16Base64(ev.inputBuffer.getChannelData(0), ctx.sampleRate, 16000);
        wsRef.current.send(JSON.stringify({
          realtimeInput: { mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64 }] },
        }));
      };
      src.connect(proc);
      proc.connect(ctx.destination);
      streamRef.current = stream;
      capCtxRef.current = ctx;
      procRef.current = proc;
      setMicOn(true);
    } catch {
      toast('Mic blocked — allow mic permission or type below.', 'warn');
    }
  };

  const connect = async () => {
    disconnect();
    setErrMsg('');
    setStatus('connecting');
    try {
      const cfg = await api.ai.liveToken();
      const ws = new WebSocket(cfg.wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ setup: cfg.setup }));
      };
      ws.onmessage = async (ev) => {
        let msg;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : await ev.data.text();
          msg = JSON.parse(raw);
        } catch { return; }

        if (msg.setupComplete) {
          setStatus('live');
          setLines([{ role: 'system', text: `Connected to ${String(cfg.model || '').replace('models/', '')}. Speak naturally or type below.` }]);
          startMic();
          return;
        }
        if (msg.toolCall?.functionCalls?.length) {
          const responses = [];
          for (const fc of msg.toolCall.functionCalls) {
            try {
              const out = await api.ai.liveTool(fc.name, fc.args || {});
              runUiAction(out?.uiAction);
              appendLine('tool', `Ran ${fc.name}${out?.result?.error ? ` (${out.result.error})` : ' ✓'}`);
              responses.push({ id: fc.id, name: fc.name, response: { result: out?.result || { ok: true } } });
            } catch (err) {
              responses.push({ id: fc.id, name: fc.name, response: { result: { error: err.message } } });
            }
          }
          if (ws.readyState === 1) ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
          return;
        }
        const sc = msg.serverContent;
        if (!sc) return;
        if (sc.interrupted) stopAudioQueue();
        if (sc.inputTranscription?.text) appendLine('user', sc.inputTranscription.text, true);
        if (sc.outputTranscription?.text) appendLine('assistant', sc.outputTranscription.text, true);
        for (const p of sc.modelTurn?.parts || []) {
          if (p.inlineData?.data) queuePcm(p.inlineData.data, p.inlineData.mimeType || 'audio/pcm;rate=24000');
        }
      };
      ws.onerror = () => {
        setErrMsg('Could not connect to Gemini Live. Use regular Chat voice here.');
        setStatus('error');
        stopMic();
      };
      ws.onclose = (e) => {
        stopMic();
        if (e.code && e.code !== 1000) {
          setErrMsg(e.reason || `Live voice closed (${e.code}).`);
          setStatus('error');
        } else {
          setStatus((s) => (s === 'error' ? s : 'idle'));
        }
      };
    } catch (err) {
      setErrMsg(err?.message || 'Could not start Live voice session.');
      setStatus('error');
    }
  };

  const sendText = (e) => {
    e.preventDefault();
    const clean = typed.trim();
    if (!clean || wsRef.current?.readyState !== 1) return;
    setTyped('');
    appendLine('user', clean);
    wsRef.current.send(JSON.stringify({
      clientContent: { turns: [{ role: 'user', parts: [{ text: clean }] }], turnComplete: true },
    }));
  };

  return (
    <div className="stack gap-10" style={{ flex: 1, minHeight: 0 }}>
      <div className="row-between gap-8" style={{ paddingBottom: 4, borderBottom: '1px solid var(--line-2)' }}>
        <div className="row gap-6">
          <Chip tone={status === 'live' ? 'teal' : status === 'error' ? 'warn' : 'ghost'}>
            {status === 'live' ? (speaking ? 'Speaking…' : micOn ? 'Listening' : 'Live') : status === 'connecting' ? 'Connecting…' : status === 'error' ? 'Unavailable' : 'Ready'}
          </Chip>
          <span className="tiny muted">Native audio</span>
        </div>
        <div className="row gap-6">
          {status === 'live' && (
            <Button size="sm" variant={micOn ? 'soft' : 'ghost'} onClick={() => (micOn ? stopMic() : startMic())} aria-label={micOn ? 'Mute mic' : 'Unmute mic'}>
              <Icon name="mic" size={14} /> {micOn ? 'Mic ON' : 'Muted'}
            </Button>
          )}
          <Button size="sm" variant={status === 'live' ? 'danger' : 'ember'} onClick={status === 'live' || status === 'connecting' ? disconnect : connect} disabled={status === 'connecting'}>
            {status === 'connecting' ? <Spinner size={13} /> : <Icon name={status === 'live' ? 'close' : 'spark'} size={13} />}
            {status === 'live' ? 'End' : 'Start Live'}
          </Button>
        </div>
      </div>

      <div className="chat-scroll" ref={scrollRef} style={{ flex: 1, maxHeight: 'none' }} aria-live="polite">
        {!lines.length && status !== 'error' && (
          <div className="small muted" style={{ padding: 12, lineHeight: 1.55 }}>
            Hands-free real-time AI voice coach powered by Gemini Live Native Audio. Talk naturally to check macros, log meals, log weight, or jump straight into your workout.
          </div>
        )}
        {errMsg && <div className="small" style={{ color: 'var(--ember-text)', padding: 10 }}>{errMsg}</div>}
        {lines.map((l, i) => (
          <div
            key={i}
            className={l.role === 'user' ? 'bubble bubble-user' : l.role === 'assistant' ? 'bubble bubble-ai' : 'tiny muted'}
            style={l.role === 'tool' || l.role === 'system' ? { padding: '2px 6px' } : undefined}
          >
            {l.text}
          </div>
        ))}
      </div>

      {status === 'live' && (
        <form className="row gap-8" onSubmit={sendText}>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Or type to hear Live voice…" maxLength={600} aria-label="Live coach message" />
          <Button type="submit" variant="ember" disabled={!typed.trim()} aria-label="Send to live coach">
            <Icon name="send" size={15} />
          </Button>
        </form>
      )}
    </div>
  );
}
