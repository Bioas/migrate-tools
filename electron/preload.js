'use strict';
// สะพานเล็ก ๆ ระหว่างหน้าเว็บกับหน้าต่าง Electron — หน้าเว็บเช็ก window.appShell ว่าอยู่ในโปรแกรมหรือไม่
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appShell', {
  reload: () => ipcRenderer.send('app:reload'),
  setTheme: (dark) => ipcRenderer.send('app:theme', Boolean(dark)),
});
