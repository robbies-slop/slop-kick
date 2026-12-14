// Authoritative game server: choices stay on the server until both players lock in.
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;
const CHOICE_MS = 10_000; // time to lock in a choice
const GRACE_MS = 700; // network slack before auto-picking
const RESULT_MS = 4600; // animation + result hold time (client plays it in this window)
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
  const me = r.players.findIndex((p) => p.id === id);
  const s = shooterIdx(r);
  const myRole = me === s ? 'shooter' : 'keeper';
  const oppRole = myRole === 'shooter' ? 'keeper' : 'shooter';
  return {
    code: r.code, phase: r.phase, matchNo: r.matchNo, you: me,
    players: r.players.map((p) => ({ name: p.name })),
    scores: r.shown.scores, history: r.shown.history,
    kick: r.kick, suddenDeath: r.kick >= REGULATION * 2, shooterIdx: s,
    endsAt: r.endsAt, serverNow: Date.now(), winner: r.winner,
    locked: { you: r.choices[myRole] !== null, opponent: r.choices[oppRole] !== null },
    rematch: r.players.map((p) => r.rematch.has(p.id)),
  };
}
const emitState = (r) => r.players.forEach((p) => io.to(p.id).emit('state', view(r, p.id)));

function startKick(r) {
  r.phase = 'choosing';
  r.choices = { shooter: null, keeper: null };
  r.endsAt = Date.now() + CHOICE_MS;
  clearTimeout(r.timer);
  r.timer = setTimeout(() => resolve(r), CHOICE_MS + GRACE_MS);
  emitState(r);
}

function resolve(r) {
  if (r.phase !== 'choosing') return;
  clearTimeout(r.timer);
  const auto = { shooter: r.choices.shooter === null, keeper: r.choices.keeper === null };
  const sZone = r.choices.shooter ?? randomInt(6);
  const kZone = r.choices.keeper ?? randomInt(6);
  const s = shooterIdx(r);

  let outcome;
  if ((sZone === 0 || sZone === 2) && randomInt(10000) / 10000 < POST_CHANCE) {
    outcome = randomInt(2) ? 'post' : 'wide'; // aiming for the corner is risky
  } else outcome = sZone === kZone ? 'save' : 'goal';

  r.taken[s]++;
  if (outcome === 'goal') r.scores[s]++;
  r.history[s].push(outcome);
  r.phase = 'resolving';

  io.to(r.players[0].id).to(r.players[1].id).emit('kick:result', {
    matchNo: r.matchNo, kick: r.kick, shooterIdx: s, shooterZone: sZone, keeperZone: kZone,
    outcome, auto, scores: [...r.scores], history: r.history.map((h) => [...h]),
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
  // basic flood protection: max 30 events per second per socket
  let n = 0;
  const reset = setInterval(() => (n = 0), 1000);
  socket.use((_ev, next) => (++n > 30 ? socket.disconnect(true) : next()));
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

  socket.on('kick:choose', ({ zone } = {}) => {
    const r = roomOf.get(socket.id);
    if (!r || r.phase !== 'choosing' || !Number.isInteger(zone) || zone < 0 || zone > 5) return;
    const role = r.players.findIndex((p) => p.id === socket.id) === shooterIdx(r) ? 'shooter' : 'keeper';
    if (r.choices[role] !== null) return; // locked choices can't change
    r.choices[role] = zone;
    if (r.choices.shooter !== null && r.choices.keeper !== null) resolve(r);
    else emitState(r); // only lock flags go out, never the zones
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
