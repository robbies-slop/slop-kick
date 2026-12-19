import React, { useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';

/* ───────── constants ───────── */
const W = 960, H = 540;
const G = { x: 270, y: 150, w: 420, h: 180 }; // goal mouth on the canvas
const CW = G.w / 3, CH = G.h / 2;
const SPOT = { x: 480, y: 472 };
const RUN = 350; // ms of run-up before the ball moves (flight time comes from the server)
const MIN_REACT = 150, DIVE_SPEED = 0.75, REACH = 60; // keeper: reaction delay (ms), hand speed (px/ms), save-ring radius (px); mirrors server.js
const REST = { x: 480, y: 275 };
const freshKeeper = () => ({ x: REST.x, y: REST.y, tx: REST.x, ty: REST.y, last: 0 });
const BANNER = { goal: 'GOAL!', save: 'SAVED!', post: 'OFF THE POST!', wide: 'WIDE!' };
const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const display = { fontFamily: "'Barlow Condensed', sans-serif" };

/* ───────── Web Audio: every sound is synthesized ───────── */
function createAudio() {
  let ctx, master, noise, muted = false;
  const init = () => {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : 0.8;
      master.connect(ctx.destination);
      noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  };
  const env = (g, t, a, pk, dur) => {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(pk, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + dur);
  };
  const osc = (type, f0, f1, t, dur, pk, a = 0.01) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    env(g, t, a, pk, dur);
    o.connect(g).connect(master);
    o.start(t);
    o.stop(t + dur + a + 0.05);
  };
  const hiss = (f0, f1, q, t, a, dur, pk) => {
    const n = ctx.createBufferSource(), b = ctx.createBiquadFilter(), g = ctx.createGain();
    n.buffer = noise; n.loop = true;
    b.type = 'bandpass'; b.Q.value = q;
    b.frequency.setValueAtTime(f0, t);
    b.frequency.linearRampToValueAtTime(f1, t + a + dur);
    env(g, t, a, pk, dur);
    n.connect(b).connect(g).connect(master);
    n.start(t);
    n.stop(t + a + dur + 0.05);
  };
  const blast = (t, d) => {
    const o = ctx.createOscillator(), l = ctx.createOscillator(), lg = ctx.createGain(), g = ctx.createGain();
    o.frequency.value = 2900; l.frequency.value = 32; lg.gain.value = 70; // vibrato = the pea rattling
    l.connect(lg).connect(o.frequency);
    env(g, t, 0.02, 0.3, d);
    o.connect(g).connect(master);
    o.start(t); l.start(t); o.stop(t + d + 0.1); l.stop(t + d + 0.1);
    hiss(3200, 3200, 2, t, 0.02, d, 0.1);
  };
  const T = () => ctx.currentTime;
  return {
    unlock: init,
    whistle(n = 2) { if (!init()) return; blast(T(), 0.18); if (n > 1) blast(T() + 0.24, 0.5); },
    kick() { if (!init()) return; osc('sine', 170, 45, T(), 0.15, 0.9); hiss(900, 900, 0.5, T(), 0.005, 0.06, 0.4); },
    cheer() { if (!init()) return; hiss(800, 1600, 0.6, T(), 0.3, 1.8, 0.5); hiss(2200, 2600, 1, T(), 0.2, 1.2, 0.12); },
    groan() { if (!init()) return; osc('sawtooth', 230, 130, T(), 1.1, 0.1, 0.15); hiss(500, 300, 0.8, T(), 0.2, 1.1, 0.25); },
    post() { if (!init()) return; osc('triangle', 1250, 1240, T(), 0.5, 0.3); osc('sine', 2480, 2470, T(), 0.4, 0.15); },
    tick(hi) { if (!init()) return; const f = hi ? 1320 : 880; osc('sine', f, f, T(), 0.08, 0.15); },
    click() { if (!init()) return; osc('triangle', 660, 520, T(), 0.06, 0.2); },
    setMuted(m) { muted = m; if (master) master.gain.value = m ? 0 : 0.8; },
  };
}

/* ───────── scene geometry ───────── */
const zc = (z) => ({ x: G.x + ((z % 3) + 0.5) * CW, y: G.y + (Math.floor(z / 3) + 0.5) * CH });
function divePose(T) { // keeper pose that reaches hand point T (canvas px)
  const dx = T.x - 480, dy = T.y - 275;
  const th = clamp(Math.atan2(dx, -dy), -1.4, 1.4);
  const crouch = Math.abs(dx) < 35 && T.y > 262;
  return { x: T.x - 70 * Math.sin(th), y: Math.min(305, T.y + 70 * Math.cos(th)), rot: crouch ? 0 : th, arm: crouch ? 80 : 170, sq: crouch ? 1 : 0 };
}
function ballAt(t, sc, K) { // t = ms since the ball was struck (negative during the run-up)
  const T = { x: G.x + sc.u * G.w, y: G.y + sc.v * G.h }, o = sc.outcome || sc.kind;
  const p = clamp(t / sc.flight), pe = 1 - Math.pow(1 - p, 1.6);
  let x = lerp(SPOT.x, T.x, pe), y = lerp(SPOT.y, T.y, pe) - Math.sin(Math.PI * pe) * 45, r = 17 - 8 * pe, al = 1;
  if (t > sc.flight) {
    const k = (t - sc.flight) / 1000;
    if (o === 'goal') {
      x = T.x + (T.x - 480) * 0.1 * (1 - Math.exp(-5 * k));
      y = Math.min(G.y + G.h - 8, T.y + 300 * k * k); r = 8;
    } else if (o === 'wide') {
      const q = 1 + k * 0.6;
      x = lerp(SPOT.x, T.x, q); y = lerp(SPOT.y, T.y, q); r = 9 - 3 * k; al = 1 - clamp((k - 0.3) / 0.4);
    } else if (o === 'save' || o === 'post') { // ball comes back toward the camera
      const dir = o === 'post' || !K ? (T.x < 480 ? -1 : 1) : T.x >= K.x ? 1 : -1;
      x = T.x + dir * 190 * k;
      y = Math.min(345 + 60 * clamp(k / 0.8), T.y - 130 * k + 520 * k * k);
      r = 9 + 9 * clamp(k / 0.7);
    } else { x = T.x; y = T.y; r = 9; } // result not in yet: hold at the target
  }
  return { x, y, r, al, spin: t / 60 };
}

/* ───────── canvas drawing ───────── */
const rr = (c, x, y, w, h, r) => { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); };
const CROWD = (() => {
  let s = 7; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const pal = ['#c9d6df', '#f2b134', '#e4572e', '#7fb7be', '#f5f1e3', '#6c8ead', '#b8c4a0'];
  const d = [];
  for (let r = 0; r < 7; r++) for (let i = 0; i < 68; i++)
    d.push({ x: i * 14.4 + (r % 2) * 7 + rnd() * 4, y: 22 + r * 14 + rnd() * 3, c: pal[Math.floor(rnd() * pal.length)], p: rnd() * 6.28 });
  return d;
})();

function drawKeeper(c, x, y, rot, arm, sq) {
  c.fillStyle = 'rgba(0,0,0,.28)';
  c.beginPath(); c.ellipse(x, 333, 30, 6, 0, 0, 7); c.fill();
  c.save(); c.translate(x, y); c.rotate(rot); c.lineCap = 'round';
  c.strokeStyle = '#17222e'; c.lineWidth = 9;
  for (const s of [-1, 1]) { c.beginPath(); c.moveTo(s * 7, 8); c.lineTo(s * (7 + sq * 12), 52 - sq * 18); c.stroke(); }
  c.fillStyle = '#d7ff3f'; rr(c, -17, -40, 34, 50, 8); c.fill();
  c.fillStyle = '#e8b894'; c.beginPath(); c.arc(0, -52, 11, 0, 7); c.fill();
  const a = (arm * Math.PI) / 180;
  for (const s of [-1, 1]) {
    const ex = s * 17 + s * Math.sin(a) * 38, ey = -34 + Math.cos(a) * 38;
    c.strokeStyle = '#d7ff3f'; c.lineWidth = 8; c.beginPath(); c.moveTo(s * 17, -34); c.lineTo(ex, ey); c.stroke();
    c.fillStyle = '#fff'; c.beginPath(); c.arc(ex, ey, 6, 0, 7); c.fill();
  }
  c.restore();
}

function drawNet(c, alpha) {
  c.strokeStyle = `rgba(255,255,255,${alpha})`; c.lineWidth = 1; c.beginPath();
  for (let x = 0; x <= G.w; x += 14) { c.moveTo(G.x + x, G.y); c.lineTo(G.x + x, G.y + G.h); }
  for (let y = 0; y <= G.h; y += 14) { c.moveTo(G.x, G.y + y); c.lineTo(G.x + G.w, G.y + y); }
  c.stroke();
}

function drawBall(c, b) {
  c.save(); c.globalAlpha = b.al; c.translate(b.x, b.y);
  c.fillStyle = '#f7f7f2'; c.strokeStyle = '#1a1a1a'; c.lineWidth = Math.max(1, b.r / 9);
  c.beginPath(); c.arc(0, 0, b.r, 0, 7); c.fill(); c.stroke();
  c.rotate(b.spin); c.fillStyle = '#1a1a1a';
  for (let i = 0; i < 5; i++) { c.beginPath(); c.arc(Math.cos(i * 1.2566) * b.r * 0.62, Math.sin(i * 1.2566) * b.r * 0.62, b.r * 0.2, 0, 7); c.fill(); }
  c.beginPath(); c.arc(0, 0, b.r * 0.28, 0, 7); c.fill();
  c.restore();
}

function render(c, now, sc, mood, reduced, K, ring) {
  // stands + crowd
  let g = c.createLinearGradient(0, 0, 0, 140); g.addColorStop(0, '#0a131b'); g.addColorStop(1, '#1a2b3a');
  c.fillStyle = g; c.fillRect(0, 0, W, 140);
  for (const d of CROWD) {
    const bob = reduced ? 0 : mood.excite * Math.abs(Math.sin(now / 160 + d.p)) * 9 - mood.groan * 3;
    c.fillStyle = d.c; c.fillRect(d.x, d.y - bob, 8, 7);
    c.fillStyle = '#e8b894'; c.beginPath(); c.arc(d.x + 4, d.y - bob - 3, 3.5, 0, 7); c.fill();
  }
  for (const fx of [80, 880]) { // floodlight glow
    g = c.createRadialGradient(fx, 0, 10, fx, 0, 340); g.addColorStop(0, 'rgba(255,243,196,.45)'); g.addColorStop(1, 'rgba(255,243,196,0)');
    c.fillStyle = g; c.fillRect(0, 0, W, 300);
  }
  const ads = ['SPOT KICK', 'PENALTY LEAGUE', 'SUDDEN DEATH', 'SPOT KICK', 'TOP CORNER'];
  ads.forEach((t, i) => {
    c.fillStyle = i % 2 ? '#14343f' : '#3a2a12'; c.fillRect(i * 192, 118, 192, 22);
    c.fillStyle = '#efede4'; c.font = "700 15px 'Barlow Condensed', sans-serif"; c.textAlign = 'center'; c.fillText(t, i * 192 + 96, 134);
  });
  // pitch with mowing stripes
  c.fillStyle = '#1b5a37'; c.fillRect(0, 140, W, H - 140);
  for (let i = 0; i < 14; i += 2) {
    const y0 = 140 + 400 * Math.pow(i / 14, 1.6), y1 = 140 + 400 * Math.pow((i + 1) / 14, 1.6);
    c.fillStyle = 'rgba(255,255,255,.05)'; c.fillRect(0, y0, W, y1 - y0);
  }
  c.strokeStyle = 'rgba(239,237,228,.8)'; c.lineWidth = 3; c.beginPath();
  c.moveTo(40, 330); c.lineTo(920, 330);
  c.moveTo(232, 330); c.lineTo(190, 392); c.lineTo(770, 392); c.lineTo(728, 330);
  c.moveTo(120, 330); c.lineTo(20, 540); c.moveTo(840, 330); c.lineTo(940, 540); c.stroke();
  c.fillStyle = '#efede4'; c.beginPath(); c.ellipse(SPOT.x, SPOT.y + 12, 7, 3.5, 0, 0, 7); c.fill();
  // goal
  c.fillStyle = 'rgba(0,0,0,.35)'; c.fillRect(G.x, G.y, G.w, G.h);
  drawNet(c, 0.3);
  const t = sc ? now - sc.launch : 0;
  const ball = sc ? ballAt(t, sc, K) : { x: SPOT.x, y: SPOT.y, r: 17, al: 1, spin: 0 };
  const scored = sc && sc.outcome === 'goal' && t > sc.flight;
  if (scored) drawBall(c, ball);
  // keeper
  if (sc) {
    let P = { x: REST.x, y: REST.y, rot: 0, arm: 30, sq: 0 };
    if (K) { // the keeper's hand chases the cursor at a limited speed (same rule as the server)
      const t0 = sc.launch + MIN_REACT;
      if (now > t0 && now < sc.launch + sc.flight + 160) {
        const dt = Math.min(50, now - Math.max(K.last, t0)), dx = K.tx - K.x, dy = K.ty - K.y, d = Math.hypot(dx, dy), st = Math.min(d, dt * DIVE_SPEED);
        if (d > 0) { K.x += (dx / d) * st; K.y += (dy / d) * st; }
      }
      K.last = now;
      const F = divePose({ x: K.x, y: K.y }), s = clamp(Math.hypot(K.x - REST.x, K.y - REST.y) / 90);
      P = { x: lerp(REST.x, F.x, s), y: lerp(REST.y, F.y, s), rot: F.rot * s, arm: lerp(30, F.arm, s), sq: F.sq * s };
    }
    drawKeeper(c, P.x, P.y, P.rot, P.arm, P.sq);
  } else drawKeeper(c, 480 + Math.sin(now / 700) * 10, 275, 0, 30, 0);
  if (scored) drawNet(c, 0.14);
  c.strokeStyle = '#f4f2ea'; c.lineWidth = 7; c.lineCap = 'round'; c.beginPath();
  c.moveTo(G.x, G.y + G.h); c.lineTo(G.x, G.y); c.lineTo(G.x + G.w, G.y); c.lineTo(G.x + G.w, G.y + G.h); c.stroke();
  if (!scored) drawBall(c, ball);
  if (ring && K && sc && !sc.outcome) { // the keeper's big save ring (where the hand is) + a dot where the mouse is
    c.strokeStyle = 'rgba(255,184,0,.55)'; c.lineWidth = 2; c.beginPath(); c.moveTo(K.x, K.y); c.lineTo(K.tx, K.ty); c.stroke();
    c.fillStyle = 'rgba(255,184,0,.16)'; c.strokeStyle = '#FFB800'; c.lineWidth = 4;
    c.beginPath(); c.arc(K.x, K.y, REACH, 0, 7); c.fill(); c.stroke();
    c.fillStyle = '#FFB800'; c.beginPath(); c.arc(K.tx, K.ty, 5, 0, 7); c.fill();
  }
  // vignette
  g = c.createRadialGradient(W / 2, H / 2, 260, W / 2, H / 2, 620); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.5)');
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  // crowd mood: react once at the moment of contact
  if (sc && sc.outcome && t > sc.flight && !sc.reacted) { sc.reacted = true; if (sc.outcome === 'goal') mood.excite = 1; else mood.groan = 1; }
  mood.excite *= 0.992; mood.groan *= 0.99;
}

function Pitch({ scene, ks, ring, className = '' }) {
  const ref = useRef(null), sceneRef = useRef(scene), ksRef = useRef(ks), ringRef = useRef(ring), mood = useRef({ excite: 0.12, groan: 0 });
  sceneRef.current = scene; ksRef.current = ks; ringRef.current = ring;
  useEffect(() => {
    const cv = ref.current, dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = W * dpr; cv.height = H * dpr;
    const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf;
    const loop = (now) => { render(c, now, sceneRef.current, mood.current, reduced, ksRef.current?.current, ringRef.current); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <canvas ref={ref} className={className} style={{ aspectRatio: `${W}/${H}` }} />;
}

/* ───────── UI pieces ───────── */
const Btn = ({ tone = 'main', className = '', ...p }) => (
  <button
    {...p}
    className={`rounded-md px-5 py-3 text-lg font-bold transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#FFB800] disabled:cursor-not-allowed disabled:opacity-40 ${
      tone === 'main' ? 'bg-[#FFB800] text-[#0B1F17] hover:bg-[#ffc933]' : 'bg-white/10 text-[#EFEDE4] hover:bg-white/20'
    } ${className}`}
    style={display}
  />
);

function Dots({ hist, n, active }) {
  return (
    <div className="flex gap-1.5">
      {Array.from({ length: n }, (_, j) => {
        const h = hist[j];
        const cls = h === 'goal' ? 'bg-[#3CE08B] border-[#3CE08B] text-[#0B1F17]' : h ? 'bg-[#FF5A5A] border-[#FF5A5A] text-[#0B1F17]' : 'border-white/30 text-transparent';
        return (
          <span key={j} aria-label={h || 'to come'} className={`grid h-6 w-6 place-items-center rounded-full border-2 text-xs font-bold ${cls} ${active && j === hist.length ? 'animate-pulse border-[#FFB800]' : ''}`}>
            {h === 'goal' ? '✓' : h ? '✕' : '·'}
          </span>
        );
      })}
    </div>
  );
}

function Lobby({ g, name, setName, code, setCode, err, conn, queued, onCreate, onJoin, onQuick, onLeave }) {
  const [demo, setDemo] = useState(null);
  const demoKs = useRef(freshKeeper());
  const [copied, setCopied] = useState('');
  useEffect(() => { // live demo kick behind the menu
    const go = () => {
      const u = 0.12 + 0.76 * Math.random(), v = 0.15 + 0.7 * Math.random(), save = Math.random() < 0.4, t = performance.now();
      const x = G.x + u * G.w, y = G.y + v * G.h;
      demoKs.current = { ...freshKeeper(), tx: save ? x : G.x + (1 - u) * G.w, ty: save ? y : G.y + (1 - v) * G.h };
      setDemo({ launch: t + RUN, flight: 650, u, v, kind: 'on', outcome: save ? 'save' : 'goal', kick: 0 });
    };
    go();
    const i = setInterval(go, 4500);
    return () => clearInterval(i);
  }, []);
  const sc = demo;
  const link = g ? `${location.origin}/?room=${g.code}` : '';
  const copy = (v, k) => { navigator.clipboard?.writeText(v); setCopied(k); setTimeout(() => setCopied(''), 1500); };
  return (
    <div className="relative min-h-screen overflow-hidden text-[#EFEDE4]" style={{ fontFamily: 'Barlow, sans-serif' }}>
      <Pitch scene={sc} ks={demoKs} className="absolute inset-0 h-full w-full object-cover" />
      <div className="absolute inset-0 bg-gradient-to-r from-[#0B1F17] via-[#0B1F17]/85 to-transparent" />
      <main className="relative mx-auto flex min-h-screen max-w-5xl flex-col justify-center gap-6 px-6 py-10">
        <h1 className="text-7xl font-extrabold leading-none tracking-tight sm:text-8xl" style={display}>Spot Kick</h1>
        <p className="max-w-sm text-lg text-[#EFEDE4]/80">Five kicks each, then sudden death. Pick your corner before the clock runs out.</p>
        {!g && queued ? (
          <div className="flex max-w-sm flex-col gap-4">
            <p className="flex items-center gap-2 text-xl text-white/90"><span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#FFB800]" />Looking for an opponent…</p>
            <Btn tone="alt" onClick={onLeave}>Cancel</Btn>
          </div>
        ) : !g ? (
          <div className="flex max-w-sm flex-col gap-4">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={14} placeholder="Your name" aria-label="Your name"
              className="rounded-md border border-white/20 bg-black/40 px-4 py-3 text-lg placeholder:text-white/40 focus:border-[#FFB800] focus:outline-none" />
            <Btn onClick={onQuick} disabled={!conn}>Quick match</Btn>
            <Btn tone="alt" onClick={onCreate} disabled={!conn}>Create private room</Btn>
            <div className="flex gap-2">
              <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase().slice(0, 4))} placeholder="Code" aria-label="Room code"
                className="w-28 rounded-md border border-white/20 bg-black/40 px-4 py-3 text-center text-2xl font-bold tracking-[.3em] placeholder:text-base placeholder:tracking-normal placeholder:text-white/40 focus:border-[#FFB800] focus:outline-none" style={display} />
              <Btn tone="alt" onClick={onJoin} disabled={!conn || code.length < 4} className="flex-1">Join room</Btn>
            </div>
            {err && <p role="alert" className="text-[#FF8a8a]">{err}</p>}
            {!conn && <p className="text-sm text-white/60">Connecting to the server…</p>}
          </div>
        ) : (
          <div className="flex max-w-sm flex-col gap-4">
            <div>
              <p className="text-sm text-white/70">Room code</p>
              <p className="text-7xl font-extrabold tracking-[.18em] text-[#FFB800]" style={display}>{g.code}</p>
            </div>
            <div className="flex gap-2">
              <Btn tone="alt" onClick={() => copy(g.code, 'c')} className="flex-1">{copied === 'c' ? 'Copied' : 'Copy code'}</Btn>
              <Btn tone="alt" onClick={() => copy(link, 'l')} className="flex-1">{copied === 'l' ? 'Copied' : 'Copy link'}</Btn>
            </div>
            <p className="flex items-center gap-2 text-white/80"><span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#FFB800]" />Waiting for your opponent to join…</p>
            <Btn tone="alt" onClick={onLeave}>Cancel</Btn>
          </div>
        )}
      </main>
    </div>
  );
}

/* ───────── app ───────── */
export default function App() {
  const [conn, setConn] = useState(false);
  const [name, setName] = useState('');
  const [code, setCode] = useState(() => (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 4));
  const [err, setErr] = useState('');
  const [g, setG] = useState(null); // public game state from the server
  const [board, setBoard] = useState(null); // scoreboard, updated when the result lands
  const [scene, setScene] = useState(null);
  const [banner, setBanner] = useState(null);
  const [queued, setQueued] = useState(false);
  const [gone, setGone] = useState(false); // opponent left / connection lost
  const [muted, setMuted] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [sent, setSent] = useState(false); // my swipe is in for this kick
  const [mark, setMark] = useState(null); // where the shooter swiped (canvas px)
  const [trail, setTrail] = useState(null); // live swipe
  const sock = useRef(null), off = useRef(0), tm = useRef([]), kickKey = useRef(''), me = useRef(0), drag = useRef(null), ks = useRef(freshKeeper()), lastSend = useRef(0);
  const audio = useMemo(createAudio, []);

  useEffect(() => {
    const s = io(import.meta.env.DEV ? 'http://localhost:3001' : undefined);
    sock.current = s;
    const clear = () => { tm.current.forEach(clearTimeout); tm.current = []; };
    s.on('connect', () => setConn(true));
    s.on('disconnect', () => { setConn(false); setGone(true); });
    s.on('room:error', (m) => { setErr(m); setQueued(false); });
    s.on('room:joined', () => { setErr(''); setGone(false); setQueued(false); });
    s.on('queue:waiting', () => setQueued(true));
    s.on('room:opponentLeft', () => { clear(); setGone(true); });
    s.on('state', (st) => {
      off.current = st.serverNow - Date.now();
      me.current = st.you;
      setG(st);
      setBoard({ scores: st.scores, history: st.history });
      const k = `${st.matchNo}-${st.kick}`;
      if (st.phase === 'aiming' && k !== kickKey.current) {
        kickKey.current = k; clear();
        setScene(null); setBanner(null); setSent(false); setMark(null); setTrail(null); ks.current = freshKeeper();
        audio.whistle();
      }
      if (st.phase === 'finished') audio.whistle(1);
    });
    s.on('shot:launch', (d) => { // ball is struck: keeper's reaction window opens
      const inMs = d.launchAt - d.serverNow;
      setScene({ launch: performance.now() + inMs, flight: d.flightMs, u: d.u, v: d.v, kind: d.kind, kick: d.kick, outcome: null, dive: null });
      tm.current.push(setTimeout(audio.kick, inMs));
    });
    s.on('keeper:move', (d) => { ks.current.tx = G.x + d.u * G.w; ks.current.ty = G.y + d.v * G.h; }); // shooter watches the keeper move
    s.on('kick:result', (r) => {
      setScene((sc) => sc && { ...sc, outcome: r.outcome });
      setBoard({ scores: r.scores, history: r.history });
      const shooter = r.shooterIdx === me.current;
      setBanner({ o: r.outcome, note: shooter && r.auto.shooter ? 'You ran out of time, so a random shot was taken.' : !shooter && r.auto.keeper ? 'You didn’t move the keeper in time.' : null });
      if (r.outcome === 'goal') audio.cheer();
      else { if (r.outcome === 'post') audio.post(); audio.groan(); }
    });
    return () => { clear(); s.disconnect(); };
  }, [audio]);

  const aiming = g?.phase === 'aiming', flight = g?.phase === 'flight';
  const shooting = g ? g.shooterIdx === g.you : false;
  const swipeOn = aiming && shooting && !sent; // shooter swipes
  const keepOn = flight && !shooting; // keeper just moves the mouse
  useEffect(() => {
    if (!aiming) return;
    const i = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(i);
  }, [aiming, g?.kick]);
  const secs = aiming ? Math.max(0, Math.ceil((g.endsAt - (now + off.current)) / 1000)) : 0;
  useEffect(() => { if (aiming && shooting && !sent && secs > 0 && secs <= 3) audio.tick(secs === 1); }, [secs]); // eslint-disable-line

  /* Shooter: swipe (aim + speed). Keeper: no clicking, the save ring follows the mouse. */
  const pt = (e) => { const b = e.currentTarget.getBoundingClientRect(); return { x: ((e.clientX - b.left) * W) / b.width, y: ((e.clientY - b.top) * H) / b.height, t: performance.now() }; };
  const speedOf = (a, b) => { const len = Math.hypot(b.x - a.x, b.y - a.y); return len < 20 ? 0.5 : len / Math.max(b.t - a.t, 30); }; // px per ms; a tap = gentle shot
  const down = (e) => {
    if (!swipeOn) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pt(e); drag.current = p; setTrail({ x0: p.x, y0: p.y, x: p.x, y: p.y, pw: 0 });
  };
  const move = (e) => {
    if (keepOn) {
      const p = pt(e), x = clamp(p.x, G.x - 0.1 * G.w, G.x + 1.1 * G.w), y = clamp(p.y, G.y, G.y + G.h);
      ks.current.tx = x; ks.current.ty = y;
      if (p.t - lastSend.current > 40) { lastSend.current = p.t; sock.current.emit('keeper:move', { u: (x - G.x) / G.w, v: (y - G.y) / G.h }); }
      return;
    }
    if (!drag.current) return;
    const p = pt(e); setTrail({ x0: drag.current.x, y0: drag.current.y, x: p.x, y: p.y, pw: clamp((speedOf(drag.current, p) - 0.5) / 1.7) });
  };
  const up = (e) => {
    const a = drag.current; drag.current = null;
    if (!a || !swipeOn) return setTrail(null);
    const p = pt(e);
    sock.current.emit('kick:swipe', { u: (p.x - G.x) / G.w, v: (p.y - G.y) / G.h, speed: speedOf(a, p) });
    audio.click(); setSent(true); setMark({ x: p.x, y: p.y }); setTrail(null);
  };

  const create = () => { audio.unlock(); setGone(false); sock.current.emit('room:create', { name }); };
  const quick = () => { audio.unlock(); setGone(false); setErr(''); sock.current.emit('queue:join', { name }); };
  const join = () => { audio.unlock(); setGone(false); sock.current.emit('room:join', { code, name }); };
  const toLobby = () => {
    sock.current.emit('room:leave');
    setQueued(false); setG(null); setScene(null); setBanner(null); setSent(false); setMark(null); setGone(false); setErr('');
    history.replaceState(null, '', location.pathname);
  };
  useEffect(() => {
    if (gone && g?.phase === 'waiting') { toLobby(); setErr('That room expired. Create a new one.'); }
  }); // eslint-disable-line
  const toggleMute = () => { audio.setMuted(!muted); setMuted(!muted); };

  if (!g || g.phase === 'waiting')
    return <Lobby {...{ g, name, setName, code, setCode, err, conn, queued }} onCreate={create} onJoin={join} onQuick={quick} onLeave={toLobby} />;

  /* game screen */
  const you = g.you, opp = 1 - you;
  const round = Math.floor(g.kick / 2) + 1, dots = Math.max(5, round);
  const hist = board?.history || [[], []], sc = board?.scores || [0, 0];
  const urgent = secs <= 3;
  const hint = g.phase === 'finished' ? 'Full time'
    : aiming ? (shooting ? 'You shoot. Swipe from the ball to where you want it to go.' : 'You keep goal. Wait for the shot.')
    : flight ? (shooting ? 'Shot taken…' : 'Cover the ball with your save ring!') : ' ';
  const sub = aiming && shooting ? 'A faster swipe is a harder shot but less accurate. Corners are risky.'
    : aiming ? 'When the ball is struck, move your mouse. No click needed.'
    : flight && !shooting ? 'Your keeper follows the mouse, but he can only move so fast. Anything inside the ring is saved.' : ' ';

  return (
    <div className="min-h-screen px-4 py-5 text-[#EFEDE4]" style={{ fontFamily: 'Barlow, sans-serif', background: 'radial-gradient(ellipse at top, #123826, #0B1F17 70%)' }}>
      <button onClick={toggleMute} aria-label={muted ? 'Unmute sound' : 'Mute sound'} className="fixed right-3 top-3 z-20 rounded-full bg-black/50 px-3 py-1.5 text-sm hover:bg-black/70">
        {muted ? 'Sound off' : 'Sound on'}
      </button>
      <div className="mx-auto max-w-5xl">
        <header className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 pb-3">
          {[you, null, opp].map((i, k) =>
            i === null ? (
              <div key="mid" className="text-center">
                <p className="text-5xl font-extrabold tabular-nums" style={display}>{sc[you]} – {sc[opp]}</p>
                <p className={`text-sm ${g.suddenDeath ? 'font-semibold text-[#FFB800]' : 'text-white/60'}`}>{g.suddenDeath ? 'Sudden death' : `Round ${round} of 5`}</p>
              </div>
            ) : (
              <div key={i} className={`flex flex-col gap-1.5 ${k ? 'items-end' : 'items-start'}`}>
                <p className="truncate text-2xl font-bold" style={display}>{g.players[i].name}{i === you && <span className="font-medium text-white/50"> (you)</span>}</p>
                <Dots hist={hist[i]} n={dots} active={(aiming || flight) && g.shooterIdx === i} />
              </div>
            )
          )}
        </header>

        <div className="relative overflow-hidden rounded-md ring-1 ring-white/10">
          <Pitch scene={scene} ks={ks} ring={!shooting} className="block w-full" />

          <div className={`absolute inset-0 ${swipeOn ? 'cursor-crosshair' : keepOn ? 'cursor-none' : ''}`} style={{ touchAction: swipeOn || keepOn ? 'none' : 'auto' }}
            onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; setTrail(null); }} />
          <svg viewBox={`0 0 ${W} ${H}`} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
            {trail && (
              <g stroke="#FFB800" fill="none">
                <line x1={trail.x0} y1={trail.y0} x2={trail.x} y2={trail.y} strokeWidth="5" strokeLinecap="round" strokeDasharray="2 10" />
                <circle cx={trail.x} cy={trail.y} r="14" strokeWidth="3" />
                {shooting && <text x={trail.x + 20} y={trail.y - 14} fill="#FFB800" stroke="none" fontSize="26" fontWeight="700" style={display}>{Math.round(trail.pw * 100)}%</text>}
              </g>
            )}
            {mark && !trail && <circle cx={mark.x} cy={mark.y} r="14" fill="rgba(255,184,0,.25)" stroke="#FFB800" strokeWidth="3" />}
          </svg>

          {banner && (
            <div className="pointer-events-none absolute inset-x-0 top-[48%] text-center">
              <p className={`text-6xl font-extrabold italic drop-shadow-lg sm:text-8xl ${banner.o === 'goal' ? 'text-[#3CE08B]' : 'text-[#FF5A5A]'}`} style={display}>{BANNER[banner.o]}</p>
              {banner.note && <p className="mt-1 text-sm text-white/80">{banner.note}</p>}
            </div>
          )}

          {gone && (
            <Overlay title={conn ? 'Your opponent left' : 'Connection lost'} sub={conn ? 'The match ended.' : 'Reconnect from the lobby to play again.'}>
              <Btn onClick={toLobby}>Return to lobby</Btn>
            </Overlay>
          )}
          {!gone && g.phase === 'finished' && (
            <Overlay title={g.winner === you ? 'You win' : `${g.players[g.winner].name} wins`} sub={`Final score ${sc[you]} – ${sc[opp]}${hist[0].length > 5 ? ' after sudden death' : ''}`}>
              <Btn onClick={() => sock.current.emit('match:rematch')} disabled={g.rematch[you]}>
                {g.rematch[you] ? 'Waiting for opponent…' : g.rematch[opp] ? 'Accept rematch' : 'Rematch'}
              </Btn>
              <Btn tone="alt" onClick={toLobby}>Return to lobby</Btn>
            </Overlay>
          )}
        </div>

        <footer className="mt-3 flex flex-wrap items-center gap-4">
          <div className="min-w-[200px] flex-1">
            <p className="text-xl font-semibold" style={display}>{hint}</p>
            <p className="text-sm text-white/60">{sub}</p>
          </div>
          {aiming && (
            <div className="w-40">
              <p className="text-xs text-white/60">{shooting ? 'Time to shoot' : 'Shooter has'}</p>
              <p className={`text-right text-5xl font-extrabold tabular-nums ${urgent ? 'text-[#FF5A5A]' : 'text-[#FFB800]'}`} style={display}>{secs}</p>
              <div className="h-1.5 rounded bg-white/15"><div className={`h-full rounded ${urgent ? 'bg-[#FF5A5A]' : 'bg-[#FFB800]'}`} style={{ width: `${clamp((g.endsAt - (now + off.current)) / 10000) * 100}%` }} /></div>
            </div>
          )}
        </footer>
      </div>
    </div>
  );
}

function Overlay({ title, sub, children }) {
  return (
    <div className="absolute inset-0 z-10 grid place-items-center bg-[#0B1F17]/85 p-4 text-center">
      <div className="flex flex-col items-center gap-3">
        <p className="text-6xl font-extrabold sm:text-7xl" style={display}>{title}</p>
        <p className="text-lg text-white/75">{sub}</p>
        <div className="mt-2 flex flex-wrap justify-center gap-3">{children}</div>
      </div>
    </div>
  );
}
