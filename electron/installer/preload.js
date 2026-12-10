'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('setup', {
  info: () => ipcRenderer.invoke('setup:info'),
  choose: () => ipcRenderer.invoke('setup:choose'),
  start: (opts) => ipcRenderer.invoke('setup:start', opts),
  launch: () => ipcRenderer.send('setup:launch'),
  close: () => ipcRenderer.send('setup:close'),
  onProgress: (cb) => ipcRenderer.on('setup:progress', (_e, p) => cb(p)),
});
