// MeetSlots: scheduled video meetings with per-slot links, auto-end and recording.
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const REC_DIR = path.join(DATA_DIR, 'recordings');
fs.mkdirSync(REC_DIR, { recursive: true });

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    start_at INTEGER NOT NULL,
    end_at INTEGER NOT NULL,
    ended_early_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slot_id INTEGER NOT NULL REFERENCES slots(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    size INTEGER NOT NULL DEFAULT 0
  );
`);

const q = {
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT id, name, email FROM users WHERE id = ?'),
  insertUser: db.prepare('INSERT INTO users (name, email, pass_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)'),
  insertSession: db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionByToken: db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  slotsByUser: db.prepare('SELECT * FROM slots WHERE user_id = ? ORDER BY start_at'),
  slotById: db.prepare('SELECT * FROM slots WHERE id = ?'),
  slotByCode: db.prepare('SELECT * FROM slots WHERE code = ?'),
  insertSlot: db.prepare('INSERT INTO slots (user_id, title, code, start_at, end_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  deleteSlot: db.prepare('DELETE FROM slots WHERE id = ? AND user_id = ?'),
  endSlotEarly: db.prepare('UPDATE slots SET ended_early_at = ? WHERE id = ?'),
  recsBySlot: db.prepare('SELECT * FROM recordings WHERE slot_id = ? ORDER BY started_at'),
  recsByUser: db.prepare('SELECT r.* FROM recordings r JOIN slots s ON s.id = r.slot_id WHERE s.user_id = ? ORDER BY r.started_at'),
  recById: db.prepare('SELECT r.*, s.user_id FROM recordings r JOIN slots s ON s.id = r.slot_id WHERE r.id = ?'),
  insertRec: db.prepare('INSERT INTO recordings (slot_id, filename, started_at) VALUES (?, ?, ?)'),
  addRecSize: db.prepare('UPDATE recordings SET size = size + ? WHERE id = ?'),
  finishRec: db.prepare('UPDATE recordings SET finished_at = ? WHERE id = ? AND finished_at IS NULL'),
  deleteRec: db.prepare('DELETE FROM recordings WHERE id = ?'),
};

// ---------- Helpers ----------
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64).toString('hex');
const randomCode = () => {
  // e.g. "kqz-mwtr-pfd": easy to read, ~57 bits of entropy
  const abc = 'abcdefghijkmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(12);
  const s = Array.from(bytes, (b) => abc[b % abc.length]).join('');
  return `${s.slice(0, 3)}-${s.slice(3, 7)}-${s.slice(7, 10)}${s.slice(10, 12)}`;
};
const parseCookies = (header = '') =>
  Object.fromEntries(
    header.split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])
  );
const userFromCookieHeader = (header) => {
  const token = parseCookies(header).sid;
  if (!token) return null;
  const s = q.sessionByToken.get(token, Date.now());
  return s ? q.userById.get(s.user_id) : null;
};
const effectiveEnd = (slot) => (slot.ended_early_at ? Math.min(slot.ended_early_at, slot.end_at) : slot.end_at);
const slotStatus = (slot, now = Date.now()) =>
  now < slot.start_at ? 'upcoming' : now < effectiveEnd(slot) ? 'live' : 'ended';
const publicSlot = (slot) => ({
  id: slot.id,
  title: slot.title,
  code: slot.code,
  start_at: slot.start_at,
  end_at: effectiveEnd(slot),
  status: slotStatus(slot),
});

// ---------- HTTP app ----------
const app = express();
app.set('trust proxy', 1); // behind the hosting platform's HTTPS proxy
app.use(express.json({ limit: '1mb' }));

// STUN/TURN servers for WebRTC. Set TURN_URLS (comma-separated), TURN_USERNAME and TURN_CREDENTIAL
// to add a TURN relay so people on strict networks can connect.
const ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
if (process.env.TURN_URLS) {
  ICE_SERVERS.push({
    urls: process.env.TURN_URLS.split(',').map((u) => u.trim()).filter(Boolean),
    username: process.env.TURN_USERNAME,
    credential: process.env.TURN_CREDENTIAL,
  });
}
app.get('/api/ice', (req, res) => res.json({ iceServers: ICE_SERVERS }));
app.get('/healthz', (req, res) => res.send('ok'));

function auth(req, res, next) {
  const user = userFromCookieHeader(req.headers.cookie);
  if (!user) return res.status(401).json({ error: 'Please log in.' });
  req.user = user;
  next();
}
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const ttl = 30 * 24 * 3600 * 1000;
  q.insertSession.run(token, userId, Date.now() + ttl);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${ttl / 1000}${res.req.secure ? '; Secure' : ''}`);
}

app.post('/api/signup', (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter your name and a valid email.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (q.userByEmail.get(email)) return res.status(409).json({ error: 'An account with this email already exists.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const r = q.insertUser.run(name, email, hashPassword(password, salt), salt, Date.now());
  startSession(res, Number(r.lastInsertRowid));
  res.json({ user: q.userById.get(r.lastInsertRowid) });
});

app.post('/api/login', (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = q.userByEmail.get(email);
  if (!u) return res.status(401).json({ error: 'Wrong email or password.' });
  const given = Buffer.from(hashPassword(String(req.body.password || ''), u.salt), 'hex');
  if (!crypto.timingSafeEqual(given, Buffer.from(u.pass_hash, 'hex'))) return res.status(401).json({ error: 'Wrong email or password.' });
  startSession(res, u.id);
  res.json({ user: q.userById.get(u.id) });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) q.deleteSession.run(token);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => res.json({ user: req.user }));

app.get('/api/slots', auth, (req, res) => {
  const recs = q.recsByUser.all(req.user.id);
  const slots = q.slotsByUser.all(req.user.id).map((s) => ({
    ...publicSlot(s),
    recordings: recs
      .filter((r) => r.slot_id === s.id && r.size > 0)
      .map((r) => ({ id: r.id, started_at: r.started_at, finished_at: r.finished_at, size: r.size })),
  }));
  res.json({ slots });
});

function validateSlot({ title, start_at, end_at }) {
  const start = Number(start_at), end = Number(end_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'Invalid start or end time.';
  if (end <= start) return 'End time must be after start time.';
  if (end - start > 12 * 3600 * 1000) return 'A meeting can be at most 12 hours long.';
  if (end <= Date.now()) return 'That time slot is already in the past.';
  if (String(title || '').length > 120) return 'Title is too long.';
  return null;
}

// Create one or many slots: body is {slots: [{title, start_at, end_at}, ...]}
app.post('/api/slots', auth, (req, res) => {
  const list = Array.isArray(req.body.slots) ? req.body.slots : [req.body];
  if (!list.length || list.length > 100) return res.status(400).json({ error: 'Send between 1 and 100 slots at a time.' });
  for (const s of list) {
    const err = validateSlot(s);
    if (err) return res.status(400).json({ error: err });
  }
  const created = [];
  db.exec('BEGIN');
  try {
    for (const s of list) {
      const r = q.insertSlot.run(req.user.id, String(s.title || 'Meeting').trim() || 'Meeting', randomCode(), Number(s.start_at), Number(s.end_at), Date.now());
      created.push(publicSlot(q.slotById.get(r.lastInsertRowid)));
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  res.json({ slots: created });
});

app.delete('/api/slots/:id', auth, (req, res) => {
  const slot = q.slotById.get(Number(req.params.id));
  if (!slot || slot.user_id !== req.user.id) return res.status(404).json({ error: 'Not found.' });
  for (const r of q.recsBySlot.all(slot.id)) fs.rmSync(path.join(REC_DIR, r.filename), { force: true });
  endRoom(slot.code, 'The host deleted this meeting.');
  q.deleteSlot.run(slot.id, req.user.id);
  res.json({ ok: true });
});

// Public room info (anyone with the link)
app.get('/api/room/:code', (req, res) => {
  const slot = q.slotByCode.get(req.params.code);
  if (!slot) return res.status(404).json({ error: 'This meeting link does not exist.' });
  const host = q.userById.get(slot.user_id);
  const me = userFromCookieHeader(req.headers.cookie);
  res.json({
    ...publicSlot(slot),
    host_name: host ? host.name : '',
    is_host: !!me && me.id === slot.user_id,
    my_name: me ? me.name : null,
    server_now: Date.now(),
  });
});

// Recordings: owner only. sendFile handles Range requests so videos can seek.
app.get('/api/recordings/:id', auth, (req, res) => {
  const rec = q.recById.get(Number(req.params.id));
  if (!rec || rec.user_id !== req.user.id) return res.status(404).json({ error: 'Not found.' });
  const slot = q.slotById.get(rec.slot_id);
  const safeTitle = slot.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'meeting';
  if (req.query.download) res.attachment(`${safeTitle}_${new Date(rec.started_at).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.webm`);
  res.type('video/webm');
  res.sendFile(path.join(REC_DIR, rec.filename));
});

app.delete('/api/recordings/:id', auth, (req, res) => {
  const rec = q.recById.get(Number(req.params.id));
  if (!rec || rec.user_id !== req.user.id) return res.status(404).json({ error: 'Not found.' });
  fs.rmSync(path.join(REC_DIR, rec.filename), { force: true });
  q.deleteRec.run(rec.id);
  res.json({ ok: true });
});

app.post('/api/slots/:id/end', auth, (req, res) => {
  const slot = q.slotById.get(Number(req.params.id));
  if (!slot || slot.user_id !== req.user.id) return res.status(404).json({ error: 'Not found.' });
  if (slotStatus(slot) === 'ended') return res.json({ ok: true });
  q.endSlotEarly.run(Date.now(), slot.id);
  endRoom(slot.code, 'The host ended the meeting.');
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/room/:code', (req, res) => res.sendFile(path.join(__dirname, 'public', 'room.html')));

// ---------- Realtime: signaling, auto-end, recording ----------
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 50 * 1024 * 1024 });

/** code -> { slot, participants: Map<socketId,{name,isHost,joinedAt}>, recorderId, recId, timer } */
const rooms = new Map();

function getRoom(slot) {
  let room = rooms.get(slot.code);
  if (!room) {
    room = { slot, participants: new Map(), recorderId: null, recId: null, timer: null };
    const ms = effectiveEnd(slot) - Date.now();
    room.timer = setTimeout(() => endRoom(slot.code, 'This meeting slot has ended.'), Math.max(0, ms));
    rooms.set(slot.code, room);
  }
  return room;
}

function finishRecording(room) {
  if (room.recId) q.finishRec.run(Date.now(), room.recId);
  room.recId = null;
  room.recorderId = null;
}

// Pick who records: the host if present, otherwise whoever has been in the room longest.
function electRecorder(room) {
  const list = [...room.participants.entries()];
  if (!list.length) return finishRecording(room);
  const best = (list.find(([, p]) => p.isHost) || list.sort((a, b) => a[1].joinedAt - b[1].joinedAt)[0])[0];
  if (best === room.recorderId) return;
  if (room.recorderId) io.to(room.recorderId).emit('recording:stop');
  finishRecording(room);
  const filename = `${room.slot.id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.webm`;
  fs.writeFileSync(path.join(REC_DIR, filename), Buffer.alloc(0));
  room.recId = Number(q.insertRec.run(room.slot.id, filename, Date.now()).lastInsertRowid);
  room.recorderId = best;
  io.to(best).emit('recording:start', { recId: room.recId });
  io.to(room.slot.code).emit('recording:status', { recording: true });
}

function endRoom(code, reason) {
  const room = rooms.get(code);
  if (!room) return;
  clearTimeout(room.timer);
  io.to(code).emit('meeting:ended', { reason });
  // Give the recorder a few seconds to upload its final chunk, then close everything.
  setTimeout(() => {
    finishRecording(room);
    io.in(code).disconnectSockets(true);
    rooms.delete(code);
  }, 6000);
}

io.on('connection', (socket) => {
  const user = userFromCookieHeader(socket.handshake.headers.cookie);
  let room = null;

  socket.on('join', ({ code, name }, ack) => {
    if (room) return ack?.({ error: 'Already joined.' });
    const slot = q.slotByCode.get(String(code));
    if (!slot) return ack?.({ error: 'This meeting link does not exist.' });
    const status = slotStatus(slot);
    if (status === 'upcoming') return ack?.({ error: 'not-started', start_at: slot.start_at });
    if (status === 'ended') return ack?.({ error: 'This meeting has already ended.' });
    if (rooms.get(slot.code)?.participants.size >= 12) return ack?.({ error: 'This meeting is full (12 people max).' });

    room = getRoom(slot);
    const isHost = !!user && user.id === slot.user_id;
    const displayName = String(name || user?.name || 'Guest').trim().slice(0, 40) || 'Guest';
    const peers = [...room.participants.entries()].map(([id, p]) => ({ id, name: p.name, isHost: p.isHost }));
    room.participants.set(socket.id, { name: displayName, isHost, joinedAt: Date.now() });
    socket.join(slot.code);
    socket.to(slot.code).emit('peer:joined', { id: socket.id, name: displayName, isHost });
    ack?.({ ok: true, selfId: socket.id, peers, end_at: effectiveEnd(slot), server_now: Date.now(), isHost, recording: !!room.recId });
    electRecorder(room);
  });

  socket.on('signal', ({ to, data }) => {
    if (room && room.participants.has(to)) io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('media:state', (state) => {
    if (room) socket.to(room.slot.code).emit('peer:media', { id: socket.id, ...state });
  });

  socket.on('chat', (text) => {
    if (!room) return;
    const p = room.participants.get(socket.id);
    io.to(room.slot.code).emit('chat', { from: p?.name || 'Guest', text: String(text).slice(0, 1000), at: Date.now() });
  });

  // Recording chunks from the elected recorder, appended to the file on disk.
  socket.on('recording:chunk', ({ recId, data }, ack) => {
    const rec = q.recById.get(Number(recId));
    if (!rec || !room || rec.slot_id !== room.slot.id || !Buffer.isBuffer(data)) return ack?.(false);
    // Accept the current recording, or a just-stopped one that is still flushing its last chunk.
    if (rec.id !== room.recId && rec.finished_at && Date.now() - rec.finished_at > 15000) return ack?.(false);
    fs.appendFileSync(path.join(REC_DIR, rec.filename), data);
    q.addRecSize.run(data.length, rec.id);
    ack?.(true);
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.participants.delete(socket.id);
    socket.to(room.slot.code).emit('peer:left', { id: socket.id });
    if (room.recorderId === socket.id) finishRecording(room);
    if (rooms.has(room.slot.code)) electRecorder(room);
    if (!room.participants.size) io.to(room.slot.code).emit('recording:status', { recording: false });
  });
});

// Finish any recordings left open by a crash or restart.
db.prepare('UPDATE recordings SET finished_at = ? WHERE finished_at IS NULL').run(Date.now());

server.listen(PORT, () => console.log(`MeetSlots running on http://localhost:${PORT}`));
