import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import useStore from '../store/useStore.js';
import api from '../lib/api.js';
import { todayISO } from '../lib/format.js';
import { checkMic, micErrorMessage } from '../lib/mic.js';
import {
  supportsSpeech, startDictation, speechErrorMessage,
  sttServiceBroken, preferWhisper, rememberWhisper, speakText, stopSpeaking,
} from '../lib/speech.js';
import { Icon, Spinner } from './ui.jsx';

const shouldSpeak = () => {
  try { return localStorage.getItem('fitforge_voice_replies') !== 'false'; } catch { return true; }
};

/** Compact global voice-command trigger living in TopBar. */
export default function VoiceCommand() {
  const navigate = useNavigate();
  const location = useLocation();
  const { toast, handleError, setCoachOpen, setCmdOpen, refreshAiStatus, aiStatus } = useStore();
  const [state, setState] = useState('idle'); // idle | listening | working
  const stopRef = useRef(null);
  const recorderRef = useRef(null);
  const audioRef = useRef(null);
  const canMic = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia);
  const speechOK = supportsSpeech();

  useEffect(() => () => {
    try { audioRef.current?.pause(); } catch { /* gone */ }
    stopSpeaking();
  }, []);

  if (!canMic && !speechOK) return null;

  const speakAiReply = (reply) => {
    if (!reply || !shouldSpeak()) return;
    try { audioRef.current?.pause(); } catch { /* ignore */ }
    stopSpeaking();
    if (aiStatus?.ttsProvider === 'browser') {
      speakText(reply);
      return;
    }
    api.ai.speak(reply).then(async (blob) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => { URL.revokeObjectURL(url); audioRef.current = null; };
      await audio.play().catch(() => { URL.revokeObjectURL(url); speakText(reply); });
    }).catch(() => speakText(reply));
  };

  const runAction = async (text) => {
    const clean = String(text || '').trim();
    if (!clean) { toast('Heard nothing — try again closer to the mic.', 'warn'); return; }
    setState('working');
    try {
      const date = todayISO();
      const out = await api.ai.command(clean, { current_view: location.pathname, date });
      const act = out?.action || {};
      const reply = out?.reply || act.reply || '';

      if (act.type === 'navigate' && act.path) {
        navigate(act.path);
      } else if (act.type === 'start_workout') {
        navigate('/training', { state: { autoStart: true } });
      } else if (act.type === 'open_coach') {
        setCoachOpen(true);
      } else if (act.type === 'open_search') {
        setCmdOpen(true);
      } else if (act.type === 'generate_plan') {
        navigate(act.kind === 'nutrition' ? '/nutrition' : '/training');
      } else if (act.type === 'log_weight' && act.weight_kg) {
        await api.progress.addMetric({ date, weight_kg: act.weight_kg, ...(act.body_fat_pct ? { body_fat_pct: act.body_fat_pct } : {}) });
        window.dispatchEvent(new CustomEvent('fitforge:data-changed', { detail: { kind: 'progress' } }));
      } else if (act.type === 'log_meal' && act.items?.length) {
        await api.nutrition.logBatch({ date, items: act.items });
        window.dispatchEvent(new CustomEvent('fitforge:data-changed', { detail: { kind: 'nutrition' } }));
      }

      refreshAiStatus();
      const label = reply || `Heard: "${clean}"`;
      toast(label, act.type === 'ask_coach' ? 'info' : 'ok', act.type === 'ask_coach' ? 7500 : 3800);
      speakAiReply(reply);
    } catch (err) {
      handleError(err, 'Voice command failed.');
    } finally {
      setState('idle');
    }
  };

  const startServerAudio = async () => {
    const pre = await checkMic();
    if (!pre.ok) { toast(pre.reason, 'warn', 5500); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setState('working');
        try {
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
          const res = await api.ai.transcribe(blob);
          await runAction(res.text || '');
        } catch (err) {
          handleError(err, 'Audio transcription failed.');
          setState('idle');
        }
      };
      rec.start();
      recorderRef.current = rec;
      setState('listening');
      toast('Listening… tap mic again when done.', 'info', 2500);
    } catch (err) {
      toast(micErrorMessage(err), 'warn', 5000);
      setState('idle');
    }
  };

  const toggle = async () => {
    if (state === 'working') return;
    if (state === 'listening') {
      stopRef.current?.();
      stopRef.current = null;
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
      return;
    }
    if (speechOK && !preferWhisper()) {
      setState('listening');
      toast('Listening… say e.g. "log 2 eggs for breakfast" or "open nutrition".', 'info', 2800);
      stopRef.current = startDictation({
        onFinal: (t) => {
          stopRef.current = null;
          runAction(t);
        },
        onError: (e) => {
          stopRef.current = null;
          setState('idle');
          if (sttServiceBroken(e)) {
            rememberWhisper();
            startServerAudio();
          } else {
            toast(speechErrorMessage(e), 'warn', 4500);
          }
        },
      });
      return;
    }
    await startServerAudio();
  };

  return (
    <button
      type="button"
      className={`nav-tool-btn ${state === 'listening' ? 'rec-pulse' : ''}`}
      onClick={toggle}
      disabled={state === 'working'}
      aria-label={state === 'listening' ? 'Stop voice command' : 'Voice command'}
      title='Voice command — e.g. "Log 2 eggs for breakfast", "Log weight 74 kg", "Open nutrition"'
      style={state === 'listening' ? { color: 'var(--ember)', boxShadow: 'var(--sh-inset-sm)' } : undefined}
    >
      {state === 'working' ? <Spinner size={14} /> : <Icon name="mic" size={16} />}
    </button>
  );
}
