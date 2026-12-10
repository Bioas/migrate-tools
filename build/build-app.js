#!/usr/bin/env node
'use strict';
/*
 * แพ็กโปรแกรม (Electron) เป็นโฟลเดอร์พร้อมรัน — dist/app/NipaOpsConsole.exe + resources/app.asar
 *   npm run build:app
 * โฟลเดอร์นี้คือสิ่งที่ตัวติดตั้ง (build/build-installer.js) บีบเป็น payload ลงไปในเครื่องผู้ใช้
 * ต้องรัน `cd node_modules/electron && node install.js` หนึ่งครั้งก่อน ถ้า npm บล็อก install script (ดาวน์โหลด Electron)
 */
const path = require('path');
const fs = require('fs');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'app');

// path ที่ไม่เอาเข้าโปรแกรม (ขึ้นต้นด้วย / นับจากโฟลเดอร์โปรเจกต์)
const IGNORE = [
  /^\/(dist|data|build|screenshots|\.git|\.freebuff|\.cloud-attachments)(\/|$)/,
  /^\/\.(env|gitignore|gitattributes)/, /^\/\.tmp-/, /\.log$/,
  /^\/(README\.md|package-lock\.json)$/,
  /^\/scripts\/(check-frontend|frontend-scope)\.js$/,
];

async function main() {
  const { packager } = await import('@electron/packager');
  fs.rmSync(OUT, { recursive: true, force: true });
  const [dir] = await packager({
    dir: ROOT,
    out: path.join(ROOT, 'dist', '.pkg'),
    name: 'Nipa Ops Console',
    executableName: 'NipaOpsConsole',
    platform: 'win32',
    arch: 'x64',
    icon: path.join(ROOT, 'public', 'app-icon.ico'),
    appVersion: pkg.version,
    asar: true,
    prune: true,
    overwrite: true,
    ignore: IGNORE,
    win32metadata: {
      CompanyName: '',
      FileDescription: 'Nipa Ops Console',
      ProductName: 'Nipa Ops Console',
      InternalName: 'NipaOpsConsole',
      OriginalFilename: 'NipaOpsConsole.exe',
    },
  });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.renameSync(dir, OUT);
  fs.rmSync(path.join(ROOT, 'dist', '.pkg'), { recursive: true, force: true });
  const size = (function total(d) {
    return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? total(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  }(OUT));
  console.log(`เสร็จ: ${path.relative(ROOT, OUT)} (${(size / 1048576).toFixed(0)} MB) — ${pkg.version}`);
}

main().catch((e) => {
  console.error(`[ERROR] ${e.message}`);
  process.exitCode = 1;
});
