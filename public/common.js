'use strict';
// ===== 서버 연결 (끊기면 자동 재접속) =====
function connect({ hello, onMessage, onDown }) {
  let ws, timer, stopped = false;
  const open = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', ...hello() }));
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => { onDown && onDown(); if (!stopped) timer = setTimeout(open, 3000); };
    ws.onerror = () => {};
  };
  open();
  const keep = setInterval(() => ws.readyState === 1 && ws.send('{"type":"ping"}'), 240000);
  return {
    send: (m) => ws.readyState === 1 && ws.send(JSON.stringify(m)),
    retry: (ms) => { ws.onclose = null; ws.close(); clearTimeout(timer); timer = setTimeout(open, ms); },
    stop: () => { stopped = true; clearInterval(keep); clearTimeout(timer); ws.close(); },
  };
}

const getConfig = () => fetch('/config').then((r) => r.json());
const randomId = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');

// ===== 받는 쪽 (스위처, 송출 화면) =====
function createReceiver({ signal, iceServers, onStream, onGone }) {
  const peers = new Map();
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

// ===== 보내는 쪽 (공유 페이지, 스위처의 로컬 소스) =====
function createSender({ code, clientId, name, kind, stream, control, iceServers, onEvent }) {
  const peers = new Map();
  let link, slot = 0, tally = {}, stopped = false;
  const say = (type, info) => onEvent && onEvent(type, info);

  // 화질: 송출용은 방송에 나갈 때만 높이고, 스위처 미리보기용은 가볍게
  async function quality({ pc, role }) {
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
    if (!sender) return;
    const p = sender.getParameters();
    if (!p.encodings?.length) return;
    const live = tally.pgm || tally.pvw;
    const height = sender.track.getSettings().height || 1080;
    const [maxH, bitrate] = role === 'output' ? (live ? [1080, 8e6] : [720, 2e6]) : (live ? [1080, 4e6] : [540, 1.5e6]);
    p.encodings[0].maxBitrate = bitrate;
    p.encodings[0].scaleResolutionDownBy = Math.max(1, height / maxH);
    p.degradationPreference = 'maintain-framerate';
    await sender.setParameters(p).catch(() => {});
  }
  const tune = (peer) => { peer.tuning = (peer.tuning || Promise.resolve()).then(() => quality(peer)).catch(() => {}); };

  function drop(id) { peers.get(id)?.pc.close(); peers.delete(id); }
  async function addViewer(id, role) {
    drop(id);
    const pc = new RTCPeerConnection({ iceServers });
    const peer = { pc, role };
    peers.set(id, peer);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    pc.onicecandidate = (e) => e.candidate && link.send({ type: 'signal', to: id, data: { candidate: e.candidate } });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') say('failed');
      if (pc.connectionState === 'connected') tune(peer);
    };
    await pc.setLocalDescription(await pc.createOffer());
    link.send({ type: 'signal', to: id, data: { sdp: pc.localDescription } });
  }

  link = connect({
    hello: () => ({ role: 'source', code, clientId, name, kind, control, slot }),
    onDown: () => { [...peers.keys()].forEach(drop); if (!stopped) say('down'); },
    onMessage: (m) => {
      if (m.type === 'joined') { slot = m.slot; say('joined', m); m.viewers.forEach((v) => addViewer(v.id, v.role)); }
      else if (m.type === 'viewer-joined') addViewer(m.id, m.role);
      else if (m.type === 'peer-left') drop(m.id);
      else if (m.type === 'tally') { tally = m; say('tally', m); peers.forEach(tune); }
      else if (m.type === 'control') say('control', m);
      else if (m.type === 'signal') {
        const p = peers.get(m.from);
        if (!p) return;
        const d = m.data;
        p.queue = (p.queue || Promise.resolve()).then(() => (d.sdp ? p.pc.setRemoteDescription(d.sdp) : p.pc.addIceCandidate(d.candidate))).catch(() => {});
      } else if (m.type === 'kicked') say('kicked');
      else if (m.type === 'error') say('error', m);
    },
  });

  return {
    get slot() { return slot; },
    send: (m) => link.send(m),
    retry: (ms) => link.retry(ms),
    stop() { stopped = true; link.stop(); [...peers.keys()].forEach(drop); },
  };
}

// ===== 화면 구성 =====
const BOXES = { full: 1, pip: 2, split: 2, quad: 4 };
const shotSlots = (s) => (s ? s.slots.slice(0, BOXES[s.layout]) : []);
function boxRects(shot, pip) {
  if (shot.layout === 'split') return [[0, 0, 50, 100, 'cover'], [50, 0, 50, 100, 'cover']];
  if (shot.layout === 'quad') return [[0, 0, 50, 50], [50, 0, 50, 50], [0, 50, 50, 50], [50, 50, 50, 50]];
  if (shot.layout === 'pip') {
    const s = pip.size;
    const x = pip.pos[1] === 'l' ? 2.5 : 97.5 - s;
    const y = pip.pos[0] === 't' ? 2.5 : 97.5 - s;
    return [[0, 0, 100, 100], [x, y, s, s, 'cover', true]];
  }
  return [[0, 0, 100, 100]];
}

// ===== 화면 합성 (캔버스) =====
// 스위처 미리보기와 송출 화면이 같은 코드로 그려집니다.
function createMixer(canvas, { audio = false, assetUrl = null, width = 1920, height = 1080 } = {}) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const W = width, H = height;
  const videos = new Map();   // slot -> { el, stream }
  const assets = new Map();   // id -> { el, ready }
  const live = new Map();     // 자막 id -> { data, born, gone }
  const stingerIds = new Set();
  let cur = { layout: 'full', slots: [null, null, null, null] };
  let next = null, tType = 'cut', tStart = 0, tDur = 0, swapAt = 0;
  let pip = { pos: 'br', size: 30 }, fx = {}, overlays = [];
  let ftb = false, ftbTween = null, stinger = null;

  // ----- 소리 -----
  let actx = null, out = null;
  const sounds = new Map(); // slot -> { el, node, gain }
  if (audio) {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    out = actx.createMediaStreamDestination();
  }
  let audioModes = {};
  function mix(duration = 0) {
    if (!audio) return;
    const main = cur.slots[0];
    const now = actx.currentTime, end = now + duration / 1000;
    for (const [slot, s] of sounds) {
      const mode = audioModes[slot];
      const target = !ftb && (mode === 'on' || (!mode && slot === main)) ? 1 : 0;
      s.gain.gain.cancelScheduledValues(now);
      s.gain.gain.setValueAtTime(s.gain.gain.value, now);
      s.gain.gain.linearRampToValueAtTime(target, Math.max(end, now + 0.02));
    }
  }

  // ----- 그리기 도구 -----
  const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
  const F = (size, weight = 400) => `${weight} ${Math.round(size)}px "Malgun Gothic","Apple SD Gothic Neo","Noto Sans KR",system-ui,sans-serif`;
  const tw = (s, font) => { ctx.font = font; return ctx.measureText(s || '').width; };
  const box = (x, y, w, h, fill) => { ctx.fillStyle = fill; ctx.fillRect(x, y, w, h); };
  function text(s, x, y, font, color, align = 'left') {
    ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = 'middle';
    ctx.fillText(s || '', x, y);
  }
  function fit(vw, vh, x, y, w, h, mode) {
    const k = mode === 'cover' ? Math.max(w / vw, h / vh) : Math.min(w / vw, h / vh);
    const dw = vw * k, dh = vh * k;
    return [x + (w - dw) / 2, y + (h - dh) / 2, dw, dh];
  }
  const frameOf = (el) => (el ? el.videoWidth || el.naturalWidth || 0 : 0);

  function drawShot(shot) {
    if (!shot) return;
    boxRects(shot, pip).forEach(([rx, ry, rw, rh, mode, framed], i) => {
      const x = (rx / 100) * W, y = (ry / 100) * H, w = (rw / 100) * W, h = (rh / 100) * H;
      const item = videos.get(shot.slots[i]);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      ctx.fillStyle = '#000';
      ctx.fillRect(x, y, w, h);
      if (item && frameOf(item.el)) {
        const [dx, dy, dw, dh] = fit(item.el.videoWidth, item.el.videoHeight, x, y, w, h, mode || 'contain');
        try { ctx.drawImage(item.el, dx, dy, dw, dh); } catch {}
      }
      ctx.restore();
      if (framed) {
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = W * 0.003;
        ctx.strokeRect(x, y, w, h);
      }
    });
  }

  function drawTransition(now) {
    if (!next) return drawShot(cur);
    const p = tDur > 0 ? Math.min(1, (now - tStart) / tDur) : 1, e = ease(p);
    if (tType === 'dip' || tType === 'flash') {
      drawShot(p < 0.5 ? cur : next);
      ctx.globalAlpha = p < 0.5 ? p * 2 : (1 - p) * 2;
      box(0, 0, W, H, tType === 'flash' ? '#fff' : '#000');
      ctx.globalAlpha = 1;
    } else if (tType === 'wipe' || tType === 'wipedown' || tType === 'circle') {
      drawShot(cur);
      ctx.save();
      ctx.beginPath();
      if (tType === 'wipe') ctx.rect(0, 0, W * e, H);
      else if (tType === 'wipedown') ctx.rect(0, 0, W, H * e);
      else ctx.arc(W / 2, H / 2, e * Math.hypot(W, H) * 0.55, 0, 7);
      ctx.clip();
      drawShot(next);
      ctx.restore();
    } else if (tType === 'slide') {
      drawShot(cur);
      ctx.save();
      ctx.translate(W * (1 - e), 0);
      drawShot(next);
      ctx.restore();
    } else if (tType === 'zoom' || tType === 'blur') {
      drawShot(cur);
      ctx.save();
      ctx.globalAlpha = e;
      if (tType === 'zoom') {
        const k = 1 + (1 - e) * 0.6;
        ctx.translate(W / 2, H / 2);
        ctx.scale(k, k);
        ctx.translate(-W / 2, -H / 2);
      } else ctx.filter = `blur(${(1 - e) * W * 0.02}px)`;
      drawShot(next);
      ctx.restore();
    } else { // fade, stinger 등
      drawShot(cur);
      ctx.globalAlpha = tType === 'stinger' ? 0 : e;
      drawShot(next);
      ctx.globalAlpha = 1;
    }
    if (p >= 1 && tType !== 'stinger') { cur = next; next = null; }
  }

  // ----- 자막 · 타이틀 -----
  function media(id, isVideo) {
    if (!assetUrl || !id) return null;
    let a = assets.get(id);
    if (!a) {
      a = { el: null };
      assets.set(id, a);
      assetUrl(id).then((url) => {
        if (isVideo) {
          const v = document.createElement('video');
          v.src = url;
          v.muted = v.playsInline = true;
          v.loop = !stingerIds.has(id);
          if (v.loop) { v.autoplay = true; v.play().catch(() => {}); }
          a.el = v;
        } else {
          const img = new Image();
          img.src = url;
          img.decode().then(() => { a.el = img; }).catch(() => { a.el = img; });
        }
      }).catch(() => assets.delete(id));
    }
    return a.el;
  }

  function drawOverlay(o, alpha, now) {
    ctx.save();
    ctx.globalAlpha = alpha;
    const color = o.color || '#c8252c';
    if (o.type === 'lower') {
      ctx.translate(-(1 - alpha) * W * 0.04, 0);
      const nameF = F(W * 0.030, 700), subF = F(W * 0.017);
      const padX = W * 0.020, nameH = W * 0.050, subH = W * 0.030, bar = W * 0.007;
      const hasSub = !!o.line2, totalH = nameH + (hasSub ? subH : 0);
      const x = W * 0.05, y = H * 0.91 - totalH;
      box(x, y, bar, totalH, color);
      box(x + bar, y, tw(o.line1, nameF) + padX * 2, nameH, 'rgba(17,17,17,0.93)');
      text(o.line1, x + bar + padX, y + nameH / 2, nameF, '#fff');
      if (hasSub) {
        box(x + bar, y + nameH, tw(o.line2, subF) + padX * 2, subH, '#eeeeee');
        text(o.line2, x + bar + padX, y + nameH + subH / 2, subF, '#111');
      }
    } else if (o.type === 'bug') {
      const f = F(W * 0.018, 800), padX = W * 0.014, h = W * 0.034;
      const w = tw(o.line1, f) + padX * 2, x = W * 0.975 - w, y = H * 0.04;
      box(x, y, w, h, color);
      text(o.line1, x + padX, y + h / 2, f, '#fff');
    } else if (o.type === 'ticker') {
      const h = W * 0.042, y = H - h, f = F(W * 0.020, 800), tf = F(W * 0.020), padX = W * 0.016;
      box(0, y, W, h, 'rgba(17,17,17,0.93)');
      const tag = o.line2 || 'NEWS', tagW = tw(tag, f) + padX * 2;
      box(0, y, tagW, h, color);
      text(tag, padX, y + h / 2, f, '#fff');
      const laneW = W - tagW, txtW = tw(o.line1, tf), total = txtW + laneW;
      const off = ((now / 1000) * W * 0.09) % total;
      ctx.save();
      ctx.beginPath();
      ctx.rect(tagW, y, laneW, h);
      ctx.clip();
      text(o.line1, tagW + laneW - off, y + h / 2, tf, '#fff');
      ctx.restore();
    } else if (o.type === 'score') {
      const f = F(W * 0.022, 700), h = W * 0.036, padX = W * 0.014;
      let x = W * 0.025;
      const y = H * 0.04;
      for (const [s, kind] of [[o.line1, 't'], [String(o.score1 ?? 0), 'n'], [String(o.score2 ?? 0), 'n'], [o.line2, 't']]) {
        const w = kind === 'n' ? Math.max(W * 0.042, tw(s, f) + padX * 2) : tw(s, f) + padX * 2;
        if (kind === 't') {
          box(x, y, w, h, 'rgba(17,17,17,0.93)');
          box(x, y + h - W * 0.004, w, W * 0.004, color);
          text(s, x + w / 2, y + h / 2, f, '#fff', 'center');
        } else {
          box(x, y, w, h, '#eeeeee');
          text(s, x + w / 2, y + h / 2, f, '#111', 'center');
          box(x + w - W * 0.0008, y, W * 0.0008, h, '#999');
        }
        x += w;
      }
    } else if (o.type === 'card') {
      box(0, 0, W, H, 'rgba(16,16,16,0.93)');
      const f = F(W * 0.060, 800), w = tw(o.line1, f);
      text(o.line1, W / 2, H * 0.44, f, '#fff', 'center');
      box(W / 2 - w / 2 - W * 0.02, H * 0.44 + W * 0.042, w + W * 0.04, W * 0.005, color);
      if (o.line2) text(o.line2, W / 2, H * 0.57, F(W * 0.026), '#cccccc', 'center');
    } else if (o.type === 'clock' || o.type === 'countdown') {
      let value;
      if (o.type === 'clock') value = new Date().toTimeString().slice(0, 8);
      else {
        const left = Math.max(0, Math.ceil(((o.endsAt || 0) - Date.now()) / 1000));
        value = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
      }
      const f = F(W * 0.030, 700), sf = F(W * 0.014), padX = W * 0.014;
      const w = Math.max(tw(value, f), tw(o.line1, sf)) + padX * 2;
      const h = W * (o.line1 ? 0.058 : 0.042);
      const x = o.type === 'countdown' ? W / 2 - w / 2 : W * 0.975 - w;
      const y = o.type === 'countdown' ? H * 0.04 : H * 0.91 - h;
      box(x, y, w, h, 'rgba(17,17,17,0.93)');
      box(x, y, w, W * 0.004, color);
      if (o.line1) text(o.line1, x + w / 2, y + h * 0.3, sf, '#cccccc', 'center');
      text(value, x + w / 2, y + h * (o.line1 ? 0.68 : 0.5), f, '#fff', 'center');
    } else if (o.type === 'image' || o.type === 'video') {
      const el = media(o.asset, o.type === 'video');
      if (el && frameOf(el)) {
        const vw = el.videoWidth || el.naturalWidth, vh = el.videoHeight || el.naturalHeight;
        const [dx, dy, dw, dh] = fit(vw, vh, 0, 0, W, H, 'contain');
        try { ctx.drawImage(el, dx, dy, dw, dh); } catch {}
      }
    }
    ctx.restore();
  }

  function drawOverlays(now) {
    for (const [id, item] of [...live]) {
      let alpha = 1;
      if (item.gone) {
        alpha = 1 - Math.min(1, (now - item.gone) / 300);
        if (alpha <= 0) { live.delete(id); continue; }
      } else alpha = Math.min(1, (now - item.born) / 350);
      drawOverlay(item.data, alpha, now);
    }
  }

  // ----- 그리는 순서 -----
  function frame(now) {
    requestAnimationFrame(frame);
    if (stinger && stinger.el && now >= stinger.swapAt && next) { cur = next; next = null; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.filter = 'none';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);

    ctx.save();
    const filters = `${fx.gray ? 'grayscale(1) ' : ''}${fx.blur ? `blur(${W * 0.008}px)` : ''}`.trim();
    if (filters) ctx.filter = filters;
    if (fx.punch || fx.mirror) {
      ctx.translate(W / 2, H / 2);
      ctx.scale((fx.punch ? 1.35 : 1) * (fx.mirror ? -1 : 1), fx.punch ? 1.35 : 1);
      ctx.translate(-W / 2, -H / 2);
    }
    drawTransition(now);
    ctx.restore();

    if (stinger && stinger.el && !stinger.el.ended && frameOf(stinger.el)) {
      const [dx, dy, dw, dh] = fit(stinger.el.videoWidth, stinger.el.videoHeight, 0, 0, W, H, 'cover');
      try { ctx.drawImage(stinger.el, dx, dy, dw, dh); } catch {}
    } else if (stinger && (!stinger.el || stinger.el.ended)) stinger = null;

    drawOverlays(now);

    if (ftbTween) {
      const p = Math.min(1, (now - ftbTween.start) / ftbTween.dur);
      const a = ftbTween.from + (ftbTween.to - ftbTween.from) * p;
      if (a > 0) { ctx.globalAlpha = a; box(0, 0, W, H, '#000'); ctx.globalAlpha = 1; }
      if (p >= 1) ftbTween = ftbTween.to > 0 ? { ...ftbTween, from: 1, dur: 1 } : null;
    }
  }
  requestAnimationFrame(frame);

  return {
    canvas,
    getAudioTrack: () => (out ? out.stream.getAudioTracks()[0] : null),
    resume: () => actx?.resume(),
    set(slot, stream) {
      let item = videos.get(slot);
      if (!item) {
        const el = document.createElement('video');
        el.autoplay = el.playsInline = el.muted = true;
        item = { el };
        videos.set(slot, item);
      }
      if (item.el.srcObject !== stream) { item.el.srcObject = stream; item.el.play().catch(() => {}); }
      if (audio && stream.getAudioTracks().length && !sounds.has(slot)) {
        const el = new Audio();
        el.srcObject = stream;
        el.muted = true;
        el.play().catch(() => {});
        const node = actx.createMediaStreamSource(stream), gain = actx.createGain();
        gain.gain.value = 0;
        node.connect(gain);
        gain.connect(actx.destination);
        gain.connect(out);
        sounds.set(slot, { el, node, gain });
        mix(200);
      }
    },
    remove(slot) {
      videos.get(slot)?.el.removeAttribute('src');
      videos.delete(slot);
      const s = sounds.get(slot);
      if (s) { s.gain.disconnect(); s.node.disconnect(); s.el.srcObject = null; sounds.delete(slot); }
    },
    take(shot, type = 'cut', duration = 800, stingerInfo = null) {
      const target = structuredClone(shot);
      if (JSON.stringify(target) === JSON.stringify(next || cur)) return;
      if (next) cur = next; // 전환 도중 또 누르면 바로 넘김
      next = target;
      tType = type;
      tStart = performance.now();
      tDur = type === 'cut' ? 0 : duration;
      if (type === 'cut') { cur = next; next = null; }
      if (type === 'stinger') {
        const el = stingerInfo && assetUrl ? media(stingerInfo.asset, true) : null;
        if (el && el.play && frameOf(el)) {
          stinger = { el, swapAt: performance.now() + (stingerInfo.cut || 500) };
          el.currentTime = 0;
          el.play().catch(() => {});
        } else { // 파일이 아직 준비 안 됐으면 FADE로
          tType = 'fade';
          tDur = duration;
          stinger = null;
        }
      }
      mix(tDur);
    },
    apply(state) {
      pip = state.pip || pip;
      fx = state.fx || {};
      audioModes = state.audio || {};
      overlays = state.overlays || [];
      const ids = new Set(overlays.map((o) => o.id));
      const now = performance.now();
      for (const [id, item] of live) if (!ids.has(id) && !item.gone) item.gone = now;
      for (const o of overlays) {
        const item = live.get(o.id);
        if (item) { item.data = o; item.gone = null; }
        else live.set(o.id, { data: o, born: now });
        if (o.asset) media(o.asset);
      }
      if (state.stinger) { stingerIds.add(state.stinger.asset); media(state.stinger.asset, true); }
      if (!!state.ftb !== ftb) {
        ftb = !!state.ftb;
        ftbTween = { from: ftb ? 0 : 1, to: ftb ? 1 : 0, start: now, dur: state.duration || 800 };
      }
      mix(150);
    },
  };
}
