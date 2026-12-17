import React, { useEffect, useState, useMemo } from 'react';
import useStore from '../store/useStore.js';
import api from '../lib/api.js';
import useTilt from '../hooks/useTilt.js';
import { Button, Card, Chip, Icon, Reveal } from './ui.jsx';
import { PasswordInput } from './Controls.jsx';
import GoogleSignIn from './GoogleSignIn.jsx';
import { bmr, tdee, calorieTarget, macroTargets, bmi, weeklyRate } from '../lib/calc.js';
import { nf } from '../lib/format.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const PILLARS = [
  {
    icon: 'dumbbell',
    title: 'Training',
    body: 'Structured splits tailored to your schedule, equipment, and mobility—with live set logging and rest timers.',
  },
  {
    icon: 'flame',
    title: 'Nutrition',
    body: 'Daily calorie and macro targets derived from your baseline, paired with fast meal and portion logging.',
  },
  {
    icon: 'chart',
    title: 'Progress',
    body: 'Estimated 1RM trends, weekly volume, bodyweight history, and consistency heatmaps in one view.',
  },
];

export default function Landing() {
  const { login, register, loginDemo, handleError } = useStore();
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [apiError, setApiError] = useState('');
  const [counts, setCounts] = useState({ exercises: 102, foods: 62 });
  const tilt = useTilt({ max: 4 });
  const [copiedMacros, setCopiedMacros] = useState(false);

  const [calcSex, setCalcSex] = useState('male');
  const [calcGoal, setCalcGoal] = useState('recomp');
  const [calcActivity, setCalcActivity] = useState('moderate');
  const [calcAge, setCalcAge] = useState(28);
  const [calcWeight, setCalcWeight] = useState(78);
  const [calcHeight, setCalcHeight] = useState(178);

  useEffect(() => {
    Promise.all([
      api.training.exercises().catch(() => null),
      api.nutrition.foods().catch(() => null),
    ]).then(([ex, fo]) => {
      setCounts({ exercises: ex?.count ?? 102, foods: fo?.count ?? 62 });
    });
  }, []);

  const calcProfile = useMemo(() => ({
    sex: calcSex,
    age: calcAge,
    weight_kg: calcWeight,
    height_cm: calcHeight,
    goal: calcGoal,
    activity_level: calcActivity,
  }), [calcSex, calcAge, calcWeight, calcHeight, calcGoal, calcActivity]);

  const calcResults = useMemo(() => ({
    bmrVal: bmr(calcProfile),
    tdeeVal: tdee(calcProfile),
    targetKcal: calorieTarget(calcProfile),
    macros: macroTargets(calcProfile),
    bmiVal: bmi(calcProfile),
    rate: weeklyRate(calcProfile),
  }), [calcProfile]);

  const set = (k) => (e) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setErrors((x) => ({ ...x, [k]: undefined }));
  };

  const validate = () => {
    const e = {};
    if (mode === 'register' && form.name.trim().length < 2) e.name = 'Please enter your name.';
    if (!EMAIL_RE.test(form.email.trim())) e.email = 'Please enter a valid email address.';
    if (mode === 'register' && form.password.length < 12) e.password = 'At least 12 characters.';
    if (mode === 'login' && !form.password) e.password = 'Enter your password.';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const submit = async (e) => {
    e.preventDefault();
    setApiError('');
    if (!validate()) return;
    setBusy(true);
    try {
      if (mode === 'login') await login(form.email.trim(), form.password);
      else await register(form.name.trim(), form.email.trim(), form.password);
    } catch (err) {
      setApiError(err.message || 'Unable to sign in. Please try again.');
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  const demoLogin = async () => {
    setBusy(true);
    setApiError('');
    try {
      await loginDemo();
    } catch (err) {
      setApiError(err.message || 'Demo session unavailable.');
      handleError(err);
    } finally {
      setBusy(false);
    }
  };

  const scrollTo = (id) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  };

  const copyMacros = () => {
    const text = `Daily Target: ${nf(calcResults.targetKcal)} kcal | Protein: ${calcResults.macros.protein_g}g | Carbs: ${calcResults.macros.carbs_g}g | Fat: ${calcResults.macros.fat_g}g`;
    try {
      navigator.clipboard?.writeText(text);
      setCopiedMacros(true);
      setTimeout(() => setCopiedMacros(false), 2200);
    } catch {}
  };

  return (
    <div className="shell landing-shell">
      {/* Header */}
      <header className="public-header" aria-label="Primary navigation">
        <div className="wrap row-between">
          <button
            type="button"
            className="brand"
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            style={{ background: 'transparent', border: 0, padding: 0, cursor: 'pointer' }}
            aria-label="FitForge home"
          >
            <span className="brand-mark brand-logo"><img src="/logo-mark.png" alt="FitForge" width="28" height="28" /></span>
            <span>FitForge</span>
          </button>

          <nav className="public-nav-links" aria-label="Sections">
            <button type="button" className="public-nav-link" onClick={() => scrollTo('features')}>Features</button>
            <button type="button" className="public-nav-link" onClick={() => scrollTo('calculator')}>Calculator</button>
          </nav>

          <div className="row gap-8">
            <Button variant="ghost" size="sm" onClick={() => { setMode('login'); scrollTo('access'); }}>
              Sign in
            </Button>
            <Button
              variant="ember"
              size="sm"
              onClick={demoLogin}
              disabled={busy}
              loading={busy}
              aria-label="Demo account"
            >
              Try demo
            </Button>
          </div>
        </div>
      </header>

      <main id="main">
        {/* Hero */}
        <section className="hero" aria-label="Overview" style={{ position: 'relative' }}>
          <div className="hero-glow-layer" aria-hidden="true" />
          <div className="wrap hero-grid">
            <div>
              <h1>Train smarter.<br />Track <span>every rep</span>.</h1>
              <p className="hero-sub">
                Structured strength plans, daily macro targets, and clear progress analytics—unified for desktop and mobile.
              </p>
              <div className="hero-cta">
                <Button variant="ember" size="lg" onClick={() => { setMode('register'); scrollTo('access'); }}>
                  Get started <Icon name="arrowRight" size={16} />
                </Button>
                <Button
                  variant="soft"
                  size="lg"
                  onClick={demoLogin}
                  disabled={busy}
                  loading={busy}
                  aria-label="Demo account"
                >
                  <Icon name="play" size={14} /> Live demo
                </Button>
              </div>
              <p className="tiny muted landing-meta">
                {counts.exercises} exercises · {counts.foods} foods · Google Sign-In
              </p>
            </div>

            <div style={{ perspective: 1000 }}>
              <div
                ref={tilt.ref}
                onMouseMove={tilt.onMouseMove}
                onMouseLeave={tilt.onMouseLeave}
                className="card preview-card"
                style={{ willChange: 'transform' }}
              >
                <div className="row-between" style={{ marginBottom: 14 }}>
                  <span className="eyebrow">Weekly Overview</span>
                  <Chip tone="ok"><Icon name="check" size={11} /> 3 / 4 sessions</Chip>
                </div>
                <div className="row-between" style={{ alignItems: 'baseline' }}>
                  <div>
                    <div className="num-hero" style={{ color: 'var(--ember)' }}>
                      48.2k<span className="small muted"> kg</span>
                    </div>
                    <div className="tiny muted">volume this week</div>
                  </div>
                  <div className="stack gap-4" style={{ alignItems: 'flex-end' }}>
                    <span className="tiny muted">streak</span>
                    <span className="mono strong preview-streak">6 days</span>
                  </div>
                </div>
                <div className="stack gap-8" style={{ marginTop: 16 }}>
                  {[['Protein', 88, 'teal'], ['Carbs', 64, 'violet'], ['Fat', 71, 'amber']].map(([l, w, t]) => (
                    <div key={l} className="row gap-8">
                      <span className="tiny strong" style={{ width: 54 }}>{l}</span>
                      <div className="bar flex-1" style={{ height: 7 }}>
                        <div className={`bar-fill bar-${t}`} style={{ width: `${w}%` }} />
                      </div>
                      <span className="tiny mono muted" style={{ width: 32, textAlign: 'right' }}>{w}%</span>
                    </div>
                  ))}
                </div>
                <div className="stack gap-6" style={{ marginTop: 16 }}>
                  {[['Barbell Bench Press', '4 × 8 · 100 kg'], ['Barbell Row', '4 × 8 · 82 kg']].map(([ex, meta]) => (
                    <div key={ex} className="ex-row preview-row">
                      <span className="small strong">{ex}</span>
                      <span className="tiny mono muted">{meta}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Core Pillars */}
        <section className="section section-tight" id="features">
          <div className="wrap">
            <div className="grid grid-3">
              {PILLARS.map((f, i) => (
                <Reveal key={f.title} delay={i * 60}>
                  <Card hover className="stack gap-10" style={{ height: '100%' }}>
                    <span className="brand-mark" style={{ background: 'var(--ember-soft)' }}>
                      <Icon name={f.icon} size={17} style={{ color: 'var(--ember)' }} />
                    </span>
                    <h3>{f.title}</h3>
                    <p className="small muted" style={{ lineHeight: 1.6 }}>{f.body}</p>
                  </Card>
                </Reveal>
              ))}
            </div>
          </div>
        </section>

        {/* Interactive Macro Calculator */}
        <section className="section section-tight" id="calculator">
          <div className="wrap">
            <Reveal>
              <div className="section-head">
                <span className="eyebrow" style={{ color: 'var(--ember)' }}>Macro Calculator</span>
                <h2 className="section-title" style={{ marginTop: 6 }}>Estimate your daily targets.</h2>
                <p className="section-sub">
                  Calculated live with the Mifflin-St Jeor equation—adjust your baseline and goal to preview calorie and macro splits.
                </p>
              </div>
            </Reveal>

            <Reveal delay={50}>
              <Card solid className="card-pad-lg">
                <div className="grid grid-side calc-grid">
                  <div className="stack gap-16">
                    <div>
                      <span className="label">Goal</span>
                      <div className="row gap-6" style={{ flexWrap: 'wrap', marginTop: 8 }}>
                        {[
                          ['fat_loss', 'Fat Loss', 'ember'],
                          ['recomp', 'Recomp', 'teal'],
                          ['muscle_gain', 'Muscle Gain', 'ok'],
                          ['strength', 'Strength', 'warn'],
                          ['endurance', 'Endurance', 'ghost'],
                        ].map(([id, label, tone]) => (
                          <Chip
                            key={id}
                            tone={calcGoal === id ? tone : ''}
                            active={calcGoal === id}
                            onClick={() => setCalcGoal(id)}
                          >
                            {label}
                          </Chip>
                        ))}
                      </div>
                    </div>

                    <div>
                      <span className="label">Sex</span>
                      <div className="row gap-6" style={{ marginTop: 8 }}>
                        {['male', 'female'].map((s) => (
                          <Chip
                            key={s}
                            active={calcSex === s}
                            onClick={() => setCalcSex(s)}
                            style={{ textTransform: 'capitalize' }}
                          >
                            {s}
                          </Chip>
                        ))}
                      </div>
                    </div>

                    <div className="slider-row">
                      <div className="row-between">
                        <span className="label">Weight</span>
                        <span className="mono strong">{calcWeight} kg</span>
                      </div>
                      <input type="range" className="slider" min={40} max={140} value={calcWeight} onChange={(e) => setCalcWeight(Number(e.target.value))} aria-label="Bodyweight" />
                    </div>

                    <div className="slider-row">
                      <div className="row-between">
                        <span className="label">Height</span>
                        <span className="mono strong">{calcHeight} cm</span>
                      </div>
                      <input type="range" className="slider" min={140} max={210} value={calcHeight} onChange={(e) => setCalcHeight(Number(e.target.value))} aria-label="Height" />
                    </div>

                    <div className="slider-row">
                      <div className="row-between">
                        <span className="label">Age</span>
                        <span className="mono strong">{calcAge} yrs</span>
                      </div>
                      <input type="range" className="slider" min={18} max={75} value={calcAge} onChange={(e) => setCalcAge(Number(e.target.value))} aria-label="Age" />
                    </div>

                    <div>
                      <span className="label">Activity</span>
                      <div className="row gap-6" style={{ flexWrap: 'wrap', marginTop: 8 }}>
                        {[
                          ['sedentary', 'Sedentary'],
                          ['light', 'Light'],
                          ['moderate', 'Moderate'],
                          ['active', 'Active'],
                          ['athlete', 'Athlete'],
                        ].map(([id, label]) => (
                          <Chip key={id} active={calcActivity === id} onClick={() => setCalcActivity(id)}>
                            {label}
                          </Chip>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="stack gap-16 calc-output">
                    <div className="row-between">
                      <span className="eyebrow">Daily Target</span>
                      <Chip tone="ember">BMI {calcResults.bmiVal}</Chip>
                    </div>

                    <div>
                      <div className="num-hero" style={{ color: 'var(--ember)' }}>
                        {nf(calcResults.targetKcal)}
                        <span className="small muted font-normal"> kcal</span>
                      </div>
                      <div className="row gap-10 tiny muted" style={{ marginTop: 6, flexWrap: 'wrap' }}>
                        <span>BMR <b>{nf(calcResults.bmrVal)}</b></span>
                        <span>·</span>
                        <span>TDEE <b>{nf(calcResults.tdeeVal)}</b></span>
                        {calcResults.rate !== 0 && (
                          <>
                            <span>·</span>
                            <span style={{ color: calcResults.rate < 0 ? 'var(--ok-text)' : 'var(--teal-text)' }}>
                              {calcResults.rate > 0 ? `+${calcResults.rate}` : calcResults.rate} kg/wk
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <hr className="divider" style={{ margin: '4px 0' }} />

                    <div className="stack gap-12">
                      {[
                        ['Protein', calcResults.macros.protein_g, 'teal', calcResults.macros.protein_g * 4],
                        ['Carbs', calcResults.macros.carbs_g, 'violet', calcResults.macros.carbs_g * 4],
                        ['Fat', calcResults.macros.fat_g, 'amber', calcResults.macros.fat_g * 9],
                      ].map(([label, grams, tone, cal]) => {
                        const share = Math.round((cal / calcResults.targetKcal) * 100);
                        return (
                          <div key={label} className="stack gap-4">
                            <div className="row-between small">
                              <span className="strong">{label}</span>
                              <span className="mono strong">
                                {grams}g <span className="tiny muted font-normal">({share}%)</span>
                              </span>
                            </div>
                            <div className="bar" style={{ height: 7 }}>
                              <div className={`bar-fill bar-${tone}`} style={{ width: `${Math.min(100, share)}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="row-between tiny muted">
                      <span className="row gap-4"><Icon name="droplet" size={13} style={{ color: 'var(--teal)' }} /> {calcResults.macros.water_l}L water</span>
                      <span className="row gap-4"><Icon name="leaf" size={13} style={{ color: 'var(--amber)' }} /> {calcResults.macros.fiber_g}g fiber</span>
                    </div>

                    <div className="row gap-8" style={{ marginTop: 4 }}>
                      <Button variant="ember" block onClick={() => { setMode('register'); scrollTo('access'); }}>
                        Use these targets <Icon name="arrowRight" size={15} />
                      </Button>
                      <Button variant="ghost" onClick={copyMacros} aria-label="Copy macro targets" title="Copy macro targets">
                        <Icon name={copiedMacros ? 'check' : 'copy'} size={15} />
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            </Reveal>
          </div>
        </section>

        {/* Sign In / Create Account */}
        <section className="section section-access" id="access">
          <div className="wrap-narrow" style={{ maxWidth: 460, marginInline: 'auto' }}>
            <Reveal>
              <Card className="card-pad-lg">
                <div className="row gap-6" style={{ marginBottom: 16, justifyContent: 'center' }}>
                  <Chip active={mode === 'login'} onClick={() => { setMode('login'); setErrors({}); setApiError(''); }}>Sign in</Chip>
                  <Chip active={mode === 'register'} onClick={() => { setMode('register'); setErrors({}); setApiError(''); }}>Create account</Chip>
                </div>
                <h2 className="center">{mode === 'login' ? 'Sign in to FitForge' : 'Create your account'}</h2>
                <form onSubmit={submit} className="stack gap-12" style={{ marginTop: 18 }} noValidate>
                  {mode === 'register' && (
                    <div className="field">
                      <label className="label" htmlFor="auth-name">Name</label>
                      <input
                        id="auth-name"
                        className="input"
                        value={form.name}
                        onChange={set('name')}
                        placeholder="Alex"
                        autoComplete="name"
                        aria-invalid={Boolean(errors.name)}
                        aria-describedby={errors.name ? 'auth-name-error' : undefined}
                      />
                      {errors.name && <span id="auth-name-error" className="field-error">{errors.name}</span>}
                    </div>
                  )}
                  <div className="field">
                    <label className="label" htmlFor="auth-email">Email</label>
                    <input
                      id="auth-email"
                      className="input"
                      type="email"
                      value={form.email}
                      onChange={set('email')}
                      placeholder="you@example.com"
                      autoComplete="email"
                      inputMode="email"
                      spellCheck={false}
                      aria-invalid={Boolean(errors.email)}
                      aria-describedby={errors.email ? 'auth-email-error' : undefined}
                    />
                    {errors.email && <span id="auth-email-error" className="field-error">{errors.email}</span>}
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="auth-password">Password</label>
                    <PasswordInput
                      id="auth-password"
                      value={form.password}
                      onChange={set('password')}
                      autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                      ariaInvalid={Boolean(errors.password)}
                      aria-describedby={errors.password ? 'auth-password-error' : undefined}
                    />
                    {errors.password && <span id="auth-password-error" className="field-error">{errors.password}</span>}
                  </div>
                  {apiError && (
                    <div className="chip chip-warn" role="alert" style={{ justifyContent: 'center', whiteSpace: 'normal', textAlign: 'center' }}>
                      {apiError}
                    </div>
                  )}
                  <Button type="submit" variant="ember" size="lg" loading={busy} block>
                    {mode === 'login' ? 'Sign in' : 'Create account'}
                  </Button>

                  <div className="row gap-10" style={{ alignItems: 'center', margin: '2px 0' }}>
                    <div className="divider" style={{ flex: 1, margin: 0 }} />
                    <span className="tiny muted" style={{ fontWeight: 600 }}>OR</span>
                    <div className="divider" style={{ flex: 1, margin: 0 }} />
                  </div>

                  <GoogleSignIn
                    text={mode === 'login' ? 'Continue with Google' : 'Sign up with Google'}
                    disabled={busy}
                    onError={(err) => setApiError(err.message)}
                  />

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={demoLogin}
                    disabled={busy}
                    loading={busy}
                    block
                    aria-label="Demo account"
                  >
                    Explore demo workspace
                  </Button>
                </form>
              </Card>
            </Reveal>
          </div>
        </section>
      </main>

      {/* Minimal Footer */}
      <footer className="site-footer">
        <div className="wrap row-between" style={{ flexWrap: 'wrap', gap: 16 }}>
          <div className="row gap-10">
            <span className="brand-mark brand-logo"><img src="/logo-mark.png" alt="FitForge" width="26" height="26" /></span>
            <div className="stack gap-2">
              <span className="strong small">FitForge</span>
              <span className="tiny muted">© {new Date().getFullYear()} FitForge</span>
            </div>
          </div>

          <div className="row gap-16" style={{ flexWrap: 'wrap' }}>
            <button type="button" className="footer-link" onClick={() => scrollTo('features')}>Features</button>
            <button type="button" className="footer-link" onClick={() => scrollTo('calculator')}>Calculator</button>
            <button type="button" className="footer-link" onClick={() => { setMode('login'); scrollTo('access'); }}>Sign in</button>
          </div>
        </div>
      </footer>
    </div>
  );
}
