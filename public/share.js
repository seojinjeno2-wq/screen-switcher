'use strict';
const $ = (id) => document.getElementById(id);
const appApi = window.guest || null; // 참가자용 앱에서 열었을 때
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
function showState() {
  const slot = sender?.slot || 0;
  $('preview').className = tally.pgm ? 'pgm' : tally.pvw ? 'pvw' : '';
  const where = tally.pgm ? ' · 방송 중' : tally.pvw ? ' · 대기' : '';
  say(`${slot}번으로 공유 중${where}${controlling ? ' · 진행자가 내 컴퓨터를 조종 중 (중지: Ctrl+Alt+Q)' : ''}`);
}

function stop(message) {
  sender?.stop();
  sender = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  tally = {};
  controlling = false;
  appApi?.endControl();
  $('form').hidden = false;
  $('preview').hidden = $('stop').hidden = true;
  say(message || '');
}

async function onControl(m) {
  if (!guest) return;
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
  say('공유할 화면을 선택하세요…');
  try {
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
    stream = kind === 'camera'
      ? await navigator.mediaDevices.getUserMedia({ video, audio: true })
      : await navigator.mediaDevices.getDisplayMedia({ video, audio: true });
    config = await getConfig();
  } catch (err) {
    return stop(window.isSecureContext ? '화면이나 카메라를 쓸 수 없습니다. 취소했거나 권한이 없습니다.' : 'https 주소로 접속해야 화면 공유가 됩니다.');
  }
  stream.getVideoTracks()[0].onended = () => stop('공유를 중지했습니다.');
  $('preview').srcObject = stream;
  $('preview').hidden = $('stop').hidden = false;
  say('연결 중…');
  const allowControl = !!appApi && kind === 'screen' && $('allowControl').checked;
  sender = createSender({
    code, clientId, kind, stream, iceServers: config.iceServers,
    name: $('name').value, control: allowControl, onEvent,
  });
};
$('stop').onclick = () => stop('공유를 중지했습니다.');
