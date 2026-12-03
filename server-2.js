// server.js — accounts, saves and the shared city for DXB (Wanted for 7 stars).
// One process: serves the game page, a small JSON API for accounts, and a WebSocket for multiplayer.
//   PORT        listen port (default 8080)
//   DATA_DIR    where the SQLite file lives (default ./data) — mount a persistent disk here when deployed
//   AUTH_SECRET signs login tokens (default: generated once and kept in the database)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(here, 'data');
const PUBLIC = path.join(here, 'public');
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 24;
fs.mkdirSync(DATA_DIR, { recursive: true });

// ───────── database ─────────
const db = new Database(path.join(DATA_DIR, 'dxb.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, display TEXT, salt TEXT, hash TEXT, created INTEGER, kills INTEGER DEFAULT 0, deaths INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS saves(user_id INTEGER PRIMARY KEY, data TEXT, updated INTEGER);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS friends(a INTEGER, b INTEGER, status TEXT, PRIMARY KEY(a,b));`);
try { db.exec('ALTER TABLE users ADD COLUMN color TEXT'); } catch {} // older databases get the profile colour column
const meta = (k) => db.prepare('SELECT v FROM meta WHERE k=?').get(k)?.v;
let SECRET = process.env.AUTH_SECRET || meta('secret');
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); db.prepare('INSERT INTO meta VALUES(?,?)').run('secret', SECRET); }
const q = {
  byName: db.prepare('SELECT * FROM users WHERE name=?'),
  byId: db.prepare('SELECT * FROM users WHERE id=?'),
  add: db.prepare('INSERT INTO users(name,display,salt,hash,created) VALUES(?,?,?,?,?)'),
  save: db.prepare('INSERT INTO saves(user_id,data,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated=excluded.updated'),
  load: db.prepare('SELECT data FROM saves WHERE user_id=?'),
  kill: db.prepare('UPDATE users SET kills=kills+1 WHERE id=?'),
  death: db.prepare('UPDATE users SET deaths=deaths+1 WHERE id=?'),
  setColor: db.prepare('UPDATE users SET color=? WHERE id=?'),
  fget: db.prepare('SELECT status FROM friends WHERE a=? AND b=?'),
  fadd: db.prepare("INSERT OR IGNORE INTO friends(a,b,status) VALUES(?,?,'pending')"),
  faccept: db.prepare("UPDATE friends SET status='accepted' WHERE a=? AND b=?"),
  fdel: db.prepare('DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)'),
  friendsOf: db.prepare("SELECT u.id,u.display,u.color FROM friends f JOIN users u ON u.id=CASE WHEN f.a=? THEN f.b ELSE f.a END WHERE (f.a=? OR f.b=?) AND f.status='accepted' ORDER BY u.display"),
  incoming: db.prepare("SELECT u.id,u.display,u.color FROM friends f JOIN users u ON u.id=f.a WHERE f.b=? AND f.status='pending' ORDER BY u.display"),
  outgoing: db.prepare("SELECT u.display FROM friends f JOIN users u ON u.id=f.b WHERE f.a=? AND f.status='pending'"),
  find: db.prepare("SELECT id,display,color FROM users WHERE id<>? AND display LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 40"),
  top: db.prepare('SELECT display,kills,deaths FROM users ORDER BY kills DESC, deaths ASC LIMIT 10'),
};

// ───────── profiles ─────────
const COLORS = ['#d3182c', '#1fa64a', '#2e86de', '#f39c12', '#8e44ad', '#16a085', '#e84393', '#7f8c8d'];
const colorOf = (u) => (u && COLORS.includes(u.color) ? u.color : COLORS[(u?.id ?? 0) % COLORS.length]);
const relation = (me, other) => {
  const a = q.fget.get(me, other)?.status, b = q.fget.get(other, me)?.status;
  return a === 'accepted' || b === 'accepted' ? 'friend' : a === 'pending' ? 'sent' : b === 'pending' ? 'got' : '';
};

// ───────── accounts ─────────
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const makeToken = (id) => { const body = `${id}.${Date.now() + 30 * 864e5}`; return `${body}.${sign(body)}`; };
function readToken(t) {
  const [id, exp, sig] = String(t || '').split('.');
  if (!sig || !crypto.timingSafeEqual(Buffer.from(sign(`${id}.${exp}`)), Buffer.from(sig.padEnd(43, ' ').slice(0, 43))) || +exp < Date.now()) return null;
  return q.byId.get(+id) || null;
}
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const tries = new Map(); // ip → [count, resetAt]
function throttled(ip) {
  const now = Date.now(), t = tries.get(ip);
  if (!t || t[1] < now) { tries.set(ip, [1, now + 60000]); return false; }
  return ++t[0] > 12;
}
function account(kind, { name, password }, ip) {
  if (throttled(ip)) return [429, { error: 'Too many attempts, wait a minute.' }];
  if (typeof name !== 'string' || typeof password !== 'string') return [400, { error: 'Missing name or password.' }];
  if (!NAME_RE.test(name)) return [400, { error: 'Name: 3–16 letters, numbers or _.' }];
  if (password.length < 6 || password.length > 100) return [400, { error: 'Password must be 6–100 characters.' }];
  if (kind === 'register') {
    if (q.byName.get(name)) return [409, { error: 'That name is taken.' }];
    const salt = crypto.randomBytes(16).toString('hex');
    const id = q.add.run(name, name, salt, hashPw(password, salt), Date.now()).lastInsertRowid;
    return [200, { token: makeToken(id), name }];
  }
  const u = q.byName.get(name);
  const ok = u && crypto.timingSafeEqual(Buffer.from(hashPw(password, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
  return ok ? [200, { token: makeToken(u.id), name: u.display }] : [401, { error: 'Wrong name or password.' }];
}

// ───────── http ─────────
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const server = http.createServer((req, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const url = new URL(req.url, 'http://x');
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', ...cors }); res.end(JSON.stringify(body)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (url.pathname === '/health') return json(200, { ok: true, online: players.size });
  if (url.pathname === '/api/top') return json(200, q.top.all());
  if (req.method === 'POST' && (url.pathname === '/api/login' || url.pathname === '/api/register')) {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 2048) req.destroy(); });
    req.on('end', () => { let body = {}; try { body = JSON.parse(raw); } catch {} const [code, out] = account(url.pathname.slice(5), body, ip); json(code, out); });
    return;
  }
  const file = path.join(PUBLIC, url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

// ───────── the shared city ─────────
const players = new Map(); // id → { id, uid, name, ws, s, last, dmgBudget, ... }
let nextId = 1;
const world = { clock: null }; // { day, minutes, rate, at } — whoever came first sets the hour of the day
const WEAPON_DMG = [34 * 2.5, 19 * 2.5, 31 * 2.5, 260]; // per-hit ceilings by weapon index (headshots included)
const send = (p, m) => { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(m)); };
const all = (m, except) => { const s = JSON.stringify(m); for (const p of players.values()) if (p !== except && p.ws.readyState === 1) p.ws.send(s); };
const clean = (v, n = 8) => (Number.isFinite(+v) ? Math.round(+v * 100) / 100 : n);
const byUid = (uid) => { for (const o of players.values()) if (o.uid === uid) return o; return null; };
function sendProfile(p) {
  const u = q.byId.get(p.uid);
  send(p, { t: 'profile', name: u.display, color: colorOf(u), kills: u.kills, deaths: u.deaths,
    friends: q.friendsOf.all(p.uid, p.uid, p.uid).map((f) => ({ name: f.display, color: colorOf(f), online: !!byUid(f.id) })),
    requests: q.incoming.all(p.uid).map((f) => ({ name: f.display, color: colorOf(f) })),
    sent: q.outgoing.all(p.uid).map((f) => f.display) });
}
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8192 });

wss.on('connection', (ws, req) => {
  const user = readToken(new URL(req.url, 'http://x').searchParams.get('token'));
  if (!user) { ws.send(JSON.stringify({ t: 'err', msg: 'Please log in again.' })); return ws.close(); }
  if (players.size >= MAX_PLAYERS) { ws.send(JSON.stringify({ t: 'err', msg: 'The city is full.' })); return ws.close(); }
  for (const o of players.values()) if (o.uid === user.id) { send(o, { t: 'err', msg: 'Signed in somewhere else.' }); o.ws.close(); players.delete(o.id); all({ t: 'leave', id: o.id }); }
  const p = { id: nextId++, uid: user.id, name: user.display, color: colorOf(user), ws, s: null, last: 0, budget: 600, budgetAt: Date.now(), chatAt: 0, hitAt: new Map(), lastHurtBy: null };
  players.set(p.id, p);

  ws.on('message', (data) => {
    let m; try { m = JSON.parse(data); } catch { return; }
    const now = Date.now();
    switch (m.t) {
      case 'hello': { // the client has loaded; hand over the save, the roster and the time of day
        if (m.clock && !world.clock) world.clock = { day: m.clock.day | 0, minutes: +m.clock.minutes || 720, rate: +m.clock.rate || 0, at: now };
        const c = world.clock && { day: world.clock.day, rate: world.clock.rate, minutes: (world.clock.minutes + world.clock.rate * (now - world.clock.at) / 1000) % 1440 };
        const save = q.load.get(p.uid)?.data;
        send(p, { t: 'welcome', id: p.id, name: p.name, color: p.color, save: save ? JSON.parse(save) : null, clock: c, you: { kills: user.kills, deaths: user.deaths }, players: [...players.values()].filter((o) => o !== p).map((o) => ({ id: o.id, name: o.name, color: o.color, s: o.s })) });
        all({ t: 'join', id: p.id, name: p.name, color: p.color }, p);
        sendProfile(p);
        for (const f of q.friendsOf.all(p.uid, p.uid, p.uid)) { const o = byUid(f.id); if (o) { send(o, { t: 'note', text: `${p.name} is online` }); sendProfile(o); } }
        break;
      }
      case 's': { // position and pose, ~10 per second
        const s = m.s || {};
        p.s = { x: clean(s.x), y: clean(s.y), z: clean(s.z), yaw: clean(s.yaw), pit: clean(s.pit), sp: clean(s.sp), v: typeof s.v === 'string' ? s.v.slice(0, 16) : null, c: s.c | 0, w: s.w | 0, a: s.a ? 1 : 0, mv: clean(s.mv), hp: clean(s.hp), dead: s.dead ? 1 : 0, spc: s.spc | 0, st: s.st | 0 };
        p.last = now;
        break;
      }
      case 'fx': { // tracer for a shot
        if (now - (p.fxAt || 0) < 40) return; p.fxAt = now;
        all({ t: 'fx', id: p.id, a: m.a?.map(clean), b: m.b?.map(clean), w: m.w | 0 }, p);
        break;
      }
      case 'hit': { // the shooter says it hit someone; check it is plausible, then tell the victim
        const v = players.get(m.id | 0);
        if (!v || v === p || !p.s || !v.s || v.s.dead || p.s.dead) return;
        const dmg = Math.min(+m.dmg || 0, WEAPON_DMG[m.w | 0] ?? 100);
        if (dmg <= 0) return;
        if (now - p.budgetAt > 1000) { p.budget = 600; p.budgetAt = now; }
        if ((p.budget -= dmg) < 0) return;
        const far = Math.hypot(p.s.x - v.s.x, p.s.z - v.s.z);
        if (far > 330 || v.s.spc !== p.s.spc) return; // out of reach, or in a different interior
        v.lastHurtBy = { id: p.id, at: now };
        send(v, { t: 'hit', from: p.id, dmg, kind: m.k === 'vehicle' || m.k === 'explosion' ? m.k : 'bullet', x: p.s.x, z: p.s.z });
        break;
      }
      case 'profile': sendProfile(p); break;
      case 'setcolor': {
        if (!COLORS.includes(m.color)) return;
        q.setColor.run(m.color, p.uid); p.color = m.color;
        all({ t: 'color', id: p.id, color: p.color }); sendProfile(p); break;
      }
      case 'search': { // browse or find everyone who has an account
        const term = String(m.q || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
        const rows = q.find.all(p.uid, `%${term}%`).map((u) => ({ name: u.display, color: colorOf(u), online: !!byUid(u.id), rel: relation(p.uid, u.id) }));
        rows.sort((x, y) => y.online - x.online);
        send(p, { t: 'results', q: term, list: rows.slice(0, 20) }); break;
      }
      case 'freq': case 'fresp': case 'unfriend': {
        if (now - (p.frAt || 0) < 300) return; p.frAt = now;
        const o = q.byName.get(String(m.name || ''));
        if (!o || o.id === p.id) return;
        const rel = relation(p.uid, o.id), target = byUid(o.id);
        if (m.t === 'freq') {
          if (rel === 'got') { q.faccept.run(o.id, p.uid); send(p, { t: 'note', text: `You and ${o.display} are friends` }); if (target) send(target, { t: 'note', text: `${p.name} accepted your friend request` }); }
          else if (rel === '') {
            const sent = db.prepare("SELECT COUNT(*) n FROM friends WHERE a=? AND status='pending'").get(p.uid).n;
            if (sent >= 50) return send(p, { t: 'note', text: 'Too many pending requests' });
            q.fadd.run(p.uid, o.id); send(p, { t: 'note', text: `Friend request sent to ${o.display}` });
            if (target) send(target, { t: 'note', text: `${p.name} sent you a friend request (press O)` });
          }
        } else if (m.t === 'fresp') {
          if (rel === 'got') { if (m.accept) { q.faccept.run(o.id, p.uid); if (target) send(target, { t: 'note', text: `${p.name} accepted your friend request` }); } else q.fdel.run(o.id, p.uid, p.uid, o.id); }
        } else if (rel === 'friend' || rel === 'sent') q.fdel.run(p.uid, o.id, o.id, p.uid);
        sendProfile(p); if (target) sendProfile(target);
        break;
      }
      case 'died': { // a player reports their own death
        if (!p.s || now - (p.diedAt || 0) < 3000) return; p.diedAt = now;
        const k = p.lastHurtBy && now - p.lastHurtBy.at < 10000 ? players.get(p.lastHurtBy.id) : null;
        q.death.run(p.uid); if (k) q.kill.run(k.uid);
        all({ t: 'kill', killer: k?.id ?? 0, kname: k?.name ?? '', victim: p.id, vname: p.name });
        p.lastHurtBy = null;
        break;
      }
      case 'chat': {
        if (now - p.chatAt < 700) return; p.chatAt = now;
        const text = String(m.text || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120);
        if (text) all({ t: 'chat', id: p.id, name: p.name, text });
        break;
      }
      case 'save': {
        if (now - (p.saveAt || 0) < 4000) return; p.saveAt = now;
        const data = JSON.stringify(m.data ?? {});
        if (data.length < 4000) q.save.run(p.uid, data, now);
        break;
      }
    }
  });
  const leave = () => { if (players.get(p.id) === p) { players.delete(p.id); all({ t: 'leave', id: p.id }); for (const f of q.friendsOf.all(p.uid, p.uid, p.uid)) { const o = byUid(f.id); if (o) sendProfile(o); } if (!players.size) world.clock = null; } };
  ws.on('close', leave); ws.on('error', leave);
});

// batch everyone's pose to everyone else 10× a second
setInterval(() => {
  const now = Date.now(), list = [];
  for (const p of players.values()) if (p.s && now - p.last < 5000) list.push([p.id, p.s]);
  if (list.length < 2) return;
  for (const p of players.values()) send(p, { t: 'st', l: list.filter(([id]) => id !== p.id) });
}, 100);
// drop connections that went silent
setInterval(() => { const now = Date.now(); for (const p of players.values()) if (p.s && now - p.last > 20000) p.ws.close(); }, 5000);

server.listen(PORT, '0.0.0.0', () => console.log(`DXB server on :${PORT}  (data: ${DATA_DIR})`));
