'use strict';
const $ = (id) => document.getElementById(id);
const appApi = window.guest || null;
let sender = null, stream = null, config = null, hostId = null, controlling = false;

let clientId;
try { clientId = sessionStorage.getItem('clientId'); } catch {}
if (!clientId) {
  clientId = randomId(12);
  try { sessionStorage.setItem('clientId', clientId); } catch {}
}

const say = (t) => ($('status').textContent = t);
$('code').oninput = (e) => (e.target.value = e.target.value.replace(/\D/g, ''));
$('code').value = (new URLSearchParams(location.search).get('code') || '').replace(/\D/g, '').slice(0, 6);
if (!navigator.mediaDevices?.getDisplayMedia) {
  $('kind').value = 'camera';
  $('kind').options[0].disabled = true;
}
if (appApi) {
  $('controlBox').hidden = false;
  appApi.onRevoke(() => {
    controlling = false;
    showState();
    if (hostId) sender?.send({ type: 'control', to: hostId, data: { kind: 'revoked' } });
  });
}

let tally = {};
let tallyMode = false;
let torchOn = false;
let facingMode = 'user';

function showState() {
  const slot = sender?.slot || 0;
  $('preview').className = tally.pgm ? 'pgm' : tally.pvw ? 'pvw' : '';
  const where = tally.pgm ? ' · 방송 중' : tally.pvw ? ' · 대기' : '';
  say(`${slot}번으로 공유 중${where}${controlling ? ' · 진행자가 내 컴퓨터를 조종 중 (중지: Ctrl+Alt+Q)' : ''}`);
  updateTally();
  updateTorch();
}

// 탤리 오버레이
function updateTally() {
  const overlay = $('tallyOverlay');
  if (!tallyMode) { overlay.className = ''; return; }
  if (tally.pgm) {
    overlay.className = 'on pgm';
    $('tallyLabel').textContent = 'ON AIR';
    $('tallySub').textContent = '방송 중';
  } else if (tally.pvw) {
    overlay.className = 'on pvw';
    $('tallyLabel').textContent = 'NEXT';
    $('tallySub').textContent = '다음 대기';
  } else {
    overlay.className = 'on none';
    $('tallyLabel').textContent = 'STANDBY';
    $('tallySub').textContent = '대기 중';
  }
}

// 토치(플래시) — PGM이면 켜기
async function updateTorch() {
  if (!stream || $('kind').value !== 'camera') return;
  const track = stream.getVideoTracks()[0];
  if (!track) return;
  try {
    const caps = track.getCapabilities?.() || {};
    if (!caps.torch) return;
    const want = !!tally.pgm;
    if (want === torchOn) return;
    await track.applyConstraints({ advanced: [{ torch: want }] });
    torchOn = want;
  } catch {}
}

function stop(message) {
  sender?.stop();
  sender = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  tally = {};
  controlling = false;
  torchOn = false;
  tallyMode = false;
  appApi?.endControl();
  $('form').hidden = false;
  $('tallyBtns').hidden = true;
  $('preview').hidden = true;
  $('backBtn').hidden = true;
  $('tallyOverlay').className = '';
  say(message || '');
}

async function onControl(m) {
  if (!appApi) return;
  hostId = m.from;
  const d = m.data || {};
  const reply = (data) => sender?.send({ type: 'control', to: m.from, data });
  if (d.kind === 'request') {
    const ok = await appApi.requestControl(d.who || '진행자');
    controlling = ok;
    showState();
    reply({ kind: 'reply', ok });
  } else if (d.kind === 'end') {
    controlling = false;
    appApi.endControl();
    showState();
  } else if (d.kind === 'input' && controlling) {
    appApi.input(d.input);
  }
}

function onEvent(type, m) {
  if (type === 'joined') showState();
  else if (type === 'tally') { tally = m; showState(); }
  else if (type === 'control') onControl(m);
  else if (type === 'kicked') stop('진행자가 연결을 종료했습니다.');
  else if (type === 'failed') say('영상 연결에 실패했습니다. 네트워크(방화벽) 문제일 수 있습니다.');
  else if (type === 'down') say('서버 재연결 중…');
  else if (type === 'error') {
    if (m.reason === 'full') stop('자리가 꽉 찼습니다.');
    else if (m.reason === 'too-many') stop('잘못된 입력이 너무 많습니다. 1분 뒤 다시 시도하세요.');
    else if (sender?.slot) { say('진행자를 기다리는 중…'); sender.retry(10000); }
    else stop('코드가 맞지 않습니다. 6자리를 다시 확인하세요.');
  }
}

$('form').onsubmit = async (e) => {
  e.preventDefault();
  const code = $('code').value, kind = $('kind').value;
  if (code.length !== 6) return say('코드 6자리를 입력하세요.');
  $('form').hidden = true;
  $('backBtn').hidden = false;
  say('공유할 화면을 선택하세요…');
  try {
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    stream = kind === 'camera'
      ? await navigator.mediaDevices.getUserMedia({ video: { ...video, facingMode }, audio: true })
      : await navigator.mediaDevices.getDisplayMedia({ video, audio: true });
    config = await getConfig();
  } catch (err) {
    return stop(window.isSecureContext ? '화면/카메라 사용이 취소되었거나 허용되지 않았습니다.' : 'https 주소로 접속해야 화면 공유가 됩니다.');
  }
  stream.getVideoTracks()[0].onended = () => stop('공유를 중지했습니다.');
  $('preview').srcObject = stream;
  $('preview').hidden = false;
  $('tallyBtns').hidden = false;
  $('flip').hidden = kind !== 'camera';
  $('tallyBtn').hidden = kind !== 'camera';
  say('연결 중…');
  const allowControl = !!appApi && kind === 'screen' && $('allowControl')?.checked;
  sender = createSender({
    code, clientId, kind, stream, iceServers: config.iceServers,
    name: $('name').value, control: allowControl, onEvent,
  });
};

$('stop').onclick = () => stop('공유를 중지했습니다.');

// 카메라 전환 (전면 ↔ 후면) — 트랙만 교체, 연결 유지
$('flip').onclick = async () => {
  if (!stream || $('kind').value !== 'camera') return;
  const newFacing = facingMode === 'user' ? 'environment' : 'user';
  try {
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: newFacing, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
      audio: true,
    });
    // 비디오 트랙 교체
    const newVideo = newStream.getVideoTracks()[0];
    const oldVideo = stream.getVideoTracks()[0];
    if (sender?.pc) {
      const vs = sender.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (vs) await vs.replaceTrack(newVideo);
    }
    oldVideo.stop();
    stream.removeTrack(oldVideo);
    stream.addTrack(newVideo);
    newVideo.onended = () => stop('공유를 중지했습니다.');
    // 오디오 트랙 교체
    const newAudio = newStream.getAudioTracks()[0];
    const oldAudio = stream.getAudioTracks()[0];
    if (oldAudio && newAudio && sender?.pc) {
      const as = sender.pc.getSenders().find((s) => s.track?.kind === 'audio');
      if (as) await as.replaceTrack(newAudio);
      oldAudio.stop();
      stream.removeTrack(oldAudio);
      stream.addTrack(newAudio);
    }
    $('preview').srcObject = stream;
    facingMode = newFacing;
    torchOn = false;
    updateTorch();
  } catch (err) {
    // 전환 실패해도 기존 카메라 유지
    console.warn('카메라 전환 실패:', err);
  }
};

// 탤리 모드 토글
$('tallyBtn').onclick = () => {
  tallyMode = !tallyMode;
  $('tallyBtn').textContent = tallyMode ? '탤리 끄기' : '탤리';
  $('tallyBtn').style.background = tallyMode ? '#c8252c' : '';
  $('tallyBtn').style.borderColor = tallyMode ? '#c8252c' : '';
  updateTally();
};

// 탤리 오버레이 닫기
$('tallyExit').onclick = () => {
  tallyMode = false;
  $('tallyBtn').textContent = '탤리';
  $('tallyBtn').style.background = '';
  $('tallyBtn').style.borderColor = '';
  $('tallyOverlay').className = '';
};
