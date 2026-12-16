'use strict';
const $ = (id) => document.getElementById(id);
const peers = new Map(); // viewerId -> { pc, role, queue }
let stream, link, config, slot = 0, tally = {};
let clientId;
try { clientId = sessionStorage.getItem('clientId'); } catch {}
if (!clientId) {
  clientId = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  try { sessionStorage.setItem('clientId', clientId); } catch {}
}

const say = (t) => ($('status').textContent = t);
$('code').oninput = (e) => (e.target.value = e.target.value.replace(/\D/g, ''));
$('code').value = (new URLSearchParams(location.search).get('code') || '').replace(/\D/g, '').slice(0, 6);
if (!navigator.mediaDevices?.getDisplayMedia) {
  $('kind').value = 'camera';
  $('kind').options[0].disabled = true;
}

// 화질: OBS 송출용은 PGM/PVW일 때만 고화질, 스위처 모니터용은 가볍게
function tune(peer) {
  peer.tuning = (peer.tuning || Promise.resolve()).then(() => applyQuality(peer)).catch(console.warn);
}
async function applyQuality({ pc, role }) {
  const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
  if (!sender) return;
  const p = sender.getParameters();
  if (!p.encodings?.length) return;
  const live = tally.pgm || tally.pvw;
  const height = sender.track.getSettings().height || 1080;
  const [maxH, bitrate] = role === 'output' ? (live ? [1080, 6e6] : [540, 1e6]) : (live ? [720, 2e6] : [360, 6e5]);
  p.encodings[0].maxBitrate = bitrate;
  p.encodings[0].scaleResolutionDownBy = Math.max(1, height / maxH);
  await sender.setParameters(p).catch(console.warn);
}

function drop(id) { peers.get(id)?.pc.close(); peers.delete(id); }
async function addViewer(id, role) {
  drop(id);
  const pc = new RTCPeerConnection({ iceServers: config.iceServers });
  const peer = { pc, role, queue: Promise.resolve() };
  peers.set(id, peer);
  stream.getTracks().forEach((t) => pc.addTrack(t, stream));
  pc.onicecandidate = (e) => e.candidate && link.send({ type: 'signal', to: id, data: { candidate: e.candidate } });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') say('영상 연결 실패: 네트워크(방화벽) 문제일 수 있습니다. 설명서의 TURN 항목을 보세요.');
    if (pc.connectionState === 'connected') tune(peer);
  };
  await pc.setLocalDescription(await pc.createOffer());
  link.send({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
}

function showTally() {
  $('preview').className = tally.pgm ? 'pgm' : tally.pvw ? 'pvw' : '';
  say(`${slot}번으로 공유 중${tally.pgm ? ' · 🔴 방송 중' : tally.pvw ? ' · 🟢 대기(프리뷰)' : ''}`);
}

function stop(message) {
  link?.stop();
  link = null;
  [...peers.keys()].forEach(drop);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  tally = {};
  $('form').hidden = false;
  $('preview').hidden = $('stop').hidden = true;
  say(message || '');
}

function onMessage(m) {
  if (m.type === 'joined') {
    slot = m.slot;
    showTally();
    m.viewers.forEach((v) => addViewer(v.id, v.role));
  } else if (m.type === 'viewer-joined') addViewer(m.id, m.role);
  else if (m.type === 'peer-left') drop(m.id);
  else if (m.type === 'tally') { tally = m; showTally(); peers.forEach(tune); }
  else if (m.type === 'signal') {
    const p = peers.get(m.from);
    if (!p) return;
    const d = m.data;
    p.queue = p.queue.then(() => (d.sdp ? p.pc.setRemoteDescription(d.sdp) : p.pc.addIceCandidate(d.candidate))).catch(console.warn);
  } else if (m.type === 'kicked') stop('진행자가 연결을 종료했습니다.');
  else if (m.type === 'error') {
    if (m.reason === 'full') stop('자리가 꽉 찼습니다 (최대 8명).');
    else if (m.reason === 'too-many') stop('잘못된 입력이 너무 많습니다. 1분 뒤 다시 시도하세요.');
    else if (slot) { say('진행자를 기다리는 중…'); link.retry(10000); }
    else stop('코드가 맞지 않습니다. 6자리를 다시 확인하세요.');
  }
}

$('form').onsubmit = async (e) => {
  e.preventDefault();
  const code = $('code').value, kind = $('kind').value;
  if (code.length !== 6) return say('코드 6자리를 입력하세요.');
  $('form').hidden = true;
  say('공유할 화면을 선택하세요…');
  try {
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    stream = kind === 'camera'
      ? await navigator.mediaDevices.getUserMedia({ video, audio: true })
      : await navigator.mediaDevices.getDisplayMedia({ video, audio: true });
    config = await getConfig();
  } catch (err) {
    return stop(window.isSecureContext ? '화면/카메라 사용이 취소되었거나 허용되지 않았습니다.' : 'https 주소로 접속해야 화면 공유가 됩니다.');
  }
  slot = 0;
  stream.getVideoTracks()[0].onended = () => stop('공유를 중지했습니다.');
  $('preview').srcObject = stream;
  $('preview').hidden = $('stop').hidden = false;
  say('연결 중…');
  link = connect({
    hello: () => ({ role: 'source', code, clientId, slot, name: $('name').value, kind }),
    onMessage,
    onDown: () => { [...peers.keys()].forEach(drop); if (link) say('서버 재연결 중…'); },
  });
};
$('stop').onclick = () => stop('공유를 중지했습니다.');
