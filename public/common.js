'use strict';
// 서버 연결 (끊기면 자동 재접속)
function connect({ hello, onMessage, onDown }) {
  let ws, timer, stopped = false;
  const open = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', ...hello() }));
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => { onDown && onDown(); if (!stopped) timer = setTimeout(open, 3000); };
  };
  open();
  // 무료 호스팅이 방송 중에 잠들지 않도록 주기적으로 신호를 보냅니다.
  setInterval(() => ws.readyState === 1 && ws.send('{"type":"ping"}'), 240000);
  return {
    send: (m) => ws.readyState === 1 && ws.send(JSON.stringify(m)),
    retry: (ms) => { ws.onclose = null; ws.close(); clearTimeout(timer); timer = setTimeout(open, ms); },
    stop: () => { stopped = true; clearTimeout(timer); ws.close(); },
  };
}

const getConfig = () => fetch('/config').then((r) => r.json());

// 수신 측(스위처, OBS 화면)의 WebRTC 관리
function createReceiver({ signal, iceServers, onStream, onGone }) {
  const peers = new Map(); // sourceId -> { pc, queue }
  function drop(id) {
    const p = peers.get(id);
    if (!p) return;
    p.pc.close();
    peers.delete(id);
    onGone(id);
  }
  async function handle(from, data) {
    let p = peers.get(from);
    if (data.sdp) {
      if (p) p.pc.close();
      const pc = new RTCPeerConnection({ iceServers });
      p = { pc, queue: Promise.resolve() };
      peers.set(from, p);
      const stream = new MediaStream();
      pc.ontrack = (e) => { stream.addTrack(e.track); onStream(from, stream); };
      pc.onicecandidate = (e) => e.candidate && signal(from, { candidate: e.candidate });
      p.queue = (async () => {
        await pc.setRemoteDescription(data.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        signal(from, { sdp: pc.localDescription });
      })().catch(console.warn);
    } else if (data.candidate && p) {
      p.queue = p.queue.then(() => p.pc.addIceCandidate(data.candidate)).catch(console.warn);
    }
  }
  return { handle, drop, reset: () => [...peers.keys()].forEach(drop) };
}

// 프로그램 화면 합성기: 모든 소스를 미리 재생해 두고 레이어만 전환합니다.
function createMixer(container, { audio = false } = {}) {
  container.classList.add('mixer');
  const layers = new Map(); // slot -> video
  const black = document.createElement('div');
  black.className = 'mix-black';
  container.appendChild(black);
  let current = null, anims = [], ftb = false;

  function paint() {
    anims.forEach((a) => a.cancel());
    anims = [];
    black.style.opacity = ftb ? 1 : 0;
    for (const [slot, v] of layers) {
      v.style.opacity = slot === current ? 1 : 0;
      v.style.zIndex = slot === current ? 1 : 0;
      if (audio) { v.muted = slot !== current || ftb; v.volume = 1; }
    }
  }
  function animate(el, frames, duration) {
    const a = el.animate(frames, { duration, fill: 'both', easing: 'linear' });
    anims.push(a);
    return a;
  }
  return {
    set(slot, stream) {
      let v = layers.get(slot);
      if (!v) {
        v = document.createElement('video');
        v.autoplay = v.playsInline = v.muted = true;
        layers.set(slot, v);
        container.appendChild(v);
      }
      if (v.srcObject !== stream) v.srcObject = stream;
      v.play().catch(() => {});
      if (!anims.length) paint();
    },
    remove(slot) {
      layers.get(slot)?.remove();
      layers.delete(slot);
    },
    take(slot, type = 'cut', duration = 800) {
      if (slot === current) return;
      const from = layers.get(current), to = layers.get(slot);
      current = slot;
      paint();
      if (type === 'cut') return;
      if (from) { from.style.opacity = 1; from.style.zIndex = 1; }
      if (to) to.style.zIndex = 2;
      let main;
      if (type === 'dip') {
        if (to) main = animate(to, [{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], duration);
        if (from) main = animate(from, [{ opacity: 1 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], duration);
      } else if (to) {
        const frames = {
          fade: [{ opacity: 0 }, { opacity: 1 }],
          wipe: [{ opacity: 1, clipPath: 'inset(0 100% 0 0)' }, { opacity: 1, clipPath: 'inset(0 0 0 0)' }],
          slide: [{ opacity: 1, transform: 'translateX(100%)' }, { opacity: 1, transform: 'translateX(0)' }],
        }[type];
        main = animate(to, frames, duration);
      } else if (from) {
        main = animate(from, [{ opacity: 1 }, { opacity: 0 }], duration);
      }
      if (audio && from && !ftb) { // 소리도 함께 전환
        const start = performance.now();
        from.muted = false;
        from.volume = 1;
        if (to) to.volume = 0;
        const step = () => {
          if (current !== slot) return;
          const t = Math.min(1, (performance.now() - start) / duration);
          from.volume = 1 - t;
          if (to) to.volume = t;
          if (t < 1) setTimeout(step, 30); else from.muted = true;
        };
        step();
      }
      if (main) main.finished.then(paint).catch(() => {});
    },
    setFtb(on, duration = 800) {
      if (on === ftb) return;
      ftb = on;
      paint();
      animate(black, [{ opacity: on ? 0 : 1 }, { opacity: on ? 1 : 0 }], duration).finished.then(paint).catch(() => {});
    },
    refresh: paint,
  };
}
