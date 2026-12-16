'use strict';
const { app, BrowserWindow, ipcMain, globalShortcut, safeStorage, session, dialog, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const DEFAULT_SERVER = 'https://screen-switcher.onrender.com';
const SETUP_URL = pathToFileURL(path.join(__dirname, 'setup.html')).href;
let win, config = { server: DEFAULT_SERVER, password: '' }, configured = false, notice = '';

const configFile = () => path.join(app.getPath('userData'), 'config.json');

async function loadConfig() {
  try {
    const saved = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    config.server = saved.server || DEFAULT_SERVER;
    configured = true;
    if (saved.password) { // Windows 계정으로 암호화해 저장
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
  fs.writeFileSync(configFile(), JSON.stringify({ server: config.server, password }));
  configured = true;
}

function serverOrigin(text) {
  try {
    const url = new URL(String(text).trim());
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || (local && url.protocol === 'http:') ? url.origin : null;
  } catch { return null; }
}

const openSwitcher = () => win.loadURL(`${config.server}/`).catch(() => openSetup('서버에 연결할 수 없습니다. 주소와 인터넷을 확인하세요.'));
function openSetup(message = '') {
  notice = message;
  win.loadURL(SETUP_URL);
}

// 보낸 화면 확인: 비밀번호는 내 서버 화면에만, 설정 변경은 설정 화면에서만
const fromServer = (e) => new URL(e.senderFrame.url).origin === config.server;
const fromSetup = (e) => e.senderFrame.url === SETUP_URL;

ipcMain.handle('password', (e) => (fromServer(e) ? config.password : ''));
ipcMain.handle('setup-info', (e) => (fromSetup(e) ? { server: config.server, hasPassword: !!config.password, notice } : null));
ipcMain.handle('save', async (e, data) => {
  if (!fromSetup(e)) return;
  const origin = serverOrigin(data?.server);
  if (!origin) return '주소는 https:// 로 시작해야 합니다.';
  config.server = origin;
  if (data.password) config.password = String(data.password);
  await saveConfig();
  openSwitcher();
});
ipcMain.on('open-settings', (e, message) => { if (fromServer(e)) openSetup(String(message || '')); });

function registerShortcuts() {
  const map = { Space: 'cut', Return: 'auto', B: 'ftb' };
  for (let i = 1; i <= 8; i++) { map[i] = `s${i}`; map[`F${i}`] = `t${i}`; }
  for (const [key, action] of Object.entries(map)) {
    globalShortcut.register(`Control+Alt+${key}`, () => win?.webContents.send('action', action));
  }
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    await loadConfig();
    Menu.setApplicationMenu(null);
    const allowed = ['clipboard-sanitized-write'];
    session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(allowed.includes(permission)));
    win = new BrowserWindow({
      width: 1400, height: 900, minWidth: 900, minHeight: 600, backgroundColor: '#161616', title: '스위처',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false,
        backgroundThrottling: false, // 최소화해도 계속 동작
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, url) => { if (serverOrigin(url) !== config.server) e.preventDefault(); });
    win.on('close', (e) => {
      if (process.env.SWITCHER_TEST) return;
      const answer = dialog.showMessageBoxSync(win, {
        type: 'question', buttons: ['취소', '종료'], defaultId: 0, cancelId: 0,
        message: '스위처를 종료할까요?', detail: '방송 중이라면 화면 전환을 할 수 없게 됩니다.',
      });
      if (answer !== 1) e.preventDefault();
    });
    registerShortcuts();
    if (configured) openSwitcher(); else openSetup();
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
}
