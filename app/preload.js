const { contextBridge, ipcRenderer } = require('electron');
const q = new URLSearchParams(location.search);

// 진행자 화면
contextBridge.exposeInMainWorld('desktop', {
  getPassword: () => ipcRenderer.invoke('password'),
  onAction: (fn) => ipcRenderer.on('action', (_e, action) => fn(action)),
  openSettings: (message) => ipcRenderer.send('open-settings', message),
  openShare: () => ipcRenderer.send('open-share'),
  setupInfo: () => ipcRenderer.invoke('setup-info'),
  save: (data) => ipcRenderer.invoke('save', data),
  stream: {
    settings: () => ipcRenderer.invoke('stream-settings'),
    encoders: () => ipcRenderer.invoke('stream-encoders'),
    toggle: (cfg) => ipcRenderer.invoke('stream-toggle', cfg),
    onState: (fn) => ipcRenderer.on('cast-state', (_e, s) => fn(s)),
    // 방송 화면이 스스로 녹화해 보냅니다
    started: (mime) => ipcRenderer.send('cast-started', mime),
    chunk: (buf) => ipcRenderer.send('cast-chunk', buf),
    error: (text) => ipcRenderer.send('cast-error', text),
    rec: q.get('rec') ? { w: Number(q.get('w')) || 1920, h: Number(q.get('h')) || 1080, fps: Number(q.get('fps')) || 30, kbps: Number(q.get('kbps')) || 4500 } : null,
  },
});

// 참가자 화면
contextBridge.exposeInMainWorld('guest', {
  requestControl: (who) => ipcRenderer.invoke('request-control', who),
  endControl: () => ipcRenderer.send('end-control'),
  input: (data) => ipcRenderer.send('input', data),
  onRevoke: (fn) => ipcRenderer.on('control-revoked', () => fn()),
});
