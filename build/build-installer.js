#!/usr/bin/env node
'use strict';
/*
 * สร้าง dist/NipaOpsConsole-Setup-<version>.exe — Setup ไฟล์เดียว (หน้าการ์ดติดตั้งอยู่ใน electron/installer.js)
 *   npm run build:app && npm run build:installer
 *   1. tar โฟลเดอร์ dist/app เป็น dist/payload.tar (tar.exe ของ Windows — Inno บีบอัดทั้งก้อนอีกที)
 *   2. Inno Setup (build/installer.iss) ห่อ payload เป็น Setup.exe
 * หา ISCC.exe จาก %LOCALAPPDATA%\Programs, Program Files — หรือระบุด้วย --iscc <path>
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'dist', 'app');
const PAYLOAD = path.join(ROOT, 'dist', 'payload.tar');
const argv = process.argv.slice(2);

function findIscc() {
  if (argv.includes('--iscc')) return path.resolve(argv[argv.indexOf('--iscc') + 1]);
  const dirs = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean);
  for (const d of dirs) {
    const f = path.join(d, 'Inno Setup 6', 'ISCC.exe');
    if (fs.existsSync(f)) return f;
  }
  return 'ISCC.exe'; // ลองจาก PATH
}

if (!fs.existsSync(path.join(APP, 'NipaOpsConsole.exe'))) {
  console.error('[ERROR] ไม่พบ dist/app — รัน npm run build:app ก่อน');
  process.exit(1);
}
try {
  fs.rmSync(PAYLOAD, { force: true });
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-cf', PAYLOAD, '-C', APP, '.'], { stdio: 'inherit' });
  execFileSync(findIscc(), [`/DAppVersion=${pkg.version}`, path.join(__dirname, 'installer.iss')], { stdio: 'inherit' });
  fs.rmSync(PAYLOAD, { force: true });
} catch (e) {
  console.error(`[ERROR] ${e.code === 'ENOENT' ? 'ไม่พบ Inno Setup 6 — winget install JRSoftware.InnoSetup' : e.message}`);
  process.exit(1);
}
