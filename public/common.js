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

// ---------- 화면 합성 (스위처의 PVW/PGM과 OBS 송출 화면이 같은 코드를 씁니다) ----------
const BOXES = { full: 1, pip: 2, split: 2, quad: 4 };
const shotSlots = (s) => (s ? s.slots.slice(0, BOXES[s.layout]) : []);

function boxRects(shot, pip) {
  if (shot.layout === 'split') return [[0, 0, 50, 100, 'cover'], [50, 0, 50, 100, 'cover']];
  if (shot.layout === 'quad') return [[0, 0, 50, 50], [50, 0, 50, 50], [0, 50, 50, 50], [50, 50, 50, 50]];
  if (shot.layout === 'pip') {
    const s = pip.size, x = pip.pos[1] === 'l' ? 2.5 : 97.5 - s, y = pip.pos[0] === 't' ? 2.5 : 97.5 - s;
    return [[0, 0, 100, 100], [x, y, s, s, 'cover', true]];
  }
  return [[0, 0, 100, 100]];
}

const el = (cls, parent, tag = 'div') => {
  const node = document.createElement(tag);
  node.className = cls;
  parent?.appendChild(node);
  return node;
};

function createMixer(container, { audio = false, assetUrl = null } = {}) {
  container.classList.add('mixer');
  const streams = new Map(), sounds = new Map();
  const stage = el('stage', container);
  const scenes = [el('scene', stage), el('scene', stage)].map((node) => ({ node, videos: new Map(), shot: null }));
  const overlayLayer = el('ovl', container);
  const stingerVideo = el('stinger', container, 'video');
  const black = el('mix-black', container);
  stingerVideo.playsInline = true;
  stingerVideo.muted = !audio;
  stingerVideo.hidden = true;
  let front = 0, pip = { pos: 'br', size: 30 }, anims = [], timer = null, ftb = false, audioModes = {}, fade = null;
  const overlays = createOverlays(overlayLayer, assetUrl);

  function video(scene, slot, box) {
    const key = `${slot}:${box}`;
    let v = scene.videos.get(key);
    if (!v) {
      v = el('', scene.node, 'video');
      v.autoplay = v.playsInline = v.muted = true;
      scene.videos.set(key, v);
    }
    const stream = streams.get(slot) || null;
    if (v.srcObject !== stream) { v.srcObject = stream; v.play().catch(() => {}); }
    return v;
  }
  function draw(scene) {
    const used = new Set();
    if (scene.shot) {
      boxRects(scene.shot, pip).forEach(([x, y, w, h, fit, frame], box) => {
        const slot = scene.shot.slots[box];
        if (!slot || !streams.has(slot)) return;
        const v = video(scene, slot, box);
        used.add(v);
        Object.assign(v.style, { left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%`, objectFit: fit || 'contain', zIndex: box, display: 'block' });
        v.classList.toggle('framed', !!frame);
      });
    }
    for (const v of scene.videos.values()) if (!used.has(v)) v.style.display = 'none';
  }
  function settle() {
    anims.forEach((a) => a.cancel());
    anims = [];
    scenes.forEach((s, i) => { s.node.style.opacity = i === front ? 1 : 0; s.node.style.zIndex = i === front ? 1 : 0; });
    black.style.opacity = ftb ? 1 : 0;
  }
  function animate(node, frames, duration) {
    const a = node.animate(frames, { duration, fill: 'both', easing: 'ease-in-out' });
    anims.push(a);
    return a;
  }

  // 소리: 'on' 항상 켬, 'off' 끔, 지정 없으면 화면(A칸)을 따라감
  function mix(duration = 0) {
    if (!audio) return;
    const main = scenes[front].shot?.slots[0];
    const start = performance.now();
    const from = new Map([...sounds].map(([slot, a]) => [slot, a.muted ? 0 : a.volume]));
    clearInterval(fade);
    const step = () => {
      const t = duration ? Math.min(1, (performance.now() - start) / duration) : 1;
      for (const [slot, a] of sounds) {
        const mode = audioModes[slot];
        const target = !ftb && (mode === 'on' || (!mode && slot === main)) ? 1 : 0;
        const volume = (from.get(slot) ?? 0) * (1 - t) + target * t;
        a.volume = volume;
        a.muted = volume === 0;
      }
      if (t === 1) clearInterval(fade);
    };
    fade = setInterval(step, 30);
    step();
  }

  function take(shot, type = 'cut', duration = 800, stinger = null) {
    if (JSON.stringify(shot) === JSON.stringify(scenes[front].shot)) return;
    clearTimeout(timer);
    settle();
    const from = scenes[front], to = scenes[1 - front];
    to.shot = structuredClone(shot);
    draw(to);
    const swap = () => { front = scenes.indexOf(to); settle(); mix(type === 'cut' ? 0 : duration); };

    if (type === 'stinger' && stinger && assetUrl) {
      assetUrl(stinger.asset).then((url) => {
        stingerVideo.src = url;
        stingerVideo.hidden = false;
        stingerVideo.onended = () => (stingerVideo.hidden = true);
        stingerVideo.play().catch(() => (stingerVideo.hidden = true));
        timer = setTimeout(swap, stinger.cut);
      }).catch(swap);
      return;
    }
    if (type === 'cut' || type === 'stinger') return swap();

    front = 1 - front;
    mix(duration);
    to.node.style.opacity = 1;
    to.node.style.zIndex = 2;
    from.node.style.opacity = 1;
    from.node.style.zIndex = 1;
    let main;
    if (type === 'dip' || type === 'flash') {
      container.style.background = type === 'flash' ? '#fff' : '#000';
      animate(to.node, [{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], duration);
      main = animate(from.node, [{ opacity: 1 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }], duration);
    } else {
      const frames = {
        fade: [{ opacity: 0 }, { opacity: 1 }],
        wipe: [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
        wipedown: [{ clipPath: 'inset(0 0 100% 0)' }, { clipPath: 'inset(0 0 0 0)' }],
        circle: [{ clipPath: 'circle(0% at 50% 50%)' }, { clipPath: 'circle(75% at 50% 50%)' }],
        slide: [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }],
        zoom: [{ opacity: 0, transform: 'scale(1.6)' }, { opacity: 1, transform: 'scale(1)' }],
        blur: [{ opacity: 0, filter: 'blur(40px)' }, { opacity: 1, filter: 'blur(0)' }],
      }[type] || [{ opacity: 0 }, { opacity: 1 }];
      main = animate(to.node, frames, duration);
    }
    main.finished.then(() => { settle(); container.style.background = '#000'; }).catch(() => {});
  }

  settle();
  return {
    set(slot, stream) {
      streams.set(slot, stream);
      if (audio && stream.getAudioTracks().length) {
        let a = sounds.get(slot);
        if (!a) { a = new Audio(); a.muted = true; a.autoplay = true; sounds.set(slot, a); }
        if (a.srcObject !== stream) { a.srcObject = stream; a.play().catch(() => {}); }
        mix();
      }
      scenes.forEach(draw);
    },
    remove(slot) {
      streams.delete(slot);
      sounds.get(slot)?.pause();
      sounds.delete(slot);
      scenes.forEach(draw);
    },
    take,
    // 전환 없이 바꿔야 하는 설정들
    apply(state) {
      pip = state.pip || pip;
      scenes.forEach(draw);
      audioModes = state.audio || {};
      const fx = state.fx || {};
      stage.style.filter = `${fx.gray ? 'grayscale(1) ' : ''}${fx.blur ? 'blur(1.2cqw)' : ''}`;
      stage.style.transform = `scale(${fx.punch ? 1.35 : 1}) scaleX(${fx.mirror ? -1 : 1})`;
      overlays.set(state.overlays || []);
      if (!!state.ftb !== ftb) {
        ftb = !!state.ftb;
        black.getAnimations().forEach((a) => a.cancel());
        black.style.opacity = ftb ? 1 : 0;
        black.animate([{ opacity: ftb ? 0 : 1 }, { opacity: ftb ? 1 : 0 }], { duration: state.duration });
      }
      mix(150);
    },
  };
}

// ---------- 자막 · 타이틀 ----------
function createOverlays(root, assetUrl) {
  const live = new Map(); // id -> { node, json, data }
  const text = (cls, parent, value) => { const n = el(cls, parent); n.textContent = value || ''; return n; };

  function build(node, o) {
    node.replaceChildren();
    node.className = `o o-${o.type}`;
    node.style.setProperty('--accent', o.color || '#c8252c');
    if (o.type === 'lower') { text('name', node, o.line1); if (o.line2) text('sub', node, o.line2); }
    else if (o.type === 'bug') text('bug', node, o.line1);
    else if (o.type === 'ticker') {
      text('tag', node, o.line2 || 'NEWS');
      const run = text('run', el('lane', node), o.line1);
      run.style.animationDuration = `${Math.max(8, (o.line1 || '').length * 0.28)}s`;
    } else if (o.type === 'score') {
      text('team', node, o.line1); text('num', node, String(o.score1 ?? 0));
      text('num', node, String(o.score2 ?? 0)); text('team', node, o.line2);
    } else if (o.type === 'card') { text('name', node, o.line1); text('sub', node, o.line2); }
    else if (o.type === 'clock' || o.type === 'countdown') { if (o.line1) text('sub', node, o.line1); text('time', node, ''); }
    else if ((o.type === 'image' || o.type === 'video') && o.asset && assetUrl) {
      const media = el('media', node, o.type === 'video' ? 'video' : 'img');
      if (o.type === 'video') { media.muted = media.loop = media.autoplay = media.playsInline = true; }
      assetUrl(o.asset).then((url) => (media.src = url)).catch(() => {});
    }
  }
  function tick() {
    for (const { node, data } of live.values()) {
      const time = node.querySelector('.time');
      if (!time) continue;
      if (data.type === 'clock') time.textContent = new Date().toTimeString().slice(0, 8);
      else {
        const left = Math.max(0, Math.ceil((data.endsAt - Date.now()) / 1000));
        time.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
      }
    }
  }
  setInterval(tick, 200);

  return {
    set(list) {
      const ids = new Set(list.map((o) => o.id));
      for (const [id, item] of live) {
        if (ids.has(id)) continue;
        live.delete(id);
        item.node.animate([{ opacity: 1 }, { opacity: 0, translate: item.data.type === 'lower' ? '-4cqw 0' : '0 0' }], { duration: 300, fill: 'forwards' })
          .finished.then(() => item.node.remove());
      }
      for (const o of list) {
        const json = JSON.stringify(o);
        let item = live.get(o.id);
        if (!item) {
          item = { node: el('o', root) };
          live.set(o.id, item);
          item.node.animate([{ opacity: 0, translate: o.type === 'lower' ? '-4cqw 0' : '0 1cqw' }, { opacity: 1, translate: '0 0' }], { duration: 400, easing: 'ease-out' });
        }
        if (item.json !== json) { build(item.node, o); item.json = json; item.data = o; }
      }
      tick();
    },
  };
}
