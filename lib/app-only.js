'use strict';
/*
 * โหมด "เปิดได้จากโปรแกรมเท่านั้น" (NIPA_APP_ONLY=1 — electron/main.js ตั้งให้ก่อนเปิด server)
 * เบราว์เซอร์ทั่วไปที่เข้า http://127.0.0.1:<port> ตรง ๆ จะได้ 403 — มีแค่หน้าต่างของโปรแกรมที่เข้าได้
 *
 *   1. server สุ่ม key เก็บไว้ในโฟลเดอร์ข้อมูลของผู้ใช้ (app.key) — main.js อ่านไฟล์นี้
 *   2. main.js ส่ง key ใน header ไป GET /api/app-ticket ได้ ticket ใช้ได้ครั้งเดียว อายุ 30 วินาที
 *   3. main.js โหลดหน้าต่างที่ /?ticket=… (session ของ Electron แยกจากเบราว์เซอร์) → server แลกเป็น cookie session
 *   4. ทุก request ที่เหลือต้องมี cookie นี้ (HttpOnly, SameSite=Strict) · Host ต้องเป็น loopback (กัน DNS rebinding)
 * ไม่ได้กัน process อื่นของผู้ใช้คนเดียวกันที่อ่าน app.key ได้ — กันแค่การเปิดผ่านเบราว์เซอร์ / เว็บอื่น
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./runtime');

const KEY_FILE = path.join(DATA_DIR, 'app.key');
const TICKET_MS = 30000;
const COOKIE = 'ops_session';

const enabled = process.env.NIPA_APP_ONLY === '1';
const tickets = new Map(); // ticket -> หมดอายุเมื่อ
const sessions = new Set();
let key = '';

const rand = () => crypto.randomBytes(32).toString('hex');
const same = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};
const cookieOf = (req) => {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`).exec(req.headers.cookie || '');
  return m ? m[1] : '';
};

const DENIED = `<!doctype html><meta charset="utf-8"><title>Migration tools</title>
<body style="font:16px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#333">
<div style="text-align:center"><h2>เปิดได้จากโปรแกรม Migration tools เท่านั้น</h2>
<p>ปิดหน้านี้แล้วเปิดโปรแกรมจากทางลัดบน Start Menu หรือ Desktop</p></div>`;

/** ติดตั้งก่อน route อื่นทั้งหมด (หลัง /api/ping) — ไม่ทำอะไรถ้าไม่ได้เปิดโหมดนี้ */
function install(app, port) {
  if (!enabled) return;
  key = rand();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

  app.use((req, res, next) => {
    if (req.path === '/api/ping') return next(); // main.js ใช้เช็กว่า server พร้อมแล้ว — ไม่มีข้อมูลลับ
    if (!hosts.has(String(req.headers.host).toLowerCase())) return res.status(403).type('text').send('Forbidden');

    if (req.path === '/api/app-ticket') {
      if (!same(req.get('x-app-key') || '', key)) return res.status(403).json({ error: 'Forbidden' });
      const t = rand();
      tickets.set(t, Date.now() + TICKET_MS);
      return res.set('Cache-Control', 'no-store').json({ ticket: t });
    }

    const t = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    if (t && tickets.has(t)) {
      const ok = tickets.get(t) > Date.now();
      tickets.delete(t); // ใช้ได้ครั้งเดียว
      if (ok) {
        const s = rand();
        sessions.add(s);
        res.set('Set-Cookie', `${COOKIE}=${s}; Path=/; HttpOnly; SameSite=Strict`);
        return res.redirect(303, req.path);
      }
    }
    if (sessions.has(cookieOf(req))) return next();
    res.status(403).set('Cache-Control', 'no-store').type('html').send(DENIED);
  });
}

/** main.js: อ่าน key แล้วขอ ticket จาก server ที่รันอยู่ — คืน null ถ้า server ไม่ได้อยู่ในโหมดนี้ */
async function requestTicket(base) {
  let k;
  try {
    k = fs.readFileSync(KEY_FILE, 'utf8').trim();
  } catch {
    return null;
  }
  try {
    const res = await fetch(`${base}api/app-ticket`, { headers: { 'x-app-key': k }, signal: AbortSignal.timeout(3000) });
    return res.ok ? (await res.json()).ticket : null;
  } catch {
    return null;
  }
}

module.exports = { install, requestTicket, enabled };
