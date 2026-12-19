// Authoritative game server: the shooter swipes first; the keeper only learns the shot once the ball is struck.
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;
const AIM_MS = Number(process.env.CHOICE_MS) || 10_000; // time for the shooter to swipe
const GRACE_MS = 700; // network slack before an auto-shot
const RESULT_MS = Number(process.env.RESULT_MS) || 3200; // hold after impact before the next kick
// Skill model (goal is 420 x 180 px on the client; distances below are in those px)
const GW = 420, GH = 180, REST_V = 0.69; // keeper stands at the middle of the goal, 69% of the way down
const RUN_MS = 350; // run-up before the ball moves
const MIN_REACT_MS = 150; // keeper can't start diving before this long after the ball leaves the foot
const DIVE_SPEED = 0.75; // max keeper hand speed while chasing the cursor, px per ms
const REACH_PX = 60; // radius of the keeper's save ring: a ball inside it when it arrives is saved
const BODY_PX = 38; // a keeper who doesn't dive still blocks shots right at his body
const ARRIVE_GRACE_MS = 120; // latency allowance: the keeper is judged this long after the ball arrives
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const REGULATION = 5; // kicks per player before sudden death
const POST_CHANCE = 0.05; // risk when aiming at a top corner

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: process.env.ORIGIN || true }, maxHttpBufferSize: 1e4 });
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 2000;
const WAITING_TTL_MS = 15 * 60_000; // abandoned lobbies are cleaned up
app.get('/healthz', (_req, res) => res.send('ok')); // for host health checks / uptime monitors

const dist = path.join(__dirname, 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.use((_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

const rooms = new Map(); // code -> room
const roomOf = new Map(); // socket id -> room
let queued = null; // socket waiting for a quick match

const makeCode = () => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do c = Array.from({ length: 4 }, () => A[randomInt(A.length)]).join('');
  while (rooms.has(c));
  return c;
};
const cleanName = (n, fallback) => String(n || '').trim().slice(0, 14) || fallback;
const shooterIdx = (r) => (r.starter + r.kick) % 2;

function resetMatch(r) {
  Object.assign(r, {
    kick: 0, taken: [0, 0], scores: [0, 0], history: [[], []],
    shown: { scores: [0, 0], history: [[], []] }, winner: null,
    rematch: new Set(), choices: { shooter: null, keeper: null },
  });
}

function view(r, id) {
  return {
    code: r.code, phase: r.phase, matchNo: r.matchNo, you: r.players.findIndex((p) => p.id === id),
    players: r.players.map((p) => ({ name: p.name })),
    scores: r.shown.scores, history: r.shown.history,
    kick: r.kick, suddenDeath: r.kick >= REGULATION * 2, shooterIdx: shooterIdx(r),
    endsAt: r.endsAt, serverNow: Date.now(), winner: r.winner,
    rematch: r.players.map((p) => r.rematch.has(p.id)),
  };
}
const emitState = (r) => r.players.forEach((p) => io.to(p.id).emit('state', view(r, p.id)));
const toBoth = (r, ev, data) => io.to(r.players[0].id).to(r.players[1].id).emit(ev, data);

// 1) The shooter lines up the shot. The keeper is told nothing until the ball is struck.
function startKick(r) {
  r.phase = 'aiming';
  r.shot = null;
  r.moves = []; // keeper cursor samples
  r.endsAt = Date.now() + AIM_MS;
  clearTimeout(r.timer);
  r.timer = setTimeout(() => shoot(r, { u: 0.12 + Math.random() * 0.76, v: 0.15 + Math.random() * 0.7 }, 0.4, true), AIM_MS + GRACE_MS);
  emitState(r);
}

// 2) The swipe becomes a shot. Faster swipe = faster ball but a wider error circle (risk/reward).
function shoot(r, aim, power, auto) {
  if (r.phase !== 'aiming') return;
  clearTimeout(r.timer);
  const rad = (8 + 40 * power) * Math.sqrt(Math.random()), ang = Math.random() * Math.PI * 2;
  let u = aim.u + (Math.cos(ang) * rad) / GW, v = Math.min(0.98, aim.v + (Math.sin(ang) * rad) / GH), kind = 'on';
  const corner = aim.u >= 0 && aim.u <= 1 && (aim.u < 0.12 || aim.u > 0.88) && aim.v < 0.3;
  if (u < 0 || u > 1 || v < 0) kind = 'wide';
  else if (corner && randomInt(10000) / 10000 < POST_CHANCE) { // aiming for the corner is risky
    kind = 'post'; u = aim.u < 0.5 ? 0 : 1; v = clamp(aim.v, 0.05, 0.4);
  }
  const now = Date.now(), flightMs = Math.round(900 - 450 * power);
  const launchAt = now + RUN_MS, impactAt = launchAt + flightMs;
  r.shot = { u, v, kind, auto, launchAt, impactAt };
  r.phase = 'flight';
  r.endsAt = impactAt;
  emitState(r);
  toBoth(r, 'shot:launch', { matchNo: r.matchNo, kick: r.kick, shooterIdx: shooterIdx(r), u, v, kind, flightMs, launchAt, serverNow: now });
  r.timer = setTimeout(() => resolve(r), impactAt - now + ARRIVE_GRACE_MS + 40);
}

// 3) While the ball is in the air the keeper just moves the mouse. No click: the keeper's hand chases the
//    cursor at a limited speed, and whatever the hand covers when the ball arrives is a save.
function keeperMove(r, id, u, v) {
  if (r.phase !== 'flight' || r.players[1 - shooterIdx(r)].id !== id) return;
  const t = Date.now(), last = r.moves[r.moves.length - 1];
  if (t > r.shot.impactAt + ARRIVE_GRACE_MS || r.moves.length > 400 || (last && t - last.t < 25)) return;
  u = clamp(u, -0.1, 1.1); v = clamp(v, 0, 1);
  r.moves.push({ t, x: u * GW, y: v * GH });
  io.to(r.players[shooterIdx(r)].id).emit('keeper:move', { u, v }); // so the shooter sees the keeper move
}

// Where is the keeper's hand at time tEnd? Starts at rest after the reaction delay, chases the latest cursor sample.
function keeperAt(r, tEnd) {
  const p = { x: 0.5 * GW, y: REST_V * GH };
  let t = r.shot.launchAt + MIN_REACT_MS, tgt = { x: p.x, y: p.y };
  for (const m of [...r.moves, { t: tEnd, end: true }]) {
    const to = Math.min(m.t, tEnd), dt = Math.max(0, to - t), d = Math.hypot(tgt.x - p.x, tgt.y - p.y), step = Math.min(d, dt * DIVE_SPEED);
    if (d > 0) { p.x += ((tgt.x - p.x) / d) * step; p.y += ((tgt.y - p.y) / d) * step; }
    t = Math.max(t, to);
    if (!m.end) tgt = { x: m.x, y: m.y };
  }
  return p;
}

function resolve(r) {
  if (r.phase !== 'flight') return;
  clearTimeout(r.timer);
  const s = r.shot, si = shooterIdx(r);
  let outcome = s.kind;
  if (s.kind === 'on') {
    const bx = s.u * GW, by = s.v * GH;
    const hand = keeperAt(r, s.impactAt + ARRIVE_GRACE_MS);
    const saved = Math.hypot(bx - hand.x, by - hand.y) <= (r.moves.length ? REACH_PX : BODY_PX);
    outcome = saved ? 'save' : 'goal';
  }
  r.taken[si]++;
  if (outcome === 'goal') r.scores[si]++;
  r.history[si].push(outcome);
  r.phase = 'resolving';
  toBoth(r, 'kick:result', {
    matchNo: r.matchNo, kick: r.kick, shooterIdx: si, outcome, auto: { shooter: s.auto, keeper: r.moves.length === 0 },
    scores: [...r.scores], history: r.history.map((h) => [...h]),
  });
  r.timer = setTimeout(() => advance(r), RESULT_MS);
}

function decide(r) {
  const [t0, t1] = r.taken, [s0, s1] = r.scores;
  if (Math.max(t0, t1) <= REGULATION) {
    if (s0 > s1 + (REGULATION - t1)) return 0; // 1 can't catch up
    if (s1 > s0 + (REGULATION - t0)) return 1;
    if (t0 === REGULATION && t1 === REGULATION && s0 !== s1) return s0 > s1 ? 0 : 1;
    return null;
  }
  return t0 === t1 && s0 !== s1 ? (s0 > s1 ? 0 : 1) : null; // sudden death: decide after each pair
}

function advance(r) {
  r.shown = { scores: [...r.scores], history: r.history.map((h) => [...h]) };
  const w = decide(r);
  if (w !== null) {
    r.phase = 'finished';
    r.winner = w;
    return emitState(r);
  }
  r.kick++;
  startKick(r);
}

function closeRoom(r, leaverId) {
  clearTimeout(r.timer);
  rooms.delete(r.code);
  for (const p of r.players) {
    roomOf.delete(p.id);
    if (p.id !== leaverId) io.to(p.id).emit('room:opponentLeft');
  }
}
const leave = (socket) => {
  if (queued === socket) queued = null;
  const r = roomOf.get(socket.id);
  if (r) closeRoom(r, socket.id);
};

function newRoom(socket, name) {
  const r = { code: makeCode(), players: [{ id: socket.id, name }], phase: 'waiting', matchNo: 1,
    starter: 0, endsAt: 0, timer: null, createdAt: Date.now() };
  resetMatch(r);
  rooms.set(r.code, r);
  roomOf.set(socket.id, r);
  socket.emit('room:joined', { code: r.code });
  return r;
}

// drop lobbies nobody joined
setInterval(() => {
  for (const r of rooms.values())
    if (r.phase === 'waiting' && Date.now() - r.createdAt > WAITING_TTL_MS) closeRoom(r, null);
}, 60_000).unref();

io.on('connection', (socket) => {
  // basic flood protection: max 80 events per second per socket (keeper cursor sends ~25/s)
  let n = 0;
  const reset = setInterval(() => (n = 0), 1000);
  socket.use((_ev, next) => (++n > 80 ? socket.disconnect(true) : next()));
  socket.on('disconnect', () => clearInterval(reset));

  socket.on('room:create', ({ name } = {}) => {
    leave(socket);
    if (rooms.size >= MAX_ROOMS) return socket.emit('room:error', 'The server is busy. Try again in a minute.');
    emitState(newRoom(socket, cleanName(name, 'Player 1')));
  });

  socket.on('queue:join', ({ name } = {}) => {
    leave(socket);
    const nm = cleanName(name, 'Player');
    socket.data.name = nm;
    if (queued && queued.connected && queued.id !== socket.id) {
      const first = queued; queued = null;
      if (rooms.size >= MAX_ROOMS) return socket.emit('room:error', 'The server is busy. Try again in a minute.');
      const r = newRoom(first, first.data.name || 'Player 1');
      r.players.push({ id: socket.id, name: nm });
      roomOf.set(socket.id, r);
      socket.emit('room:joined', { code: r.code });
      startKick(r);
    } else {
      queued = socket;
      socket.emit('queue:waiting');
    }
  });

  socket.on('room:join', ({ code, name } = {}) => {
    const r = rooms.get(String(code || '').toUpperCase().trim());
    if (!r) return socket.emit('room:error', 'Room not found. Check the code and try again.');
    if (r.players.length >= 2) return socket.emit('room:error', 'That room is already full.');
    leave(socket);
    r.players.push({ id: socket.id, name: cleanName(name, 'Player 2') });
    roomOf.set(socket.id, r);
    socket.emit('room:joined', { code: r.code });
    startKick(r);
  });

  socket.on('kick:swipe', ({ u, v, speed } = {}) => {
    const r = roomOf.get(socket.id);
    if (!r || r.phase !== 'aiming' || r.players[shooterIdx(r)].id !== socket.id) return;
    if (![u, v, speed].every(Number.isFinite)) return;
    shoot(r, { u: clamp(u, -0.3, 1.3), v: clamp(v, -0.3, 0.98) }, clamp((speed - 0.5) / 1.7, 0, 1), false);
  });

  socket.on('keeper:move', ({ u, v } = {}) => {
    const r = roomOf.get(socket.id);
    if (r && [u, v].every(Number.isFinite)) keeperMove(r, socket.id, u, v);
  });

  socket.on('match:rematch', () => {
    const r = roomOf.get(socket.id);
    if (!r || r.phase !== 'finished') return;
    r.rematch.add(socket.id);
    if (r.rematch.size < 2) return emitState(r);
    const next = { starter: 1 - r.starter, matchNo: r.matchNo + 1 };
    resetMatch(r);
    Object.assign(r, next);
    startKick(r);
  });

  socket.on('room:leave', () => leave(socket));
  socket.on('disconnect', () => leave(socket));
});

server.listen(PORT, () => console.log(`Spot Kick server on http://localhost:${PORT}`));
