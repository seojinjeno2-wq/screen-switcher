const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', {
  getPassword: () => ipcRenderer.invoke('password'),
  onAction: (fn) => ipcRenderer.on('action', (_e, action) => fn(action)),
  openSettings: (message) => ipcRenderer.send('open-settings', message),
  setupInfo: () => ipcRenderer.invoke('setup-info'),
  save: (data) => ipcRenderer.invoke('save', data),
});
