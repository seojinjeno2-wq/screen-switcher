'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, safeStorage, session, dialog, Menu, desktopCapturer, screen, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const DEFAULT_SERVER = 'https://screen-switcher.onrender.com';
const page = (name) => pathToFileURL(path.join(__dirname, name)).href;
const SETUP_URL = page('setup.html');

let win = null, config = { server: DEFAULT_SERVER, password: '', role: '', stream: {} };
let configured = false, notice = '';

const configFile = () => path.join(app.getPath('userData'), 'config.json');
const ffmpegPath = () => {
  const packed = path.join(process.resourcesPath || '', 'ffmpeg.exe');
  if (fs.existsSync(packed)) return packed;
  try { return require('ffmpeg-static'); } catch { return null; }
};

async function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    config.server = saved.server || DEFAULT_SERVER;
    config.role = saved.role || 'host';
    config.stream = saved.stream || {};
    configured = !!saved.server;
    if (saved.password) {
      const { result } = await safeStorage.decryptStringAsync(Buffer.from(saved.password, 'base64'));
      config.password = result;
    }
  } catch {}
}
async function saveConfig() {
  let password = '';
  if (config.password && (await safeStorage.isAsyncEncryptionAvailable())) {
    password = (await safeStorage.encryptStringAsync(config.password)).toString('base64');
  }
  fs.writeFileSync(configFile(), JSON.stringify({ server: config.server, role: config.role, stream: config.stream, password }));
  configured = true;
}
function serverOrigin(text) {
  try {
    const url = new URL(String(text).trim());
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || (local && url.protocol === 'http:') ? url.origin : null;
  } catch { return null; }
}

const isHost = () => config.role !== 'guest';
const mainUrl = () => `${config.server}/`;
const openMain = () => win.loadURL(mainUrl()).catch(() => openSetup('서버에 연결할 수 없습니다. 주소와 인터넷을 확인하세요.'));
let shareWin = null;
function openShareWindow() {
  if (shareWin && !shareWin.isDestroyed()) { shareWin.focus(); return; }
  shareWin = new BrowserWindow({
    width: 500, height: 600, minWidth: 400, minHeight: 500, backgroundColor: '#161616', title: '화면 공유',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  shareWin.loadURL(`${config.server}/share`);
  shareWin.on('closed', () => { shareWin = null; });
}
function openSetup(message = '') {
  notice = message;
  win.loadURL(SETUP_URL);
}
const fromServer = (e) => { try { return new URL(e.senderFrame.url).origin === config.server; } catch { return false; } };
const fromSetup = (e) => e.senderFrame.url === SETUP_URL;

// ================= 설정 =================
ipcMain.handle('password', (e) => (fromServer(e) && isHost() ? config.password : ''));
ipcMain.handle('setup-info', (e) => (fromSetup(e) ? { server: config.server, role: config.role || 'host', hasPassword: !!config.password, notice } : null));
ipcMain.handle('save', async (e, data) => {
  if (!fromSetup(e)) return;
  const origin = serverOrigin(data?.server);
  if (!origin) return '주소는 https:// 로 시작해야 합니다.';
  config.server = origin;
  config.role = data.role === 'guest' ? 'guest' : 'host';
  if (data.password) config.password = String(data.password);
  await saveConfig();
  registerShortcuts();
  openMain();
});
ipcMain.on('open-settings', (e, message) => { if (fromServer(e)) openSetup(String(message || '')); });
ipcMain.on('open-share', (e) => { if (fromServer(e)) openShareWindow(); });

// ================= 원격 조종 (참가자 모드) =================
let sharedDisplay = null, controlOn = false, bar = null, helper = null;
const VK = {
  Enter: 0x0d, Escape: 0x1b, Backspace: 0x08, Tab: 0x09, Space: 0x20, Delete: 0x2e, Insert: 0x2d,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22, CapsLock: 0x14,
  ShiftLeft: 0x10, ShiftRight: 0x10, ControlLeft: 0x11, ControlRight: 0x11,
  AltLeft: 0x12, AltRight: 0x12, MetaLeft: 0x5b, MetaRight: 0x5c,
  Minus: 0xbd, Equal: 0xbb, BracketLeft: 0xdb, BracketRight: 0xdd, Backslash: 0xdc,
  Semicolon: 0xba, Quote: 0xde, Comma: 0xbc, Period: 0xbe, Slash: 0xbf, Backquote: 0xc0,
};
for (let i = 0; i <= 9; i++) VK[`Digit${i}`] = 0x30 + i;
for (let i = 0; i < 26; i++) VK[`Key${String.fromCharCode(65 + i)}`] = 0x41 + i;
for (let i = 1; i <= 12; i++) VK[`F${i}`] = 0x6f + i;
for (let i = 0; i <= 9; i++) VK[`Numpad${i}`] = 0x60 + i;

function startHelper() {
  if (helper || process.platform !== 'win32') return;
  const script = path.join(process.resourcesPath || __dirname, 'input.ps1');
  const file = fs.existsSync(script) ? script : path.join(__dirname, 'input.ps1');
  helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true });
  helper.on('error', () => { helper = null; });
  helper.on('exit', () => { helper = null; });
}
const toHelper = (obj) => { try { helper?.stdin.write(JSON.stringify(obj) + '\n'); } catch {} };

function showBar(on) {
  if (!on) { bar?.destroy(); bar = null; return; }
  if (bar) return;
  const area = screen.getPrimaryDisplay().workArea;
  bar = new BrowserWindow({
    width: 420, height: 42, x: Math.round(area.x + area.width / 2 - 210), y: area.y + 8,
    frame: false, resizable: false, movable: true, alwaysOnTop: true, skipTaskbar: true,
    focusable: false, transparent: false, backgroundColor: '#c8252c',
  });
  bar.setAlwaysOnTop(true, 'screen-saver');
  bar.loadURL(page('bar.html'));
}
function endControl() {
  if (!controlOn) return;
  controlOn = false;
  showBar(false);
  helper?.stdin.end();
  helper = null;
  win?.webContents.send('control-revoked');
}
ipcMain.handle('request-control', async (e, who) => {
  if (!fromServer(e) || isHost()) return false;
  const answer = process.env.SWITCHER_TEST ? 1 : dialog.showMessageBoxSync(win, {
    type: 'warning', buttons: ['거부', '허용'], defaultId: 0, cancelId: 0, noLink: true,
    message: `${String(who || '진행자').slice(0, 20)}님이 내 컴퓨터를 조종하려 합니다.`,
    detail: '허용하면 상대가 내 마우스와 키보드를 움직일 수 있습니다.\n조종 중에는 빨간 표시줄이 보이고, Ctrl+Alt+Q 를 누르면 바로 중지됩니다.',
  });
  if (answer !== 1) return false;
  controlOn = true;
  startHelper();
  showBar(true);
  return true;
});
ipcMain.on('end-control', (e) => { if (fromServer(e)) endControl(); });
ipcMain.on('input', (e, data) => {
  if (!fromServer(e) || !controlOn || !data) return;
  if (process.env.SWITCHER_TEST) console.log('[input]', JSON.stringify(data).slice(0, 90), 'display=', sharedDisplay ? `${sharedDisplay.bounds.width}x${sharedDisplay.bounds.height}` : 'none');
  if (!helper) return;
  const b = sharedDisplay?.bounds;
  const px = (x, y) => (b ? { x: Math.round(b.x + x * b.width), y: Math.round(b.y + y * b.height) } : null);
  if (data.t === 'move' || data.t === 'down' || data.t === 'up' || data.t === 'dbl') {
    const p = px(data.x, data.y);
    if (p) toHelper({ t: 'move', ...p });
  }
  if (data.t === 'down') toHelper({ t: 'btn', b: data.b | 0, down: true });
  else if (data.t === 'up') toHelper({ t: 'btn', b: data.b | 0, down: false });
  else if (data.t === 'dbl') for (let i = 0; i < 2; i++) { toHelper({ t: 'btn', b: 0, down: true }); toHelper({ t: 'btn', b: 0, down: false }); }
  else if (data.t === 'wheel') toHelper({ t: 'wheel', d: Math.max(-360, Math.min(360, Math.round(-data.d))) });
  else if (data.t === 'key' && VK[data.code]) toHelper({ t: 'key', vk: VK[data.code], down: !!data.down });
  else if (data.t === 'text' && typeof data.s === 'string') toHelper({ t: 'text', s: data.s.slice(0, 500) });
});

// ================= 방송 (진행자 모드) =================
let ff = null, castWin = null, castOn = false, lastMime = '', fellBack = false, ffStart = 0;
const ENCODERS = [
  { id: 'auto', label: '자동 (가장 가벼운 방법)' },
  { id: 'h264_nvenc', label: 'NVIDIA 그래픽카드 (NVENC)' },
  { id: 'h264_qsv', label: 'Intel 내장그래픽 (QuickSync)' },
  { id: 'h264_amf', label: 'AMD 그래픽카드 (AMF)' },
  { id: 'libx264', label: 'CPU (x264)' },
];
let encoderList = null;
async function listEncoders() {
  if (encoderList) return encoderList;
  const bin = ffmpegPath();
  if (!bin) return (encoderList = [ENCODERS[0]]);
  const text = await new Promise((resolve) => {
    const p = spawn(bin, ['-hide_banner', '-encoders'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => resolve(out));
    p.on('error', () => resolve(''));
  });
  encoderList = ENCODERS.filter((e) => e.id === 'auto' || text.includes(e.id));
  return encoderList;
}
const castState = (text) => { if (win && !win.isDestroyed()) win.webContents.send('cast-state', { on: castOn, text }); };

function stopCast(text) {
  castOn = false;
  try { ff?.stdin.end(); } catch {}
  ff?.kill('SIGKILL');
  ff = null;
  if (castWin && !castWin.isDestroyed()) castWin.destroy();
  castWin = null;
  castState(text || '');
}

function startFfmpeg(cfg, mime) {
  const bin = ffmpegPath();
  if (!bin) return stopCast('ffmpeg을 찾을 수 없습니다.');
  const url = cfg.url.replace(/\/+$/, '') + '/' + cfg.key;
  const kbps = Math.max(500, Math.min(20000, cfg.bitrate | 0));
  const copy = /avc1|h264/.test(mime || '') && (cfg.encoder === 'auto' || cfg.encoder === 'copy');
  const video = copy ? ['-c:v', 'copy'] : [
    '-c:v', cfg.encoder === 'auto' ? 'libx264' : cfg.encoder,
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`,
    '-pix_fmt', 'yuv420p', '-g', String((cfg.fps || 30) * 2),
    ...(cfg.encoder === 'libx264' || cfg.encoder === 'auto' ? ['-preset', 'veryfast', '-tune', 'zerolatency'] : []),
    ...(cfg.encoder === 'h264_nvenc' ? ['-preset', 'p4', '-tune', 'll', '-rc', 'cbr'] : []),
    ...(cfg.encoder === 'h264_amf' ? ['-usage', 'lowlatency', '-rc', 'cbr'] : []),
    ...(cfg.encoder === 'h264_qsv' ? ['-low_power', '0'] : []),
  ];
  ff = spawn(bin, [
    '-hide_banner', '-loglevel', 'warning', '-thread_queue_size', '1024', '-i', 'pipe:0',
    ...video, '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
    '-max_muxing_queue_size', '1024', '-f', 'flv', url,
  ], { windowsHide: true });
  let last = '';
  ff.stderr.on('data', (d) => {
    last = String(d).trim().split('\n').pop().slice(0, 160);
    if (process.env.SWITCHER_TEST) console.log('[ffmpeg]', String(d).trim().slice(0, 300));
  });
  ff.on('error', () => stopCast('ffmpeg을 실행할 수 없습니다.'));
  ff.stdin.on('error', () => {});
  ffStart = Date.now();
  ff.on('close', (code) => {
    if (!castOn) return;
    const quick = Date.now() - ffStart < 8000;
    const gpu = ['h264_nvenc', 'h264_qsv', 'h264_amf'].includes(cfg.encoder);
    if (code && quick && gpu && !fellBack) { // 그래픽카드 인코딩이 안 되는 컴퓨터
      fellBack = true;
      ff = null;
      castState('그래픽카드 인코딩을 쓸 수 없어 CPU로 바꿉니다…');
      startFfmpeg({ ...cfg, encoder: 'libx264' }, lastMime);
      return;
    }
    stopCast(code ? `방송이 끊겼습니다: ${last || '서버 주소와 스트림 키를 확인하세요.'}` : '방송을 마쳤습니다.');
  });
  castState(`방송 중 · ${copy ? '브라우저 하드웨어 인코딩' : cfg.encoder}`);
}

ipcMain.handle('stream-settings', (e) => (fromServer(e) ? config.stream : {}));
ipcMain.handle('stream-encoders', (e) => (fromServer(e) ? listEncoders() : []));
ipcMain.handle('stream-toggle', async (e, cfg) => {
  if (!fromServer(e) || !isHost()) return;
  if (castOn || ff) return stopCast('방송을 멈췄습니다.');
  if (!cfg?.url || !cfg?.key) return castState('서버 주소와 스트림 키를 넣으세요.');
  config.stream = { url: cfg.url, key: cfg.key, size: cfg.size, fps: cfg.fps, bitrate: cfg.bitrate, encoder: cfg.encoder };
  await saveConfig();
  castOn = true;
  fellBack = false;
  castState('방송 준비 중…');
  const [w, h] = String(cfg.size || '1920x1080').split('x');
  const q = new URLSearchParams({
    room: cfg.room || '', key: cfg.outKey || '', rec: '1',
    fps: String(cfg.fps || 30), w, h, kbps: String(cfg.bitrate || 4500),
  });
  // 방송 화면은 실제로 보여야 그려집니다. 다른 창 뒤에 있어도 괜찮습니다.
  castWin = new BrowserWindow({
    width: 800, height: 450, show: true, backgroundColor: '#000000', title: '방송 화면 (닫지 마세요)',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  castWin.on('closed', () => { castWin = null; if (castOn) stopCast('방송 화면이 닫혔습니다.'); });
  castWin.loadURL(`${config.server}/program?${q}`).catch(() => stopCast('방송 화면을 열지 못했습니다.'));
});
ipcMain.on('cast-started', (e, mime) => {
  if (process.env.SWITCHER_TEST) console.log('[mime]', mime);
  if (e.sender === castWin?.webContents && castOn && !ff) { lastMime = mime; startFfmpeg(config.stream, mime); }
});
let chunks = 0;
ipcMain.on('cast-chunk', (e, buf) => {
  if (e.sender !== castWin?.webContents || !ff) return;
  if (process.env.SWITCHER_TEST && ++chunks % 25 === 1) console.log('[chunk]', chunks, buf.byteLength);
  try { ff.stdin.write(Buffer.from(buf)); } catch {}
});
ipcMain.on('cast-error', (e, text) => { if (e.sender === castWin?.webContents) stopCast(String(text).slice(0, 120)); });

// ================= 단축키 =================
function registerShortcuts() {
  globalShortcut.unregisterAll();
  if (isHost()) {
    const map = { Space: 'cut', Return: 'auto', B: 'ftb' };
    for (let i = 1; i <= 8; i++) { map[i] = `s${i}`; map[`F${i}`] = `t${i}`; }
    for (const [key, action] of Object.entries(map)) {
      globalShortcut.register(`Control+Alt+${key}`, () => win?.webContents.send('action', action));
    }
  } else {
    globalShortcut.register('Control+Alt+Q', endControl);
  }
}

// ================= 시작 =================
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport');

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    await loadConfig();
    Menu.setApplicationMenu(null);
    const ses = session.defaultSession;
    const allow = ['media', 'clipboard-sanitized-write', 'display-capture', 'fullscreen'];
    ses.setPermissionRequestHandler((wc, permission, done) => done(allow.includes(permission)));
    ses.setPermissionCheckHandler((wc, permission) => allow.includes(permission));
    // 화면 공유: 모니터만 고르게 해서 조종 좌표를 알 수 있게 합니다
    ses.setDisplayMediaRequestHandler(async (request, callback) => {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      if (!sources.length) return callback({});
      let picked = sources[0];
      if (sources.length > 1) {
        const answer = dialog.showMessageBoxSync(win, {
          type: 'question', buttons: [...sources.map((s, i) => `모니터 ${i + 1}`), '취소'],
          cancelId: sources.length, message: '어느 모니터를 공유할까요?',
        });
        if (answer >= sources.length) return callback({});
        picked = sources[answer];
      }
      sharedDisplay = screen.getAllDisplays().find((d) => String(d.id) === String(picked.display_id)) || screen.getPrimaryDisplay();
      callback({ video: picked, audio: 'loopback' });
    }, { useSystemPicker: false });

    win = new BrowserWindow({
      width: 1500, height: 940, minWidth: 900, minHeight: 600, backgroundColor: '#161616', title: '스위처',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
      },
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (url !== SETUP_URL && serverOrigin(url) !== config.server) e.preventDefault();
    });
    win.on('close', (e) => {
      if (process.env.SWITCHER_TEST || (!castOn && !controlOn && !isHost())) return;
      const answer = dialog.showMessageBoxSync(win, {
        type: 'question', buttons: ['취소', '종료'], defaultId: 0, cancelId: 0, noLink: true,
        message: castOn ? '방송 중입니다. 정말 종료할까요?' : '스위처를 종료할까요?',
        detail: '종료하면 화면 전환과 방송이 멈춥니다.',
      });
      if (answer !== 1) e.preventDefault();
    });
    win.on('closed', () => { win = null; endControl(); stopCast(); });
    sharedDisplay = screen.getPrimaryDisplay(); // 모니터를 고르기 전 기본값
    registerShortcuts();
    if (configured) openMain(); else openSetup();

    // 자동 업데이트
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-downloaded', (info) => {
      const answer = dialog.showMessageBoxSync(win, {
        type: 'info', buttons: ['지금 업데이트', '나중에'], defaultId: 0, cancelId: 1, noLink: true,
        message: `새 버전 (v${info.version})이 준비되었습니다.`,
        detail: '지금 업데이트하면 앱이 재시작됩니다.',
      });
      if (answer === 0) autoUpdater.quitAndInstall();
    });
    autoUpdater.checkForUpdates().catch(() => {});
  });
  app.on('will-quit', () => { globalShortcut.unregisterAll(); endControl(); stopCast(); });
  app.on('window-all-closed', () => app.quit());
}
