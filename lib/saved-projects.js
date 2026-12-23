'use strict';
/*
 * project ที่ผู้ใช้เชื่อมต่อไว้ (Application Credential) — จำไว้ในเครื่อง เปิดโปรแกรมใหม่แล้วเชื่อมต่อให้เอง
 *
 *   ไฟล์: <DATA_DIR>\projects.json  — secret เข้ารหัสด้วย safeStorage ของ Electron (Windows DPAPI)
 *         ถอดรหัสได้เฉพาะบัญชีผู้ใช้ Windows คนเดิมบนเครื่องเดิมเท่านั้น (ย้ายไฟล์ไปเครื่องอื่นไม่ได้)
 *   ไม่มี safeStorage (เช่น npm start ที่ไม่ใช่ Electron) → ไม่จำ แทนที่จะเก็บ secret เป็นข้อความธรรมดา
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./runtime');

const FILE = path.join(DATA_DIR, 'projects.json');
const MAX = 50;

function storage() {
  if (!process.versions.electron) return null; // ใน node ปกติ require('electron') คืนแค่ path ของ binary
  try {
    const { safeStorage } = require('electron');
    return safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
  } catch {
    return null;
  }
}

/** เก็บได้ไหม (มีที่เข้ารหัสของระบบ) */
const available = () => Boolean(storage());

function readFile() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
}

function writeFile(items) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

/** [{ name, credId, secret }] — secret ถอดรหัสแล้ว · ถอดไม่ได้ (คนละบัญชี/เครื่อง) ข้ามรายการนั้น */
function list() {
  const s = storage();
  if (!s) return [];
  const out = [];
  for (const it of readFile()) {
    if (!it || typeof it.credId !== 'string' || typeof it.secret !== 'string') continue;
    try {
      out.push({ name: String(it.name || ''), credId: it.credId, secret: s.decryptString(Buffer.from(it.secret, 'base64')) });
    } catch { /* ถอดรหัสไม่ได้ — ปล่อยไว้ในไฟล์ ผู้ใช้เชื่อมต่อใหม่ได้ */ }
  }
  return out;
}

function has(credId) {
  return readFile().some((it) => it && it.credId === credId);
}

/** เพิ่ม/แทนที่ตาม credId — คืน false ถ้าเก็บไม่ได้ */
function add({ name, credId, secret }) {
  const s = storage();
  if (!s) return false;
  const items = readFile().filter((it) => it && it.credId !== credId);
  if (items.length >= MAX) return false;
  items.push({ name: String(name || '').slice(0, 200), credId, secret: s.encryptString(secret).toString('base64'), savedAt: new Date().toISOString() });
  writeFile(items);
  return true;
}

function remove(credId) {
  const items = readFile();
  const next = items.filter((it) => it && it.credId !== credId);
  if (next.length !== items.length) writeFile(next);
  return next.length !== items.length;
}

module.exports = { available, list, has, add, remove };
