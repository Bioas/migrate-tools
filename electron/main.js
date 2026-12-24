'use strict';
/*
 * ตัวโปรแกรม (Electron) — เปิดหน้าต่างของตัวเอง ไม่ใช้เบราว์เซอร์
 *   รัน server (server.js) ในโปรเซสนี้บน 127.0.0.1 แล้วโหลดหน้าเว็บเข้าหน้าต่าง
 *   เปิดได้จากหน้าต่างนี้เท่านั้น (lib/app-only.js — ticket → cookie ใน session ของ Electron)
 *   ปิดหน้าต่างแล้ว server ปิดตามเอง (รอจนงานติดตั้งที่ค้างอยู่เสร็จ) — ดู /api/presence ใน server.js
 *
 *   npm run app    เปิดตอนพัฒนา (electron .)
 *
 * โหมดติดตั้ง: --installer / --uninstall (electron/installer.js) — ไม่เปิด server, ไม่ใช้ single-instance lock
 */
const path = require('path');
const http = require('http');
const net = require('net');

// ตั้งก่อน require server / lib/app-only (อ่านค่าตอนโหลด)
process.env.NIPA_APP_ONLY = '1';
process.env.NIPA_EXIT_ON_CLOSE = '1';
process.env.HOST = '127.0.0.1';

const { app, BrowserWindow, Menu, dialog, ipcMain, shell } = require('electron');
const { APP_NAME, DATA_DIR } = require('../lib/runtime');
const { requestTicket } = require('../lib/app-only');

const argv = process.argv.slice(1);
const flag = (name) => argv.includes(`--${name}`);
const value = (name) => (argv.find((a) => a.startsWith(`--${name}=`)) || '').slice(name.length + 3);
const setupMode = flag('uninstall') ? 'uninstall' : flag('installer') ? 'install' : null;

if (!setupMode) {
  app.setPath('userData', path.join(DATA_DIR, 'electron'));
  app.setName(APP_NAME);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let win = null;
let base = '';

/** port ว่างตัวแรกตั้งแต่ start (PORT ใน env ถ้ามี) */
function freePort(start) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(freePort(start + 1)));
    s.listen(start, '127.0.0.1', () => s.close(() => resolve(start)));
  });
}

function ping() {
  return new Promise((resolve) => {
    http.get(`${base}api/ping`, { timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); })
      .on('error', () => resolve(false)).on('timeout', function onTimeout() { this.destroy(); });
  });
}

async function startServer() {
  const port = await freePort(Number(process.env.PORT) || 3000);
  process.env.PORT = String(port);
  base = `http://127.0.0.1:${port}/`;
  require('../server.js');
  for (let i = 0; i < 100; i++) { // รอสูงสุด ~20 วินาที
    if (await ping()) return;
    await sleep(200);
  }
  throw new Error('เปิด server ในโปรแกรมไม่สำเร็จ');
}

async function openWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640, show: false, title: APP_NAME,
    // macOS ใช้ไอคอนจาก .app (.icns) — ตั้ง icon ที่นี่ไม่มีผล
    ...(process.platform === 'darwin' ? {} : { icon: path.join(__dirname, '..', 'public', 'app-icon.ico') }),
    backgroundColor: '#d5d9e2',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 19 } } : { frame: false }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });
  const tellMaximized = (max) => { if (win && !win.isDestroyed()) win.webContents.send('app:win-maximized', max); };
  win.on('maximize', () => tellMaximized(true));
  win.on('unmaximize', () => tellMaximized(false));

  // หน้าต่างนี้แสดงได้เฉพาะหน้าของโปรแกรม — ลิงก์ภายนอกเปิดใน browser ปกติ
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(base)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F5' || ((input.control || input.meta) && input.key.toLowerCase() === 'r'))) {
      e.preventDefault();
      win.webContents.reload();
    }
  });

  const ticket = await requestTicket(base);
  await win.loadURL(ticket ? `${base}?ticket=${ticket}` : base);
}

ipcMain.on('app:reload', () => win && win.webContents.reload());
// ปุ่มหน้าต่างจากหน้าเว็บ — รับเฉพาะคำสั่งในรายการ และเฉพาะจากหน้าต่างหลัก
ipcMain.on('app:win', (e, action) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  if (action === 'minimize') win.minimize();
  else if (action === 'toggle-maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (action === 'close') win.close();
});
ipcMain.handle('app:win-maximized', (e) => Boolean(win && !win.isDestroyed() && e.sender === win.webContents && win.isMaximized()));

if (setupMode) {
  require('./installer').start(setupMode, { silent: flag('silent'), launch: flag('launch'), update: flag('update'), dir: value('dir'), log: value('log') });
} else if (!app.requestSingleInstanceLock()) {
  app.quit(); // เปิดอยู่แล้ว — instance แรกจะเด้งหน้าต่างขึ้นมาเอง (second-instance)
} else {
  let ready = null;
  app.on('second-instance', () => ready && ready.then(openWindow));
  // server ปิดตัวเองด้วย process.exit เมื่อไม่มีหน้าต่าง/งานค้าง — ห้ามให้ Electron ปิดก่อนตอนปิดหน้าต่าง (งานติดตั้งอาจยังวิ่งอยู่)
  app.on('window-all-closed', () => {});
  app.on('activate', () => ready && ready.then(openWindow));
  app.whenReady().then(() => {
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'View', submenu: [{ label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => win && win.webContents.reload() }, { role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]) : null);
    ready = startServer();
    return ready.then(openWindow);
  }).catch((e) => {
    dialog.showErrorBox(APP_NAME, e.message);
    process.exit(1);
  });
}
