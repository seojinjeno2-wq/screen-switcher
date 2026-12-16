'use strict';
const $ = (id) => document.getElementById(id);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// Windows 앱에서 열면 window.desktop이 있습니다.
const native = window.desktop || null;
let locked = false, password = '';

// ---------- 상태 ----------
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
const meters = new Map(); // slot -> analyser
const audioCtx = new AudioContext();

// ---------- 파일 보관 (이 컴퓨터에 저장해 두고, 송출 화면이 쓰도록 서버에도 올림) ----------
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
  if (!res.ok) throw new Error(res.status === 413 ? '파일이 너무 큽니다 (하나에 20MB까지).' : '파일을 올리지 못했습니다.');
}
function pickFile(accept) {
  return new Promise((resolve) => {
    const input = $('file');
    input.accept = accept;
    input.value = '';
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      if (file.size > 20e6) return alert('파일 하나는 20MB까지 올릴 수 있습니다.');
      const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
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
  if (ids.length) publish(); // 파일이 올라간 뒤 송출 화면 갱신
}

const pvwMixer = createMixer($('pvw'));
const pgmMixer = createMixer($('pgm'), { assetUrl });

// ---------- 송출 ----------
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
  // 빈 칸은 연결된 입력으로 미리 채워 줌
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
function toggleFx(k) { state.fx[k] = !state.fx[k]; publish(); }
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

// ---------- 화면 ----------
let tiles = [];
function buildTiles() {
  tiles = Array.from({ length: state.slots }, (_, i) => {
    const slot = i + 1, tile = document.createElement('div');
    tile.className = 'tile';
    tile.innerHTML = `<div class="view"><div class="empty">신호 없음</div><video autoplay muted playsinline hidden></video><div class="meter"></div><button class="kick" hidden>내보내기</button></div><div class="label"><span class="text"></span><button class="audio" title="소리: 자동(화면 따라감) / 항상 켬 / 끔">자동</button></div>`;
    tile.onclick = () => select(slot);
    tile.querySelector('.audio').onclick = (e) => { e.stopPropagation(); cycleAudio(slot); };
    tile.querySelector('.kick').onclick = (e) => {
      e.stopPropagation();
      const s = bySlot(slot);
      if (s && confirm(`${s.name} 연결을 끊을까요?`)) link.send({ type: 'kick', id: s.id });
    };
    return tile;
  });
  const add = document.createElement('button'), remove = document.createElement('button');
  add.className = remove.className = 'add-input';
  add.textContent = '+ 입력 4개 추가';
  add.id = 'addInputs';
  add.onclick = () => setSlots(state.slots + 4);
  remove.textContent = '− 입력 4개 줄이기';
  remove.onclick = () => {
    if (sources.some((s) => s.slot > state.slots - 4)) return alert('줄이려는 번호에 연결된 사람이 있습니다.');
    setSlots(state.slots - 4);
  };
  $('tiles').replaceChildren(...tiles, ...(state.slots < 24 ? [add] : []), ...(state.slots > 8 ? [remove] : []));
}

function render() {
  const pvw = shotSlots(state.pvw), pgm = shotSlots(state.pgm);
  tiles.forEach((tile, i) => {
    const slot = i + 1, s = bySlot(slot), stream = streamOf(slot), v = tile.querySelector('video');
    if (v.srcObject !== stream) { v.srcObject = stream; v.hidden = !stream; }
    tile.querySelector('.empty').hidden = !!stream;
    tile.querySelector('.text').textContent = s ? `${slot}  ${s.name}` : `${slot}`;
    tile.querySelector('.kick').hidden = !s;
    const a = tile.querySelector('.audio'), mode = state.audio[slot];
    a.textContent = mode === 'on' ? '켬' : mode === 'off' ? '끔' : '자동';
    a.className = `audio ${mode || ''}`;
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
      for (const [label, key] of [['+1', 'score1'], ['+1', 'score2']]) {
        const b = document.createElement('button');
        b.textContent = label;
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

// ---------- 타이틀 편집 ----------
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
  const t = { id: Math.random().toString(36).slice(2, 9), type, line1: '', line2: '', color: '#c8252c', score1: 0, score2: 0, minutes: 5 };
  if (type === 'image' || type === 'video') {
    const file = await pickFile(type === 'video' ? 'video/webm' : 'image/png,image/jpeg,image/gif,image/webp');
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
  const file = await pickFile('video/webm');
  state.stinger = { asset: file.id, cut: Number($('stingerCut').value), name: file.name };
  save('stingerName', file.name);
  $('stingerName').textContent = file.name;
  state.transition = 'stinger';
  publish();
};
$('stingerCut').onchange = (e) => { if (state.stinger) { state.stinger.cut = Number(e.target.value); publish(); } };
if (state.stinger) { $('stingerName').textContent = load('stingerName', '선택됨'); $('stingerCut').value = state.stinger.cut; }

// ---------- 소리 크기 표시 ----------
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

// ---------- 연결 ----------
function setRoom(m) {
  room = { code: m.code, key: m.key || room.key, outKey: m.outKey };
  save('room', room);
  $('code').textContent = room.code;
}
function showCount() {
  $('status').textContent = `연결됨 · ${sources.length}명${native && !locked ? ' · 비밀번호 잠금 꺼짐' : ''}`;
}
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
    const text = m.reason === 'too-many' ? '시도가 너무 많습니다. 1분 뒤 다시 실행하세요.' : native ? '비밀번호가 맞지 않습니다.' : '이 스위처는 전용 앱에서만 사용할 수 있습니다.';
    $('status').textContent = text;
    native?.openSettings(text);
    return;
  }
  if (m.type === 'joined') {
    locked = m.locked;
    setRoom(m);
    sources = m.sources;
    // 방이 살아 있었으면 서버 상태를, 새 방이면 이 컴퓨터에 저장된 상태를 사용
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
    showCount();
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
  if (!config.publicUrl && /^(localhost|127\.)/.test(location.hostname)) {
    return alert('아직 외부 접속 주소가 없습니다.\n터널이 켜질 때까지 잠시 기다리거나 설명서를 확인하세요.');
  }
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

// ---------- 단축키 ----------
const ACTIONS = [
  ...Array.from({ length: 9 }, (_, i) => [`s${i + 1}`, `${i + 1}번 → 프리뷰`, `Digit${i + 1}`]),
  ['cut', 'CUT', 'Space'],
  ['auto', 'AUTO (선택한 효과로)', 'Enter'],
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
  if ($('editor').open) return;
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
  e.preventDefault(); // 버튼에 포커스가 있어도 Space/Enter가 두 번 실행되지 않게
  if (!e.repeat) run(action);
});
addEventListener('pointerdown', () => audioCtx.resume());

(async () => {
  config = await getConfig();
  if (native) {
    password = await native.getPassword();
    native.onAction((a) => link && run(a));
    $('settings').hidden = $('globalHelp').hidden = false;
    $('settings').onclick = () => native.openSettings();
  }
  receiver = createReceiver({
    iceServers: config.iceServers,
    signal: (to, data) => link.send({ type: 'signal', to, data }),
    onStream: (id, stream) => { streams.set(id, stream); attach(id); render(); },
    onGone: (id) => {
      const s = sources.find((x) => x.id === id);
      streams.delete(id);
      if (s) { pvwMixer.remove(s.slot); pgmMixer.remove(s.slot); meters.delete(s.slot); }
      render();
    },
  });
  link = connect({
    hello: () => ({ role: 'host', ...room, password }),
    onMessage,
    onDown: () => { $('status').textContent = '재연결 중'; receiver.reset(); sources = []; render(); },
  });
  buildTiles();
  render();
})();
