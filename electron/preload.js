'use strict';
// สะพานเล็ก ๆ ระหว่างหน้าเว็บกับหน้าต่าง Electron — หน้าเว็บเช็ก window.appShell ว่าอยู่ในโปรแกรมหรือไม่
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appShell', {
  platform: process.platform, // 'win32' | 'darwin' — macOS ใช้ปุ่มจราจรของระบบ ไม่วาดปุ่มย่อ/ขยาย/ปิดเอง
  reload: () => ipcRenderer.send('app:reload'),
  // ปุ่มย่อ / ขยาย / ปิดวาดโดยหน้าเว็บ (หน้าต่างไม่มีกรอบ) — ส่งได้เฉพาะคำสั่งสามอย่างนี้
  win: {
    minimize: () => ipcRenderer.send('app:win', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('app:win', 'toggle-maximize'),
    close: () => ipcRenderer.send('app:win', 'close'),
    isMaximized: () => ipcRenderer.invoke('app:win-maximized'),
    onMaximized: (cb) => ipcRenderer.on('app:win-maximized', (_e, max) => cb(Boolean(max))),
  },
});
