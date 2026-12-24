'use strict';
/*
 * ไฟล์โปรแกรม / ข้อมูลอยู่ที่ไหน — ขึ้นกับวิธีรัน
 *
 *   จาก source (npm start / npm run app):  อ่านไฟล์จากโฟลเดอร์โปรเจกต์ · ข้อมูลที่ data/ · .env ในโฟลเดอร์โปรเจกต์
 *   ติดตั้งแล้ว (Electron ที่แพ็กโดย build/build-app.js): โค้ดอยู่ใน resources/app.asar (อ่านผ่าน fs ได้เหมือนไฟล์ปกติ)
 *     Windows: ข้อมูลที่ %APPDATA%\Migration tools · .env วางข้าง .exe
 *     macOS:   ข้อมูลที่ ~/Library/Application Support/Migration tools · .env วางในโฟลเดอร์ข้อมูลนั้น (ใน .app แก้ไม่ได้/ถูกเขียนทับตอนอัปเดต)
 *     อื่น ๆ:   ข้อมูลที่ ~/.config/Migration tools (หรือ $XDG_CONFIG_HOME) · .env ในโฟลเดอร์ข้อมูล
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const APP_NAME = 'Migration tools';
const ROOT = path.join(__dirname, '..');

// Electron ที่แพ็กแล้ว (ไม่ใช่ `electron .` ตอนพัฒนา)
const IS_INSTALLED = Boolean(process.versions.electron) && !process.defaultApp;

/** โฟลเดอร์เก็บข้อมูลของผู้ใช้ตามธรรมเนียมของแต่ละระบบ */
function userDataRoot() {
  if (process.platform === 'win32') return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

const DATA_DIR = IS_INSTALLED ? path.join(userDataRoot(), APP_NAME) : path.join(ROOT, 'data');

// รุ่นก่อนเปลี่ยนชื่อเก็บข้อมูลไว้ที่ %APPDATA%\Nipa Ops Console — ย้ายมาครั้งเดียวตอนเปิดครั้งแรก ไม่ให้ค่าตั้งค่าหาย (มีเฉพาะ Windows)
if (IS_INSTALLED && process.platform === 'win32' && !fs.existsSync(DATA_DIR)) {
  const legacy = path.join(process.env.APPDATA, 'Nipa Ops Console');
  if (fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, DATA_DIR);
    } catch {
      try { fs.cpSync(legacy, DATA_DIR, { recursive: true }); } catch { /* ใช้โฟลเดอร์ใหม่ที่ว่างต่อ */ }
    }
  }
}

// Windows: .env ข้าง .exe (เดิม) · ระบบอื่น: ในโฟลเดอร์ข้อมูล เพราะ .app / AppImage แก้ไม่ได้และถูกแทนที่ตอนอัปเดต
const ENV_FILE = !IS_INSTALLED ? path.join(ROOT, '.env')
  : process.platform === 'win32' ? path.join(path.dirname(process.execPath), '.env')
    : path.join(DATA_DIR, '.env');

/** อ่านไฟล์ของโปรแกรม เช่น 'scripts/install-zabbix-agent2.sh' — ไม่มีไฟล์คืน null */
function readAppFile(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel));
  } catch {
    return null;
  }
}

/** express middleware เสิร์ฟไฟล์ในโฟลเดอร์ของโปรแกรม (เช่น 'public') · opts.maxAge เป็น ms */
function serveAppDir(dir, opts = {}) {
  return require('express').static(path.join(ROOT, dir), opts);
}

module.exports = { APP_NAME, IS_INSTALLED, DATA_DIR, ENV_FILE, readAppFile, serveAppDir };
