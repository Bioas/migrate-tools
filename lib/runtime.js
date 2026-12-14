'use strict';
/*
 * ไฟล์โปรแกรม / ข้อมูลอยู่ที่ไหน — ขึ้นกับวิธีรัน
 *
 *   จาก source (npm start / npm run app):  อ่านไฟล์จากโฟลเดอร์โปรเจกต์ · ข้อมูลที่ data/ · .env ในโฟลเดอร์โปรเจกต์
 *   ติดตั้งแล้ว (Electron ที่แพ็กโดย build/build-app.js): โค้ดอยู่ใน resources\app.asar (อ่านผ่าน fs ได้เหมือนไฟล์ปกติ)
 *                                          · ข้อมูลที่ %APPDATA%\Migration tools · .env วางข้าง .exe
 */
const path = require('path');
const fs = require('fs');

const APP_NAME = 'Migration tools';
const ROOT = path.join(__dirname, '..');

// Electron ที่แพ็กแล้ว (ไม่ใช่ `electron .` ตอนพัฒนา)
const IS_INSTALLED = Boolean(process.versions.electron) && !process.defaultApp;

const DATA_DIR = IS_INSTALLED ? path.join(process.env.APPDATA, APP_NAME) : path.join(ROOT, 'data');

// รุ่นก่อนเปลี่ยนชื่อเก็บข้อมูลไว้ที่ %APPDATA%\Nipa Ops Console — ย้ายมาครั้งเดียวตอนเปิดครั้งแรก ไม่ให้ค่าตั้งค่าหาย
if (IS_INSTALLED && !fs.existsSync(DATA_DIR)) {
  const legacy = path.join(process.env.APPDATA, 'Nipa Ops Console');
  if (fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, DATA_DIR);
    } catch {
      try { fs.cpSync(legacy, DATA_DIR, { recursive: true }); } catch { /* ใช้โฟลเดอร์ใหม่ที่ว่างต่อ */ }
    }
  }
}
const ENV_FILE = path.join(IS_INSTALLED ? path.dirname(process.execPath) : ROOT, '.env');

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
