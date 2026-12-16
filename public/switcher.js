'use strict';
const $ = (id) => document.getElementById(id);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const ACTIONS = [
  ...Array.from({ length: 8 }, (_, i) => [`s${i + 1}`, `${i + 1}번 → 프리뷰`, `Digit${i + 1}`]),
  ['cut', 'CUT (바로 전환)', 'Space'],
  ['auto', 'AUTO (선택한 효과로 전환)', 'Enter'],
  ['fade', 'FADE로 전환', 'KeyF'],
  ['dip', 'DIP으로 전환', 'KeyD'],
  ['wipe', 'WIPE로 전환', 'KeyW'],
  ['slide', 'SLIDE로 전환', 'KeyS'],
  ['ftb', 'FTB (검은 화면)', 'KeyB'],
];
const defaults = Object.fromEntries(ACTIONS.map(([a, , k]) => [a, k]));
let keys = { ...defaults, ...load('keys', {}) };

const state = { pgm: null, pvw: null, transition: load('transition', 'fade'), duration: load('duration', 800), ftb: false };
let room = load('room', {}), config = { publicUrl: '', iceServers: [] }, link, receiver;
let sources = [];
const streams = new Map(); // sourceId -> MediaStream
const meters = new Map(); // slot -> analyser
const audioCtx = new AudioContext();
const mixer = createMixer($('pgm'));

const tiles = Array.from({ length: 8 }, (_, i) => {
  const slot = i + 1, el = document.createElement('div');
  el.className = 'tile';
  el.innerHTML = `<div class="empty">${slot}</div><video autoplay muted playsinline hidden></video><span class="slot-no">${slot}</span><span class="label">IN${slot}</span><div class="meter"></div><button class="kick" hidden>내보내기</button>`;
  el.onclick = () => select(slot);
  el.querySelector('.kick').onclick = (e) => {
    e.stopPropagation();
    const s = bySlot(slot);
    if (s && confirm(`${s.name} 연결을 끊을까요?`)) link.send({ type: 'kick', id: s.id });
  };
  $('tiles').appendChild(el);
  return el;
});

const bySlot = (slot) => sources.find((s) => s.slot === slot);
const streamOf = (slot) => streams.get(bySlot(slot)?.id) || null;
const publish = () => link.send({ type: 'state', ...state });

function select(slot) { state.pvw = slot; publish(); render(); }
function take(type) {
  if (!state.pvw || state.pvw === state.pgm) return;
  [state.pgm, state.pvw] = [state.pvw, state.pgm]; // PVW <-> PGM 교체
  mixer.take(state.pgm, type, state.duration);
  link.send({ type: 'state', ...state, transition: type });
  render();
}
function toggleFtb() {
  state.ftb = !state.ftb;
  mixer.setFtb(state.ftb, state.duration);
  publish();
  render();
}

function render() {
  tiles.forEach((el, i) => {
    const slot = i + 1, s = bySlot(slot), stream = streamOf(slot), v = el.querySelector('video');
    if (v.srcObject !== stream) { v.srcObject = stream; v.hidden = !stream; }
    el.querySelector('.empty').hidden = !!stream;
    el.querySelector('.label').textContent = s ? `IN${slot} · ${s.name}` : `IN${slot}`;
    el.querySelector('.kick').hidden = !s;
    el.classList.toggle('is-pvw', state.pvw === slot);
    el.classList.toggle('is-pgm', state.pgm === slot);
  });
  const pv = streamOf(state.pvw);
  if ($('pvw').srcObject !== pv) $('pvw').srcObject = pv;
  $('pvwLabel').textContent = `PVW${bySlot(state.pvw) ? ' · ' + bySlot(state.pvw).name : ''}`;
  $('pgmLabel').textContent = `PGM${bySlot(state.pgm) ? ' · ' + bySlot(state.pgm).name : ''}`;
  document.querySelectorAll('[data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === state.transition));
  $('ftb').classList.toggle('on', state.ftb);
}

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
  tiles.forEach((el, i) => {
    const a = meters.get(i + 1);
    let peak = 0;
    if (a) { a.getByteTimeDomainData(data); for (const x of data) peak = Math.max(peak, Math.abs(x - 128)); }
    el.querySelector('.meter').style.height = `${Math.min(75, peak)}%`;
  });
  $('clock').textContent = new Date().toLocaleTimeString('ko-KR');
}, 100);

function setRoom(m) {
  room = { code: m.code, key: m.key || room.key, outKey: m.outKey };
  save('room', room);
  $('code').textContent = room.code;
}

function onMessage(m) {
  if (m.type === 'joined') {
    setRoom(m);
    sources = m.sources;
    Object.assign(state, { pgm: m.state.pgm ?? state.pgm, pvw: m.state.pvw ?? state.pvw, ftb: m.state.ftb });
    mixer.take(state.pgm, 'cut');
    mixer.setFtb(state.ftb, 100);
    publish();
    $('status').textContent = '● 연결됨 (0명)';
  } else if (m.type === 'sources') {
    sources = m.sources;
    for (const s of sources) if (streams.has(s.id)) attach(s.id);
  } else if (m.type === 'peer-left') {
    receiver.drop(m.id);
    sources = sources.filter((s) => s.id !== m.id);
  } else if (m.type === 'signal') {
    receiver.handle(m.from, m.data);
  } else if (m.type === 'code') {
    setRoom(m);
  } else if (m.type === 'replaced') {
    link.stop();
    alert('다른 탭에서 스위처를 열어 이 탭은 연결이 끊겼습니다.');
  }
  if (m.type === 'sources' || m.type === 'peer-left') $('status').textContent = `● 연결됨 (${sources.length}명)`;
  render();
}

function attach(id) {
  const s = sources.find((x) => x.id === id), stream = streams.get(id);
  if (!s || !stream) return;
  mixer.set(s.slot, stream);
  watchLevel(s.slot, stream);
}

async function copy(text, button) {
  const old = button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = '복사됨 ✓'; setTimeout(() => (button.textContent = old), 1500); }
  catch { prompt('아래 주소를 복사하세요', text); }
}
$('copyShare').onclick = async (e) => {
  const button = e.target;
  config = await getConfig();
  if (!config.publicUrl && /^(localhost|127\.)/.test(location.hostname)) {
    alert('아직 외부 접속 주소가 없습니다.\n터널이 켜질 때까지 잠시 기다리거나, 설명서의 "2단계"를 확인하세요.');
    return;
  }
  copy(`${config.publicUrl || location.origin}/share`, button);
};
// OBS가 같은 컴퓨터에 있으면 현재 주소 그대로 사용
$('copyObs').onclick = (e) => copy(`${location.origin}/program?room=${room.code}&key=${room.outKey}`, e.target);
$('newCode').onclick = () => confirm('새 코드를 만들면 모든 참가자가 끊기고 OBS 주소도 바뀝니다. 계속할까요?') && link.send({ type: 'new-code' });
$('cut').onclick = () => take('cut');
$('auto').onclick = () => take(state.transition);
$('ftb').onclick = toggleFtb;
document.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => {
  state.transition = b.dataset.t; save('transition', state.transition); publish(); render();
}));
$('duration').value = state.duration;
$('duration').onchange = (e) => { state.duration = Number(e.target.value); save('duration', state.duration); publish(); };

// 단축키
let waiting = null;
const keyName = (c) => c.replace(/^Digit|^Key/, '').replace(/^Numpad/, '숫자패드 ');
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
  if (e.repeat) return;
  if (/^s\d$/.test(action)) select(Number(action[1]));
  else if (action === 'cut') take('cut');
  else if (action === 'auto') take(state.transition);
  else if (action === 'ftb') toggleFtb();
  else take(action);
});
addEventListener('pointerdown', () => audioCtx.resume());

(async () => {
  config = await getConfig();
  receiver = createReceiver({
    iceServers: config.iceServers,
    signal: (to, data) => link.send({ type: 'signal', to, data }),
    onStream: (id, stream) => { streams.set(id, stream); attach(id); render(); },
    onGone: (id) => {
      const s = sources.find((x) => x.id === id);
      streams.delete(id);
      if (s) { mixer.remove(s.slot); meters.delete(s.slot); }
      render();
    },
  });
  link = connect({
    hello: () => ({ role: 'host', ...room }),
    onMessage,
    onDown: () => { $('status').textContent = '○ 재연결 중…'; receiver.reset(); sources = []; render(); },
  });
  render();
})();
