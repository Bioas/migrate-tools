'use strict';
/*
 * ไฟล์โปรแกรม / ข้อมูลอยู่ที่ไหน — ขึ้นกับวิธีรัน
 *
 *   จาก source (npm start / npm run app): อ่านไฟล์จากโฟลเดอร์โปรเจกต์ · ข้อมูลที่ data/ · .env ในโฟลเดอร์โปรเจกต์
 *   จาก .exe (build/build-exe.js):       public/ scripts/ ฟอนต์ ฝังใน .exe อ่านจาก memory
 *                                        · ข้อมูลที่ %APPDATA%\Nipa Ops Console · .env วางข้าง .exe
 */
const path = require('path');
const fs = require('fs');

const APP_NAME = 'Nipa Ops Console';
const ROOT = path.join(__dirname, '..');

let sea = null;
try {
  sea = require('node:sea');
  if (!sea.isSea()) sea = null;
} catch { /* Node รุ่นที่ไม่มี SEA */ }
const IS_SEA = Boolean(sea);

const DATA_DIR = IS_SEA ? path.join(process.env.APPDATA, APP_NAME) : path.join(ROOT, 'data');
const ENV_FILE = path.join(IS_SEA ? path.dirname(process.execPath) : ROOT, '.env');

/** อ่านไฟล์ของโปรแกรม เช่น 'scripts/install-zabbix-agent2.sh' — ไม่มีไฟล์คืน null */
function readAppFile(rel) {
  try {
    return IS_SEA ? Buffer.from(sea.getRawAsset(rel)) : fs.readFileSync(path.join(ROOT, rel));
  } catch {
    return null;
  }
}

/** express middleware เสิร์ฟไฟล์ในโฟลเดอร์ของโปรแกรม (เช่น 'public') · opts.maxAge เป็น ms */
function serveAppDir(dir, opts = {}) {
  const express = require('express');
  if (!IS_SEA) return express.static(path.join(ROOT, dir), opts);
  // ใน .exe ไม่มีไฟล์จริง — หาจากชื่อ asset ตรง ๆ (ชื่อที่มี .. ไม่มีทางตรงกับ asset ไหน)
  const cache = opts.maxAge ? `public, max-age=${Math.floor(opts.maxAge / 1000)}${opts.immutable ? ', immutable' : ''}` : null;
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let rel;
    try {
      rel = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const body = readAppFile(dir + rel);
    if (!body) return next();
    res.type(path.extname(rel));
    if (cache) res.set('Cache-Control', cache);
    res.send(body); // express ใส่ ETag และตอบ 304 ให้เอง
  };
}

module.exports = { APP_NAME, IS_SEA, DATA_DIR, ENV_FILE, readAppFile, serveAppDir };
