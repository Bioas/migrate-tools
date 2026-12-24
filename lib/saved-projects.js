'use strict';
/*
 * project ที่ผู้ใช้เชื่อมต่อไว้ (Application Credential) — จำไว้ในเครื่อง เปิดโปรแกรมใหม่แล้วเชื่อมต่อให้เอง
 *
 *   ไฟล์: <DATA_DIR>/projects.json
 *   Windows: secret เข้ารหัสด้วย safeStorage ของ Electron (DPAPI) — ถอดได้เฉพาะบัญชีผู้ใช้คนเดิมบนเครื่องเดิม
 *   macOS:   เข้ารหัส AES-256-GCM ด้วยกุญแจใน <DATA_DIR>/projects.key (สิทธิ์ 0600) ไม่ใช้ Keychain
 *            เพราะแอปเซ็นแบบ ad-hoc: ทุกเวอร์ชันใหม่ Keychain ถามรหัสผ่านซ้ำ · แลกกับความปลอดภัยที่ต่ำกว่า
 *            (ใครอ่านไฟล์ในบัญชีนี้ได้ก็ถอดรหัสได้) · รายการเดิมที่เข้ารหัสด้วย Keychain ย้ายมาแบบใหม่ครั้งเดียวตอนอ่าน
 *   ไม่ได้รันใน Electron (เช่น npm start) → ไม่จำ แทนที่จะเก็บ secret เป็นข้อความธรรมดา
 */
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { DATA_DIR } = require('./runtime');

const FILE = path.join(DATA_DIR, 'projects.json');
const MAX = 50;
const KEY_FILE = path.join(DATA_DIR, 'projects.key');
const FILE_PREFIX = 'f1:'; // รายการที่เข้ารหัสด้วยกุญแจไฟล์ (base64 ของ safeStorage ไม่มี ':')
const useFileKey = () => process.platform === 'darwin' && Boolean(process.versions.electron);

function fileKey() {
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  try { fs.writeFileSync(KEY_FILE, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const key = fs.readFileSync(KEY_FILE);
  if (key.length !== 32) throw new Error(`${KEY_FILE} เสียหาย`);
  return key;
}
function encryptWithFileKey(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', fileKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return FILE_PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function decryptWithFileKey(value) {
  const b = Buffer.from(value.slice(FILE_PREFIX.length), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', fileKey(), b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

function storage() {
  if (!process.versions.electron) return null; // ใน node ปกติ require('electron') คืนแค่ path ของ binary
  try {
    const { safeStorage } = require('electron');
    return safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
  } catch {
    return null;
  }
}

/** เก็บได้ไหม (macOS ห้ามเรียก safeStorage ตรงนี้ — จะเด้งถาม Keychain) */
const available = () => useFileKey() || Boolean(storage());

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
  const mac = useFileKey();
  const items = readFile();
  let sys; // safeStorage — ขอเมื่อต้องใช้จริงเท่านั้น (บน macOS เรียกแล้วเด้งถาม Keychain)
  const system = () => (sys === undefined ? (sys = storage()) : sys);
  const out = [];
  let migrated = false;
  for (const it of items) {
    if (!it || typeof it.credId !== 'string' || typeof it.secret !== 'string') continue;
    try {
      let secret;
      if (it.secret.startsWith(FILE_PREFIX)) secret = decryptWithFileKey(it.secret);
      else {
        if (!system()) continue; // ผู้ใช้กด Deny ฯลฯ — รายการยังอยู่ในไฟล์ เปิดใหม่แล้วลองอีกได้
        secret = system().decryptString(Buffer.from(it.secret, 'base64'));
        if (mac) {
          try { it.secret = encryptWithFileKey(secret); migrated = true; } catch (e) { console.warn(`[saved-projects] ย้ายจาก Keychain ไม่สำเร็จ: ${e.message}`); }
        }
      }
      out.push({ name: String(it.name || ''), credId: it.credId, secret });
    } catch { /* ถอดรหัสไม่ได้ — ปล่อยไว้ในไฟล์ ผู้ใช้เชื่อมต่อใหม่ได้ */ }
  }
  if (migrated) writeFile(items);
  return out;
}

function has(credId) {
  return readFile().some((it) => it && it.credId === credId);
}

/** เพิ่ม/แทนที่ตาม credId — คืน false ถ้าเก็บไม่ได้ */
function add({ name, credId, secret }) {
  const s = useFileKey() ? null : storage();
  if (!useFileKey() && !s) return false;
  const items = readFile().filter((it) => it && it.credId !== credId);
  if (items.length >= MAX) return false;
  items.push({ name: String(name || '').slice(0, 200), credId, secret: s ? s.encryptString(secret).toString('base64') : encryptWithFileKey(secret), savedAt: new Date().toISOString() });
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
