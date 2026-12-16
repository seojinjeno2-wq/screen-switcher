'use strict';
// 신호(시그널링) 서버. 영상은 서버를 거치지 않고 브라우저끼리 직접(WebRTC) 전달됩니다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC = path.join(__dirname, 'public');
const MAX_SLOTS = 24;
const LAYOUTS = ['full', 'pip', 'split', 'quad'];
const ASSET_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4', 'video/quicktime', 'video/x-msvideo', 'video/avi'];
const ASSET_MAX = 200e6, ROOM_MAX = 500e6, TOTAL_MAX = 1e9;
// 설정하면 이 비밀번호를 아는 앱만 스위처(방)를 만들 수 있습니다.
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const rooms = new Map();
const failures = new Map(); // IP별 잘못된 코드 입력 횟수

let publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '';

function iceServers() {
  const list = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    list.push({ urls: process.env.TURN_URL.split(','), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  }
  return list;
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const ROUTES = { '/': 'switcher.html', '/share': 'share.html', '/program': 'program.html' };

const assetBytes = (room) => [...room.assets.values()].reduce((n, a) => n + a.data.length, 0);

function asset(req, res, url) {
  const room = rooms.get(url.searchParams.get('code'));
  const id = url.pathname.slice('/asset/'.length);
  const done = (status) => { res.writeHead(status); res.end(); };
  if (!room || !/^[a-f0-9]{32}$/.test(id)) return done(404);
  if (req.method === 'GET' || req.method === 'HEAD') {
    const a = room.assets.get(id);
    if (!a) return done(404);
    res.writeHead(200, { 'content-type': a.type, 'content-length': a.data.length, 'x-content-type-options': 'nosniff' });
    return res.end(req.method === 'HEAD' ? undefined : a.data);
  }
  if (req.method !== 'PUT' || req.headers['x-host-key'] !== room.hostKey) return done(403);
  const type = req.headers['content-type'];
  const length = Number(req.headers['content-length']);
  const total = [...rooms.values()].reduce((n, r) => n + assetBytes(r), 0);
  if (!ASSET_TYPES.includes(type)) return done(415);
  if (!length || length > ASSET_MAX || assetBytes(room) + length > ROOM_MAX || total + length > TOTAL_MAX) return done(413);
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > ASSET_MAX) req.destroy(); else chunks.push(c); });
  req.on('end', () => { room.assets.set(id, { type, data: Buffer.concat(chunks) }); done(204); });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/asset/')) return asset(req, res, url);
  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (url.pathname === '/config') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ publicUrl, iceServers: iceServers() }));
  }
  const name = ROUTES[url.pathname] || url.pathname.slice(1);
  const file = path.join(PUBLIC, path.basename(name));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });
const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const token = () => crypto.randomBytes(12).toString('hex');

function newCode() {
  let code;
  do code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); while (rooms.has(code));
  return code;
}
const viewers = (room) => [room.host, ...room.outputs].filter(Boolean);
const sourceList = (room) => [...room.sources.values()].map((s) => ({ id: s.id, slot: s.slot, name: s.name, kind: s.kind, control: s.control }));
function broadcastSources(room) {
  const msg = { type: 'sources', sources: sourceList(room) };
  viewers(room).forEach((v) => send(v, msg));
}
function sendTally(room) {
  for (const s of room.sources.values()) {
    send(s.ws, { type: 'tally', pgm: !room.state.ftb && onScreen(room.state.pgm).includes(s.slot), pvw: onScreen(room.state.pvw).includes(s.slot) });
  }
}
function freeSlot(room, wanted) {
  const max = room.state.slots;
  const used = new Set([...room.sources.values()].map((s) => s.slot));
  if (wanted && wanted <= max && !used.has(wanted)) return wanted;
  const reserved = new Set(room.memory.values());
  for (let i = 1; i <= max; i++) if (!used.has(i) && !reserved.has(i)) return i;
  for (let i = 1; i <= max; i++) if (!used.has(i)) return i;
  return 0;
}

const TRANSITIONS = ['cut', 'fade', 'dip', 'flash', 'wipe', 'wipedown', 'slide', 'zoom', 'blur', 'circle', 'stinger'];
const slotOrNull = (n) => (Number.isInteger(n) && n >= 1 && n <= MAX_SLOTS ? n : null);
const clamp = (n, min, max, d) => (Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d);
const emptyShot = () => ({ layout: 'full', slots: [null, null, null, null] });
const shot = (v) => ({
  layout: LAYOUTS.includes(v?.layout) ? v.layout : 'full',
  slots: [0, 1, 2, 3].map((i) => slotOrNull(v?.slots?.[i])),
});
const onScreen = (s) => s.slots.slice(0, { full: 1, pip: 2, split: 2, quad: 4 }[s.layout]);
const defaultState = () => ({
  pgm: emptyShot(), pvw: emptyShot(), transition: 'fade', duration: 800, ftb: false, slots: 8,
  pip: { pos: 'br', size: 30 }, fx: {}, audio: {}, overlays: [], stinger: null,
});
const cleanState = (m) => ({
  pgm: shot(m.pgm), pvw: shot(m.pvw),
  transition: TRANSITIONS.includes(m.transition) ? m.transition : 'cut',
  duration: clamp(m.duration, 100, 5000, 800),
  ftb: !!m.ftb,
  slots: Math.round(clamp(m.slots, 4, MAX_SLOTS, 8)),
  pip: { pos: ['tl', 'tr', 'bl', 'br'].includes(m.pip?.pos) ? m.pip.pos : 'br', size: clamp(m.pip?.size, 15, 50, 30) },
  fx: Object.fromEntries(['gray', 'blur', 'punch', 'mirror'].map((k) => [k, !!m.fx?.[k]])),
  audio: Object.fromEntries(Object.entries(m.audio || {}).filter(([k, v]) => slotOrNull(Number(k)) && (v === 'on' || v === 'off'))),
  overlays: Array.isArray(m.overlays) ? m.overlays.slice(0, 16).filter((o) => o && typeof o === 'object') : [],
  stinger: /^[a-f0-9]{32}$/.test(m.stinger?.asset) ? { asset: m.stinger.asset, cut: clamp(m.stinger.cut, 0, 5000, 500) } : null,
});

function attempts(ip) {
  const fail = failures.get(ip) || { n: 0, until: Date.now() + 60000 };
  if (Date.now() > fail.until) { fail.n = 0; fail.until = Date.now() + 60000; }
  failures.set(ip, fail);
  return fail;
}

function join(ws, m, ip) {
  if (m.role === 'host') {
    if (APP_PASSWORD) {
      const fail = attempts(`auth ${ip}`);
      if (fail.n >= 10) return send(ws, { type: 'error', reason: 'too-many' });
      if (!crypto.timingSafeEqual(digest(m.password || ''), digest(APP_PASSWORD))) {
        fail.n++;
        return send(ws, { type: 'error', reason: 'auth' });
      }
    }
    let room = rooms.get(m.code);
    if (!room || room.hostKey !== m.key) {
      // 서버가 재시작된 경우, 비어 있으면 쓰던 코드와 키를 그대로 복구
      const restore = !room && /^\d{6}$/.test(m.code || '') && /^[a-f0-9]{24}$/.test(m.key || '') && /^[a-f0-9]{24}$/.test(m.outKey || '');
      const code = restore ? m.code : newCode();
      room = {
        code, hostKey: restore ? m.key : token(), outKey: restore ? m.outKey : token(),
        host: null, outputs: new Set(), sources: new Map(), memory: new Map(), assets: new Map(), touched: Date.now(),
        state: defaultState(), fresh: true,
      };
      rooms.set(code, room);
    }
    if (room.host && room.host !== ws) {
      send(room.host, { type: 'replaced' });
      room.host.close();
    }
    room.host = ws;
    Object.assign(ws, { room, role: 'host' });
    send(ws, { type: 'joined', id: ws.id, locked: !!APP_PASSWORD, fresh: room.fresh, code: room.code, key: room.hostKey, outKey: room.outKey, state: room.state, sources: sourceList(room) });
    for (const s of room.sources.values()) send(s.ws, { type: 'viewer-joined', id: ws.id, role: 'host' });
    return;
  }

  const fail = attempts(ip);
  if (fail.n >= 20) return send(ws, { type: 'error', reason: 'too-many' });
  const room = rooms.get(String(m.code || ''));
  if (!room || (m.role === 'output' && m.key !== room.outKey)) {
    fail.n++;
    return send(ws, { type: 'error', reason: 'no-room' });
  }

  if (m.role === 'output') {
    room.outputs.add(ws);
    Object.assign(ws, { room, role: 'output' });
    send(ws, { type: 'joined', id: ws.id, state: room.state, sources: sourceList(room) });
    for (const s of room.sources.values()) send(s.ws, { type: 'viewer-joined', id: ws.id, role: 'output' });
  } else if (m.role === 'source') {
    const client = String(m.clientId || ws.id).slice(0, 64);
    for (const [id, s] of room.sources) {
      if (s.client === client) { // 같은 탭의 재접속
        room.sources.delete(id);
        s.ws.room = null;
        s.ws.close();
        viewers(room).forEach((v) => send(v, { type: 'peer-left', id }));
      }
    }
    const slot = freeSlot(room, room.memory.get(client) || slotOrNull(m.slot));
    if (!slot) return send(ws, { type: 'error', reason: 'full' });
    // 다른 사람이 예약 번호를 가져가면 이전 예약은 삭제
    for (const [c, n] of room.memory) if (n === slot && c !== client) room.memory.delete(c);
    room.memory.set(client, slot);
    const source = { id: ws.id, ws, client, slot, name: String(m.name || '').trim().slice(0, 20) || `참가자 ${slot}`, kind: m.kind === 'camera' ? 'camera' : 'screen', control: !!m.control };
    room.sources.set(ws.id, source);
    Object.assign(ws, { room, role: 'source' });
    send(ws, { type: 'joined', id: ws.id, slot, viewers: viewers(room).map((v) => ({ id: v.id, role: v.role })) });
    broadcastSources(room);
    sendTally(room);
  }
}

wss.on('connection', (ws, req) => {
  ws.id = crypto.randomBytes(8).toString('hex');
  ws.alive = true;
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0];
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'join') { if (!ws.room) join(ws, m, ip); return; }
    const room = ws.room;
    if (!room) return;
    room.touched = Date.now();
    if (m.type === 'control') {
      // 진행자와 공유자 사이에서만 오갑니다
      const target = ws.role === 'source' ? (room.host?.id === m.to ? room.host : null) : room.sources.get(m.to)?.ws;
      send(target, { type: 'control', from: ws.id, data: m.data });
    } else if (m.type === 'signal') {
      // 공유자 <-> 수신 화면 사이의 메시지만 중계
      const target = ws.role === 'source' ? viewers(room).find((v) => v.id === m.to) : room.sources.get(m.to)?.ws;
      send(target, { type: 'signal', from: ws.id, data: m.data });
    } else if (m.type === 'state' && ws.role === 'host') {
      room.state = cleanState(m.state || {});
      room.fresh = false;
      room.outputs.forEach((o) => send(o, { type: 'state', state: room.state }));
      sendTally(room);
    } else if (m.type === 'kick' && ws.role === 'host') {
      const s = room.sources.get(m.id);
      if (s) { room.memory.delete(s.client); send(s.ws, { type: 'kicked' }); s.ws.close(); }
    } else if (m.type === 'new-code' && ws.role === 'host') {
      rooms.delete(room.code);
      room.code = newCode();
      room.assets.clear();
      room.outKey = token();
      rooms.set(room.code, room);
      for (const s of room.sources.values()) { send(s.ws, { type: 'kicked' }); s.ws.close(); }
      room.outputs.forEach((o) => o.close());
      room.memory.clear();
      send(ws, { type: 'code', code: room.code, outKey: room.outKey });
    }
  });
  ws.on('close', () => {
    const room = ws.room;
    if (!room) return;
    room.touched = Date.now();
    if (ws.role === 'source') {
      if (room.sources.delete(ws.id)) {
        viewers(room).forEach((v) => send(v, { type: 'peer-left', id: ws.id }));
        broadcastSources(room);
      }
    } else {
      if (ws.role === 'host' && room.host === ws) room.host = null;
      room.outputs.delete(ws);
      for (const s of room.sources.values()) send(s.ws, { type: 'peer-left', id: ws.id });
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
  for (const [code, r] of rooms) {
    if (!r.host && !r.outputs.size && !r.sources.size && Date.now() - r.touched > 12 * 3600e3) rooms.delete(code);
  }
}, 25000);

server.listen(PORT, () => {
  console.log(`\n  스위처(내 컴퓨터):  http://localhost:${PORT}`);
  if (publicUrl) console.log(`  공유 링크:          ${publicUrl}/share`);
  else if (process.env.TUNNEL !== '0') startTunnel();
});

// cloudflared가 설치되어 있으면 외부에서 접속 가능한 https 주소를 자동으로 만듭니다.
function startTunnel() {
  const { spawn } = require('child_process');
  const local = path.join(__dirname, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  const child = spawn(fs.existsSync(local) ? local : 'cloudflared', ['tunnel', '--url', `http://localhost:${PORT}`]);
  child.on('error', () => console.log('\n  (cloudflared가 없어 이 컴퓨터에서만 접속됩니다. 설명서의 "2단계"를 보세요)'));
  child.stderr.on('data', (d) => {
    const found = String(d).match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (found && !publicUrl) { publicUrl = found[0]; console.log(`  공유 링크:          ${publicUrl}/share\n`); }
  });
  child.on('exit', () => { publicUrl = process.env.PUBLIC_URL || ''; });
  process.on('exit', () => child.kill());
  ['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => process.exit()));
}
