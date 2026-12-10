#!/usr/bin/env node
'use strict';
/*
 * เปิดโปรแกรม — ตัวที่รันเมื่อกด shortcut / npm run app / ดับเบิลคลิก NipaOpsConsole.exe
 *   start server เบื้องหลังถ้ายังไม่รัน (log: server.log ในโฟลเดอร์ข้อมูล) แล้วเปิดหน้าเว็บเป็นหน้าต่างโปรแกรม
 *   ปิดครบทุกหน้าต่างแล้ว server ปิดตามเอง — ดู /api/presence ใน server.js
 *
 *   node launcher.js          เปิดโปรแกรม
 *   node launcher.js --serve  รัน server (launcher spawn ตัวเองด้วย argument นี้ — ใน .exe ไม่มี server.js แยก)
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { APP_NAME, IS_SEA, DATA_DIR } = require('./lib/runtime');

const LOG_FILE = path.join(DATA_DIR, 'server.log');
const LOG_MAX = 5 * 1024 * 1024;
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const local = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
const URL_BASE = `http://${local.includes(':') ? `[${local}]` : local}:${PORT}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 'ours' = server ของโปรแกรมนี้ · 'other' = โปรแกรมอื่นใช้ port อยู่ · 'down' = ยังไม่มี server */
function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${URL_BASE}api/ping`, { timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 4096) body += c; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).app === 'zabbix-remote-installer' ? 'ours' : 'other');
        } catch {
          resolve('other');
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve(e.code === 'ECONNREFUSED' ? 'down' : 'other'));
  });
}

async function startServer() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    if (fs.statSync(LOG_FILE).size > LOG_MAX) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch { /* ยังไม่มี log */ }
  const log = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(log, `\n=== start ${new Date().toISOString()} ===\n`);
  // detached + windowsHide: server ไม่มีหน้าต่าง console และไม่ปิดตาม launcher · NIPA_EXIT_ON_CLOSE: ปิดเมื่อปิดหน้าต่าง
  const child = spawn(process.execPath, IS_SEA ? ['--serve'] : [__filename, '--serve'], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, NIPA_EXIT_ON_CLOSE: '1' },
  });
  fs.closeSync(log);
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.unref();

  for (let i = 0; i < 100 && !exited; i++) { // รอสูงสุด ~20 วินาที
    await sleep(200);
    if ((await ping()) === 'ours') return;
  }
  const tail = fs.readFileSync(LOG_FILE, 'utf8').trimEnd().split(/\r?\n/).slice(-8).join('\n');
  throw new Error(`เปิด server ไม่สำเร็จ — ดู log ที่ ${LOG_FILE}\n\n${tail}`);
}

/** หน้าต่างโปรแกรม = Edge / Chrome โหมด --app (ไม่มีแถบ URL) · ไม่มีทั้งคู่ใช้ browser ปกติ */
function openWindow() {
  const bases = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const browser = ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']
    .flatMap((exe) => bases.map((base) => path.join(base, exe)))
    .find((p) => fs.existsSync(p));
  const [cmd, argv] = browser ? [browser, [`--app=${URL_BASE}`, '--window-size=1440,900']]
    : process.platform === 'win32' ? ['explorer.exe', [URL_BASE]]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', [URL_BASE]];
  spawn(cmd, argv, { detached: true, stdio: 'ignore' }).unref();
}

// .exe และ shortcut ไม่มี console ให้เห็น — แจ้ง error เป็น message box (ส่งข้อความผ่าน env เลี่ยงปัญหา quote)
function showError(msg) {
  console.error(`[ERROR] ${msg}`);
  if (process.platform !== 'win32') return;
  spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:NIPA_MSG, $env:NIPA_TITLE, 'OK', 'Error')"],
  { windowsHide: true, env: { ...process.env, NIPA_MSG: msg, NIPA_TITLE: APP_NAME } });
}

async function main() {
  const state = await ping();
  if (state === 'other') throw new Error(`port ${PORT} ถูกโปรแกรมอื่นใช้อยู่ — ปิดโปรแกรมนั้น หรือตั้ง PORT เป็นค่าอื่นแล้วเปิดใหม่`);
  if (state === 'down') await startServer();
  console.log(`${APP_NAME}: ${URL_BASE}`);
  openWindow();
}

if (process.argv.includes('--serve')) {
  require('./server.js');
} else {
  main().catch((e) => {
    showError(e.message);
    process.exitCode = 1;
  });
}
