#!/usr/bin/env node
'use strict';
/*
 * สร้าง dist/NipaOpsConsole-Setup-<version>.exe (ตัวติดตั้งแบบ wizard) ด้วย Inno Setup 6
 *   npm run build:exe && npm run build:installer
 * หา ISCC.exe จาก PATH, %LOCALAPPDATA%\Programs, Program Files — หรือระบุด้วย --iscc <path>
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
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

if (!fs.existsSync(path.join(ROOT, 'dist', 'NipaOpsConsole.exe'))) {
  console.error('[ERROR] ไม่พบ dist/NipaOpsConsole.exe — รัน npm run build:exe ก่อน');
  process.exit(1);
}
try {
  execFileSync(findIscc(), [`/DAppVersion=${pkg.version}`, path.join(__dirname, 'installer.iss')], { stdio: 'inherit' });
} catch (e) {
  console.error(`[ERROR] ${e.code === 'ENOENT' ? 'ไม่พบ Inno Setup 6 — winget install JRSoftware.InnoSetup' : e.message}`);
  process.exit(1);
}
