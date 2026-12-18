'use strict';
const $ = (id) => document.getElementById(id);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const native = window.desktop || null; // Windows 앱에서 열면 있습니다
let locked = false, password = '';

// ===== 상태 =====
const emptyShot = () => ({ layout: 'full', slots: [null, null, null, null] });
const state = {
  pgm: emptyShot(), pvw: emptyShot(), transition: 'fade', duration: 800, ftb: false, slots: 8,
  pip: { pos: 'br', size: 30 }, fx: {}, audio: {}, overlays: [], stinger: null,
  ...load('state', {}),
};
let titles = load('titles', [
  { id: 'a1', type: 'lower', line1: '홍길동', line2: '진행자', color: '#c8252c' },
  { id: 'a2', type: 'bug', line1: 'LIVE', color: '#c8252c' },
  { id: 'a3', type: 'ticker', line1: '여기에 안내 문구를 입력하세요', line2: '안내', color: '#1d5fb8' },
  { id: 'a4', type: 'score', line1: 'HOME', line2: 'AWAY', score1: 0, score2: 0, color: '#1d5fb8' },
]);
const TYPE_NAMES = { lower: '이름 자막', bug: '코너', ticker: '흐름', score: '점수', card: '타이틀', clock: '시각', countdown: '카운트', image: '그림', video: '영상' };

let room = load('room', {}), config = { publicUrl: '', iceServers: [] }, link, receiver, activeBox = 0;
let sources = [];
const streams = new Map(); // sourceId -> MediaStream
const meters = new Map();  // slot -> analyser
const locals = new Map();  // localId -> { label, kind, stream, sender, el }
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();

// ===== 파일 보관 =====
const db = new Promise((resolve, reject) => {
  const req = indexedDB.open('switcher', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('assets');
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
const idb = async (mode, fn) => {
  const store = (await db).transaction('assets', mode).objectStore('assets');
  return new Promise((resolve, reject) => { const r = fn(store); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
};
const blobUrls = new Map();
async function assetUrl(id) {
  if (!blobUrls.has(id)) {
    const blob = await idb('readonly', (s) => s.get(id));
    if (!blob) throw new Error('missing asset');
    blobUrls.set(id, URL.createObjectURL(blob));
  }
  return blobUrls.get(id);
}
async function upload(id) {
  const url = `/asset/${id}?code=${room.code}`;
  if ((await fetch(url, { method: 'HEAD' })).ok) return;
  const blob = await idb('readonly', (s) => s.get(id));
  if (!blob) return;
  const res = await fetch(url, { method: 'PUT', headers: { 'content-type': blob.type, 'x-host-key': room.key }, body: blob });
  if (!res.ok) throw new Error(res.status === 413 ? '파일이 너무 큽니다 (하나에 200MB까지).' : '파일을 올리지 못했습니다.');
}
function pickFile(accept) {
  return new Promise((resolve) => {
    const input = $('file');
    input.accept = accept;
    input.value = '';
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      if (file.size > 200e6) return alert('파일 하나는 200MB까지 올릴 수 있습니다.');
      const id = randomId();
      try {
        await idb('readwrite', (s) => s.put(file.slice(0, file.size, file.type), id));
        await upload(id);
        resolve({ id, name: file.name });
      } catch (err) { alert(err.message); }
    };
    input.click();
  });
}
async function uploadAll() {
  const ids = [...titles.map((t) => t.asset), state.stinger?.asset].filter(Boolean);
  for (const id of ids) await upload(id).catch(console.warn);
  if (ids.length) publish();
}

const pvwMixer = createMixer($('pvw'), { width: 960, height: 540 });
const pgmMixer = createMixer($('pgm'), { width: 960, height: 540, assetUrl });

// ===== 송출 =====
const bySlot = (slot) => sources.find((s) => s.slot === slot);
const streamOf = (slot) => streams.get(bySlot(slot)?.id) || null;

function publish(extra = {}) {
  state.overlays = titles.filter((t) => t.on).map(({ on, ...t }) => t);
  save('state', state);
  save('titles', titles);
  pgmMixer.apply(state);
  pvwMixer.apply({ pip: state.pip });
  link?.send({ type: 'state', state: { ...state, ...extra } });
  render();
}
function select(slot) {
  if (slot > state.slots) return;
  state.pvw.slots[activeBox] = slot;
  publish();
}
function setLayout(layout) {
  state.pvw.layout = layout;
  activeBox = Math.min(activeBox, BOXES[layout] - 1);
  const spare = sources.map((s) => s.slot).sort((a, b) => a - b).filter((n) => !shotSlots(state.pvw).includes(n));
  for (let i = 0; i < BOXES[layout]; i++) state.pvw.slots[i] ??= spare.shift() ?? null;
  publish();
}
function take(type) {
  if (!shotSlots(state.pvw).some(Boolean) || JSON.stringify(state.pvw) === JSON.stringify(state.pgm)) return;
  [state.pgm, state.pvw] = [state.pvw, state.pgm];
  if (!shotSlots(state.pvw).some(Boolean)) state.pvw = structuredClone(state.pgm);
  activeBox = Math.min(activeBox, BOXES[state.pvw.layout] - 1);
  pgmMixer.take(state.pgm, type, state.duration, state.stinger);
  publish({ transition: type });
}
const toggleFtb = () => { state.ftb = !state.ftb; publish(); };
function toggleTitle(t) {
  if (!t) return;
  t.on = !t.on;
  if (t.on && t.type === 'countdown') t.endsAt = Date.now() + (Number(t.minutes) || 5) * 60000;
  publish();
}
const toggleFx = (k) => { state.fx[k] = !state.fx[k]; publish(); };
function cycleAudio(slot) {
  const next = { undefined: 'on', on: 'off', off: undefined }[state.audio[slot]];
  if (next) state.audio[slot] = next; else delete state.audio[slot];
  publish();
}
function setSlots(n) {
  state.slots = Math.min(24, Math.max(4, n));
  buildTiles();
  publish();
}

// ===== 내 컴퓨터 소스 (카메라 · 캡처보드 · 동영상 · 화면) =====
async function listDevices() {
  const list = await navigator.mediaDevices.enumerateDevices();
  const cams = list.filter((d) => d.kind === 'videoinput');
  $('devices').replaceChildren(...cams.map((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `카메라 ${i + 1}`;
    return o;
  }));
  $('devices').disabled = !cams.length;
  if (!cams.length) $('devices').replaceChildren(new Option('연결된 카메라 없음', ''));
}
async function addLocal(label, kind, stream, el) {
  const id = randomId(8);
  const item = { label, kind, stream, el };
  locals.set(id, item);
  item.sender = createSender({
    code: room.code, clientId: `local-${id}`, name: label, kind, stream,
    iceServers: config.iceServers, onEvent: (type) => { if (type === 'error' || type === 'kicked') removeLocal(id); },
  });
  renderLocals();
}
function removeLocal(id) {
  const item = locals.get(id);
  if (!item) return;
  item.sender?.stop();
  item.stream.getTracks().forEach((t) => t.stop());
  item.el?.remove();
  locals.delete(id);
  renderLocals();
}
function renderLocals() {
  lastTileKey = ''; // 로컬 소스 변경 시 타일 재구성 강제
  scheduleRender();
}
$('addCam').onclick = async () => {
  try {
    const deviceId = $('devices').value;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
      audio: { deviceId: deviceId ? undefined : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    }).catch(() => navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: deviceId } } }));
    const label = $('devices').selectedOptions[0]?.textContent || '카메라';
    await listDevices();
    addLocal(label.slice(0, 20), 'camera', stream);
  } catch (e) { alert('카메라를 열 수 없습니다. 다른 프로그램이 쓰고 있는지 확인하세요.'); }
};
$('addScreen').onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
    addLocal('내 화면', 'screen', stream);
  } catch {}
};
$('addMovie').onclick = async () => {
  const input = $('file');
  input.accept = 'video/*';
  input.value = '';
  input.onchange = () => {
    const file = input.files[0];
    if (!file) return;
    const el = document.createElement('video');
    el.src = URL.createObjectURL(file);
    el.loop = $('loopMovie').checked;
    el.playsInline = true;
    el.style.display = 'none';
    document.body.append(el);
    el.play().then(() => addLocal(file.name.slice(0, 20), 'camera', el.captureStream())).catch(() => alert('이 동영상은 열 수 없습니다.'));
  };
  input.click();
};

// ===== 원격 조종 =====
let controlTarget = null;
function openControl(source) {
  if (!source?.control) return alert('이 참가자는 참가자용 앱으로 접속해 조종을 허용해야 합니다.');
  controlTarget = source;
  const video = $('remoteVideo');
  video.srcObject = streams.get(source.id) || null;
  $('remoteName').textContent = `${source.name} 컴퓨터 조종`;
  $('remoteState').textContent = '허락을 기다리는 중…';
  $('remote').showModal();
  link.send({ type: 'control', to: source.id, data: { kind: 'request', who: '진행자' } });
}
function closeControl() {
  if (controlTarget) link.send({ type: 'control', to: controlTarget.id, data: { kind: 'end' } });
  controlTarget = null;
  $('remoteVideo').srcObject = null;
}
let allowed = false, lastMove = 0;
const sendInput = (input) => controlTarget && allowed && link.send({ type: 'control', to: controlTarget.id, data: { kind: 'input', input } });
function point(e) {
  const v = $('remoteVideo'), r = v.getBoundingClientRect();
  if (!v.videoWidth) return null;
  const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
  const w = v.videoWidth * k, h = v.videoHeight * k;
  const x = (e.clientX - r.left - (r.width - w) / 2) / w;
  const y = (e.clientY - r.top - (r.height - h) / 2) / h;
  return x < 0 || x > 1 || y < 0 || y > 1 ? null : { x, y };
}
(() => {
  const v = $('remoteVideo');
  v.onmousemove = (e) => {
    const now = performance.now();
    if (now - lastMove < 33) return;
    lastMove = now;
    const p = point(e);
    if (p) sendInput({ t: 'move', ...p });
  };
  v.onmousedown = (e) => { const p = point(e); if (p) { e.preventDefault(); sendInput({ t: 'down', b: e.button, ...p }); } };
  v.onmouseup = (e) => { const p = point(e); if (p) sendInput({ t: 'up', b: e.button, ...p }); };
  v.oncontextmenu = (e) => e.preventDefault();
  v.onwheel = (e) => { e.preventDefault(); sendInput({ t: 'wheel', d: e.deltaY }); };
  v.ondblclick = (e) => { const p = point(e); if (p) sendInput({ t: 'dbl', b: 0, ...p }); };
})();
$('remote').addEventListener('keydown', (e) => {
  if (document.activeElement === $('remoteText')) return;
  if (e.key === 'Escape') return;
  e.preventDefault();
  if (!e.repeat || e.code.startsWith('Arrow') || e.code === 'Backspace') sendInput({ t: 'key', code: e.code, down: true, mods: { c: e.ctrlKey, a: e.altKey, s: e.shiftKey, w: e.metaKey } });
});
$('remote').addEventListener('keyup', (e) => {
  if (document.activeElement === $('remoteText') || e.key === 'Escape') return;
  sendInput({ t: 'key', code: e.code, down: false, mods: { c: e.ctrlKey, a: e.altKey, s: e.shiftKey, w: e.metaKey } });
});
$('remoteText').onkeydown = (e) => {
  e.stopPropagation();
  if (e.key !== 'Enter') return;
  if (e.target.value) sendInput({ t: 'text', s: e.target.value });
  if (!e.shiftKey) sendInput({ t: 'key', code: 'Enter', down: true }), sendInput({ t: 'key', code: 'Enter', down: false });
  e.target.value = '';
};
$('remote').addEventListener('close', closeControl);
$('remoteStop').onclick = () => $('remote').close();

function onControlReply(m) {
  const d = m.data || {};
  if (d.kind === 'reply') {
    allowed = !!d.ok;
    $('remoteState').textContent = allowed ? '조종 중입니다. 이 창 안에서 마우스와 키보드를 쓰세요.' : '상대가 허락하지 않았습니다.';
    if (!allowed) setTimeout(() => $('remote').close(), 1500);
  } else if (d.kind === 'revoked') {
    allowed = false;
    $('remoteState').textContent = '상대가 조종을 중지했습니다.';
    setTimeout(() => $('remote').close(), 1200);
  }
}

// ===== 방송 (앱 전용) =====
const streamCfg = () => ({
  url: $('rtmpUrl').value.trim(), key: $('rtmpKey').value.trim(),
  size: $('outSize').value, fps: Number($('outFps').value),
  bitrate: Number($('outRate').value), encoder: $('encoder').value,
});
async function initStreaming() {
  if (!native?.stream) return;
  $('castPanel').hidden = false;
  const saved = await native.stream.settings();
  $('rtmpUrl').value = saved.url || 'rtmp://a.rtmp.youtube.com/live2';
  $('rtmpKey').value = saved.key || '';
  $('outSize').value = saved.size || '1920x1080';
  $('outFps').value = saved.fps || 30;
  $('outRate').value = saved.bitrate || 4500;
  const list = await native.stream.encoders();
  $('encoder').replaceChildren(...list.map((e) => new Option(e.label, e.id)));
  $('encoder').value = saved.encoder && list.some((e) => e.id === saved.encoder) ? saved.encoder : list[0].id;
  native.stream.onState(({ on, text }) => {
    $('castBtn').textContent = on ? '방송 중지' : '방송 시작';
    $('castBtn').classList.toggle('on', on);
    $('castState').textContent = text || '';
  });
  $('castBtn').onclick = () => native.stream.toggle({ ...streamCfg(), room: room.code, outKey: room.outKey });
}

// ===== 화면 =====
let tiles = [];
let tileSlotMap = {};
let lastTileKey = '';

function buildTiles() {
  // 연결된 슬롯만 표시 (빈 슬롯 숨김)
  const activeSlots = [];
  for (let i = 1; i <= state.slots; i++) {
    if (bySlot(i) || streamOf(i)) activeSlots.push(i);
  }
  // 슬롯 목록이 안 바뀌었으면 DOM 재구성 안 함
  const key = activeSlots.join(',');
  if (key === lastTileKey) return;
  lastTileKey = key;

  tiles = [];
  const tileMap = {};
  activeSlots.forEach((slot) => {
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.dataset.slot = slot;
    tile.innerHTML = `<div class="view"><video autoplay muted playsinline></video><div class="meter"></div><div class="tools"><button class="ctl" hidden title="이 사람 컴퓨터 조종">조종</button></div></div><div class="label"><span class="num">${slot}</span><span class="text"></span><button class="audio" title="소리 모드">자동</button></div>`;
    tile.onclick = () => select(slot);
    tile.querySelector('.audio').onclick = (e) => { e.stopPropagation(); cycleAudio(slot); };
    tile.querySelector('.ctl').onclick = (e) => { e.stopPropagation(); openControl(bySlot(slot)); };
    tile.oncontextmenu = (e) => { e.preventDefault(); showTileMenu(e, slot); };
    tiles.push(tile);
    tileMap[slot] = tile;
  });
  $('tiles').replaceChildren(...tiles);
  tileSlotMap = tileMap;
}

// 우클릭 메뉴
function showTileMenu(e, slot) {
  closeTileMenu();
  const s = bySlot(slot);
  const menu = document.createElement('div');
  menu.id = 'tileMenu';
  menu.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:9999;background:#2a2a2a;border:1px solid #555;border-radius:6px;padding:4px 0;min-width:140px;box-shadow:0 4px 16px rgba(0,0,0,.5);`;
  const items = [];
  if (s) {
    items.push(['PVW에 올리기', () => select(slot)]);
    items.push(['바로 PGM 전환', () => { state.pvw = { ...state.pvw }; const pvw = shotSlots(state.pvw); pvw[activeBox] = slot; state.pvw.a = pvw[0]; state.pvw.b = pvw[1]; state.pvw.c = pvw[2]; state.pvw.d = pvw[3]; doTransition('cut'); }]);
    items.push(null); // separator
    items.push(['이름 변경', () => { const n = prompt('새 이름:', s.name); if (n) link.send({ type: 'rename', id: s.id, name: n }); }]);
    items.push(['소리 모드 변경', () => cycleAudio(slot)]);
    if (s.control) items.push(['원격 조종', () => openControl(s)]);
    items.push(null);
    items.push(['연결 끊기', () => { if (confirm(`${s.name} 연결을 끊을까요?`)) link.send({ type: 'kick', id: s.id }); }]);
  }
  items.forEach((item) => {
    if (!item) { const hr = document.createElement('div'); hr.style.cssText = 'height:1px;background:#555;margin:4px 0;'; menu.appendChild(hr); return; }
    const btn = document.createElement('div');
    btn.textContent = item[0];
    btn.style.cssText = 'padding:6px 16px;cursor:pointer;color:#ddd;font-size:13px;';
    btn.onmouseenter = () => btn.style.background = '#444';
    btn.onmouseleave = () => btn.style.background = '';
    btn.onclick = () => { closeTileMenu(); item[1](); };
    menu.appendChild(btn);
  });
  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener('click', closeTileMenu, { once: true }), 0);
}
function closeTileMenu() { document.getElementById('tileMenu')?.remove(); }

let renderPending = false;
function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => { renderPending = false; render(); });
}

function render() {
  buildTiles();
  const pvw = shotSlots(state.pvw), pgm = shotSlots(state.pgm);
  tiles.forEach((tile) => {
    const slot = +tile.dataset.slot, s = bySlot(slot), stream = streamOf(slot), v = tile.querySelector('video');
    if (v.srcObject !== stream) v.srcObject = stream;
    const text = s?.name || '';
    const textEl = tile.querySelector('.text');
    if (textEl.textContent !== text) textEl.textContent = text;
    tile.querySelector('.ctl').hidden = !s?.control;
    const a = tile.querySelector('.audio'), mode = state.audio[slot];
    const modeText = mode === 'on' ? '켬' : mode === 'off' ? '끔' : '자동';
    if (a.textContent !== modeText) a.textContent = modeText;
    const modeClass = `audio ${mode || ''}`;
    if (a.className !== modeClass) a.className = modeClass;
    tile.classList.toggle('is-pvw', pvw.includes(slot));
    tile.classList.toggle('is-pgm', pgm.includes(slot));
  });
  pvwMixer.take(state.pvw, 'cut');
  const names = (list) => list.map((n) => bySlot(n)?.name ?? (n || '비어 있음')).join(' + ');
  $('pvwLabel').textContent = `PVW  ${pvw.some(Boolean) ? names(pvw) : ''}`;
  $('pgmLabel').textContent = `PGM  ${pgm.some(Boolean) ? names(pgm) : ''}`;
  $$('[data-layout]').forEach((b) => b.classList.toggle('on', b.dataset.layout === state.pvw.layout));
  $('boxes').replaceChildren(...(BOXES[state.pvw.layout] > 1 ? pvw : []).map((slot, i) => {
    const b = document.createElement('button');
    b.textContent = `${'ABCD'[i]}: ${slot ?? '-'}`;
    b.title = '이 칸을 고른 뒤 아래에서 입력을 누르세요';
    b.classList.toggle('on', i === activeBox);
    b.onclick = () => { activeBox = i; render(); };
    return b;
  }));
  $('pipOptions').hidden = state.pvw.layout !== 'pip' && state.pgm.layout !== 'pip';
  $('pipPos').value = state.pip.pos;
  $('pipSize').value = state.pip.size;
  $$('[data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === state.transition));
  $$('[data-fx]').forEach((b) => b.classList.toggle('on', !!state.fx[b.dataset.fx]));
  $('ftb').classList.toggle('on', state.ftb);
  $('duration').value = state.duration;
  renderTitles();
  renderLocals();
}

function renderTitles() {
  $('titles').replaceChildren(...titles.map((t, i) => {
    const row = document.createElement('div'), go = document.createElement('button');
    row.className = 'title-row';
    go.className = `go${t.on ? ' on' : ''}`;
    const small = document.createElement('small');
    small.textContent = i < 8 ? `F${i + 1}` : '';
    go.append(small, `${TYPE_NAMES[t.type]}  ${t.type === 'score' ? `${t.line1} ${t.score1}:${t.score2} ${t.line2}` : t.name || t.line1 || ''}`);
    go.onclick = () => toggleTitle(t);
    row.append(go);
    if (t.type === 'score') {
      for (const key of ['score1', 'score2']) {
        const b = document.createElement('button');
        b.textContent = '+1';
        b.title = `${key === 'score1' ? t.line1 : t.line2} 득점`;
        b.onclick = () => { t[key] = Number(t[key]) + 1; publish(); };
        row.append(b);
      }
    }
    const edit = document.createElement('button');
    edit.textContent = '편집';
    edit.onclick = () => editTitle(t);
    row.append(edit);
    return row;
  }));
}

const FIELDS = {
  lower: [['line1', '이름'], ['line2', '설명'], ['color', '색']],
  bug: [['line1', '글자'], ['color', '색']],
  ticker: [['line2', '머리말'], ['line1', '내용'], ['color', '색']],
  score: [['line1', '왼쪽 팀'], ['score1', '점수', 'number'], ['line2', '오른쪽 팀'], ['score2', '점수', 'number'], ['color', '색']],
  card: [['line1', '제목'], ['line2', '부제'], ['color', '색']],
  clock: [['line1', '위에 쓸 말'], ['color', '색']],
  countdown: [['line1', '위에 쓸 말'], ['minutes', '몇 분', 'number'], ['color', '색']],
  image: [['name', '이름']],
  video: [['name', '이름']],
};
function editTitle(t) {
  $('editorName').textContent = TYPE_NAMES[t.type];
  const inputs = {};
  $('fields').replaceChildren(...FIELDS[t.type].flatMap(([key, label, type]) => {
    const span = document.createElement('label'), input = document.createElement('input');
    span.textContent = label;
    input.type = key === 'color' ? 'color' : type || 'text';
    input.value = t[key] ?? '';
    input.maxLength = 200;
    inputs[key] = input;
    return [span, input];
  }));
  const dialog = $('editor');
  dialog.returnValue = 'cancel';
  dialog.onclose = () => {
    if (dialog.returnValue === 'delete') titles = titles.filter((x) => x !== t);
    else if (dialog.returnValue === 'save') {
      for (const [key, input] of Object.entries(inputs)) t[key] = input.type === 'number' ? Number(input.value) : input.value;
      if (t.on && t.type === 'countdown') t.endsAt = Date.now() + (t.minutes || 5) * 60000;
    } else return;
    publish();
  };
  dialog.showModal();
}
$('addTitle').onclick = async () => {
  if (titles.length >= 16) return alert('타이틀은 16개까지 만들 수 있습니다.');
  const type = $('newType').value;
  const t = { id: randomId(4), type, line1: '', line2: '', color: '#c8252c', score1: 0, score2: 0, minutes: 5 };
  if (type === 'image' || type === 'video') {
    const file = await pickFile(type === 'video' ? 'video/webm,video/mp4,video/quicktime,video/avi,.webm,.mp4,.mov,.avi,.gif' : 'image/png,image/jpeg,image/gif,image/webp');
    Object.assign(t, { asset: file.id, name: file.name });
    titles.push(t);
    publish();
  } else {
    t.line1 = { lower: '이름', bug: 'LIVE', ticker: '내용', score: 'HOME', card: '제목' }[type] || '';
    t.line2 = { score: 'AWAY' }[type] || '';
    titles.push(t);
    publish();
    editTitle(t);
  }
};
$('clearTitles').onclick = () => { titles.forEach((t) => (t.on = false)); publish(); };
$('pickStinger').onclick = async () => {
  const file = await pickFile('video/webm,video/mp4,video/quicktime,video/avi,.webm,.mp4,.mov,.avi,.gif');
  state.stinger = { asset: file.id, cut: Number($('stingerCut').value) };
  save('stingerName', file.name);
  $('stingerName').textContent = file.name;
  state.transition = 'stinger';
  publish();
};
$('stingerCut').onchange = (e) => { if (state.stinger) { state.stinger.cut = Number(e.target.value); publish(); } };
if (state.stinger) { $('stingerName').textContent = load('stingerName', '선택됨'); $('stingerCut').value = state.stinger.cut; }

// ===== 소리 크기 표시 =====
function watchLevel(slot, stream) {
  meters.delete(slot);
  if (!stream.getAudioTracks().length) return;
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  audioCtx.createMediaStreamSource(stream).connect(analyser);
  meters.set(slot, analyser);
}
setInterval(() => {
  const data = new Uint8Array(256);
  tiles.forEach((tile, i) => {
    const a = meters.get(i + 1);
    let peak = 0;
    if (a) { a.getByteTimeDomainData(data); for (const x of data) peak = Math.max(peak, Math.abs(x - 128)); }
    tile.querySelector('.meter').style.height = `${Math.min(75, peak)}%`;
  });
  $('clock').textContent = new Date().toTimeString().slice(0, 8);
}, 100);

// ===== 연결 =====
function setRoom(m) {
  room = { code: m.code, key: m.key || room.key, outKey: m.outKey };
  save('room', room);
  $('code').textContent = room.code;
}
const showCount = () => ($('status').textContent = `연결됨 · ${sources.length}개 입력${native && !locked ? ' · 비밀번호 잠금 꺼짐' : ''}`);
function attach(id) {
  const s = sources.find((x) => x.id === id), stream = streams.get(id);
  if (!s || !stream) return;
  pvwMixer.set(s.slot, stream);
  pgmMixer.set(s.slot, stream);
  watchLevel(s.slot, stream);
}

function onMessage(m) {
  if (m.type === 'error') {
    link.stop();
    const text = m.reason === 'too-many' ? '시도가 너무 많습니다. 1분 뒤 다시 실행하세요.' : native ? '비밀번호가 맞지 않습니다.' : '이 스위처는 전용 앱에서만 쓸 수 있습니다.';
    $('status').textContent = text;
    native?.openSettings(text);
    return;
  }
  if (m.type === 'joined') {
    locked = m.locked;
    setRoom(m);
    sources = m.sources;
    if (!m.fresh) Object.assign(state, m.state, { stinger: m.state.stinger || state.stinger });
    buildTiles();
    pgmMixer.take(state.pgm, 'cut');
    publish();
    uploadAll();
    showCount();
  } else if (m.type === 'sources') {
    sources = m.sources;
    for (const s of sources) if (streams.has(s.id)) attach(s.id);
    showCount();
  } else if (m.type === 'peer-left') {
    receiver.drop(m.id);
    sources = sources.filter((s) => s.id !== m.id);
    if (controlTarget?.id === m.id) $('remote').close();
    showCount();
  } else if (m.type === 'control') {
    onControlReply(m);
  } else if (m.type === 'signal') {
    receiver.handle(m.from, m.data);
  } else if (m.type === 'code') {
    setRoom(m);
    uploadAll();
  } else if (m.type === 'replaced') {
    link.stop();
    alert('다른 곳에서 스위처를 열어 여기는 연결이 끊겼습니다.');
  }
  render();
}

async function copy(text, button) {
  const old = button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = '복사됨'; setTimeout(() => (button.textContent = old), 1500); }
  catch { alert(text); }
}
$('copyShare').onclick = async (e) => {
  const button = e.target;
  config = await getConfig();
  if (!config.publicUrl && /^(localhost|127\.)/.test(location.hostname)) return alert('아직 외부 접속 주소가 없습니다.');
  copy(`${config.publicUrl || location.origin}/share`, button);
};
$('copyObs').onclick = (e) => copy(`${location.origin}/program?room=${room.code}&key=${room.outKey}`, e.target);
$('newCode').onclick = () => confirm('새 코드를 만들면 모든 참가자가 끊기고 OBS 주소도 바뀝니다. 계속할까요?') && link.send({ type: 'new-code' });
$('cut').onclick = () => take('cut');
$('auto').onclick = () => take(state.transition);
$('ftb').onclick = toggleFtb;
$$('[data-t]').forEach((b) => (b.onclick = () => { state.transition = b.dataset.t; publish(); }));
$$('[data-layout]').forEach((b) => (b.onclick = () => setLayout(b.dataset.layout)));
$$('[data-fx]').forEach((b) => (b.onclick = () => toggleFx(b.dataset.fx)));
$('pipPos').onchange = (e) => { state.pip.pos = e.target.value; publish(); };
$('pipSize').onchange = (e) => { state.pip.size = Number(e.target.value); publish(); };
$('duration').onchange = (e) => { state.duration = Number(e.target.value); publish(); };

// ===== 단축키 =====
const ACTIONS = [
  ...Array.from({ length: 9 }, (_, i) => [`s${i + 1}`, `${i + 1}번 → 프리뷰`, `Digit${i + 1}`]),
  ['cut', 'CUT', 'Space'], ['auto', 'AUTO (선택한 효과로)', 'Enter'],
  ['fade', 'FADE', 'KeyF'], ['dip', 'DIP', 'KeyD'], ['wipe', 'WIPE', 'KeyW'], ['slide', 'SLIDE', 'KeyS'],
  ['ftb', 'FTB (검은 화면)', 'KeyB'],
  ['full', '화면 구성: 전체', 'KeyZ'], ['pip', '화면 구성: PIP', 'KeyX'], ['split', '화면 구성: 좌우', 'KeyC'], ['quad', '화면 구성: 4분할', 'KeyV'],
  ...Array.from({ length: 8 }, (_, i) => [`t${i + 1}`, `타이틀 ${i + 1} 켜기/끄기`, `F${i + 1}`]),
];
const defaults = Object.fromEntries(ACTIONS.map(([a, , k]) => [a, k]));
let keys = { ...defaults, ...load('keys', {}) };
let waiting = null;
const keyName = (c) => c.replace(/^Digit|^Key/, '').replace(/^Numpad/, '숫자패드 ');
function run(action) {
  if (/^s\d+$/.test(action)) select(Number(action.slice(1)));
  else if (/^t\d+$/.test(action)) toggleTitle(titles[Number(action.slice(1)) - 1]);
  else if (action === 'cut') take('cut');
  else if (action === 'auto') take(state.transition);
  else if (action === 'ftb') toggleFtb();
  else if (action in BOXES) setLayout(action);
  else take(action);
}
function renderKeys() {
  $('keyList').replaceChildren(...ACTIONS.flatMap(([action, label]) => {
    const span = document.createElement('span'), b = document.createElement('button');
    span.textContent = label;
    b.textContent = waiting === action ? '키를 누르세요' : keys[action] ? keyName(keys[action]) : '없음';
    b.onclick = () => { waiting = action; renderKeys(); };
    return [span, b];
  }));
}
$('openKeys').onclick = () => { waiting = null; renderKeys(); $('keys').showModal(); };
$('closeKeys').onclick = () => $('keys').close();
$('resetKeys').onclick = () => { keys = { ...defaults }; save('keys', keys); renderKeys(); };
addEventListener('keydown', (e) => {
  audioCtx.resume();
  pgmMixer.resume();
  if ($('editor').open || $('remote').open) return;
  if ($('keys').open) {
    if (!waiting) return;
    e.preventDefault();
    if (e.code !== 'Escape') {
      for (const a in keys) if (keys[a] === e.code) keys[a] = '';
      keys[waiting] = e.code;
      save('keys', keys);
    }
    waiting = null;
    renderKeys();
    return;
  }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const action = Object.keys(keys).find((a) => keys[a] === e.code);
  if (!action) return;
  e.preventDefault();
  if (!e.repeat) run(action);
});
addEventListener('pointerdown', () => { audioCtx.resume(); pgmMixer.resume(); });

(async () => {
  config = await getConfig();
  if (native) {
    password = await native.getPassword();
    native.onAction((a) => link && run(a));
    $('settings').hidden = $('globalHelp').hidden = false;
    $('settings').onclick = () => native.openSettings();
    if (native.openShare) { $('openShare').hidden = false; $('openShare').onclick = () => native.openShare(); }
    initStreaming();
  }
  receiver = createReceiver({
    iceServers: config.iceServers,
    signal: (to, data) => link.send({ type: 'signal', to, data }),
    onStream: (id, stream) => { streams.set(id, stream); attach(id); lastTileKey = ''; scheduleRender(); },
    onGone: (id) => {
      const s = sources.find((x) => x.id === id);
      streams.delete(id);
      if (s) { pvwMixer.remove(s.slot); pgmMixer.remove(s.slot); meters.delete(s.slot); }
      lastTileKey = ''; scheduleRender();
    },
  });
  link = connect({
    hello: () => ({ role: 'host', ...room, password }),
    onMessage,
    onDown: () => { $('status').textContent = '재연결 중'; receiver.reset(); sources = []; lastTileKey = ''; render(); },
  });
  render();
  listDevices();
  navigator.mediaDevices.addEventListener('devicechange', listDevices);
})();
