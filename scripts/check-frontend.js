#!/usr/bin/env node
'use strict';
/*
 * ตรวจไฟล์ JS ฝั่งหน้าเว็บ (public/*.js เป็น ES module แยก scope กัน) — รัน: npm run check
 *
 *  error (exit 1)
 *   - syntax ผิด
 *   - ใช้ชื่อที่ไม่ได้ประกาศ / import และไม่ใช่ global ของเบราว์เซอร์ (มักแปลว่าลืม import)
 *   - import ชื่อที่ไฟล์ต้นทางไม่ได้ export / import จากไฟล์ที่ไม่มี
 *   - core.js import จากไฟล์อื่น (core ต้องโหลดได้ก่อนทุกหน้า)
 *   - id ของ element ซ้ำกัน (index.html + id ที่สร้างใน JS) — querySelector('#id') จะได้ตัวแรกเสมอ
 *  warning
 *   - ไฟล์ JS ที่ไม่ถูก import จากจุดเริ่ม (จะไม่ถูกโหลด)
 *   - import แล้วไม่ได้ใช้, selector '#id' ที่หา id ไม่เจอ
 */
const fs = require('fs');
const path = require('path');
const { analyze } = require('./frontend-scope');

// FRONTEND_DIR = ตรวจโฟลเดอร์อื่น (ใช้ทดสอบตัวตรวจเอง)
const ROOT = process.env.FRONTEND_DIR ? path.resolve(process.env.FRONTEND_DIR) : path.join(__dirname, '..', 'public');
const rel = (f) => path.relative(path.join(__dirname, '..'), path.join(ROOT, f)).replace(/\\/g, '/');
const errors = [];
const warnings = [];

// global ที่ใช้ได้ในเบราว์เซอร์ (ECMAScript ดึงจาก Node + Web API ที่ Node ไม่มี)
const BROWSER = [
  'window', 'document', 'location', 'history', 'navigator', 'localStorage', 'sessionStorage', 'screen',
  'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'matchMedia', 'innerWidth', 'innerHeight',
  'devicePixelRatio', 'scrollTo', 'open', 'alert', 'confirm', 'prompt', 'CSS', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'KeyboardEvent', 'MouseEvent', 'ClipboardEvent', 'DataTransfer', 'EventSource', 'RadioNodeList',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'CustomEvent', 'FileReader', 'Image', 'getSelection',
];
const GLOBALS = new Set([...Object.getOwnPropertyNames(globalThis), ...BROWSER, 'undefined', 'NaN', 'Infinity']);

const files = fs.readdirSync(ROOT).filter((f) => f.endsWith('.js')).sort();
const mods = {};
for (const f of files) {
  try {
    mods[f] = analyze(fs.readFileSync(path.join(ROOT, f), 'utf8'), { file: f });
  } catch (e) {
    errors.push(`${rel(f)}: syntax ผิด — ${e.message}`);
  }
}

for (const [f, m] of Object.entries(mods)) {
  // ชื่อที่ไม่รู้จัก
  for (const [name, line] of m.free) {
    if (!GLOBALS.has(name)) errors.push(`${rel(f)}:${line} ใช้ "${name}" แต่ไม่ได้ประกาศหรือ import (ลืม import? หรือพิมพ์ผิด)`);
  }
  // import ถูกต้อง
  for (const [local, imp] of m.imports) {
    const target = imp.source.replace(/^\.\//, '');
    if (!imp.source.startsWith('./') || !mods[target]) { errors.push(`${rel(f)}:${imp.line} import จาก "${imp.source}" ที่ไม่มีอยู่`); continue; }
    if (imp.imported !== 'default' && !mods[target].exports.has(imp.imported)) errors.push(`${rel(f)}:${imp.line} import "${imp.imported}" แต่ ${target} ไม่ได้ export`);
    if (!m.used.has(local)) warnings.push(`${rel(f)}:${imp.line} import "${local}" แล้วไม่ได้ใช้`);
  }
  if (f === 'core.js' && m.imports.size) errors.push(`${rel(f)}: core.js ต้องไม่ import จากไฟล์อื่น (ทุกหน้าโหลดมันก่อน)`);
}

// ไฟล์ที่ไม่ถูกโหลดจากจุดเริ่ม (<script type="module" src="..."> ใน index.html)
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const entries = [...html.matchAll(/<script\b[^>]*type="module"[^>]*src="([^"]+)"/g)].map((x) => x[1].replace(/^\.?\//, ''));
const classic = [...html.matchAll(/<script\b(?![^>]*type="module")[^>]*src="([^"]+)"/g)].map((x) => x[1]);
for (const s of classic) errors.push(`public/index.html: <script src="${s}"> ไม่ใช่ module — ใช้ type="module" (ไฟล์ทั้งหมดใช้ import / export)`);
const reached = new Set();
const walk = (f) => { if (reached.has(f) || !mods[f]) return; reached.add(f); for (const imp of mods[f].imports.values()) walk(imp.source.replace(/^\.\//, '')); };
entries.forEach(walk);
for (const f of Object.keys(mods)) if (!reached.has(f)) warnings.push(`${rel(f)}: ไม่ถูก import จาก ${entries.join(', ') || '(ไม่มีจุดเริ่ม)'} — จะไม่ถูกโหลด`);

// id ซ้ำ: index.html + id ที่สร้างใน JS (h('x', { id: '...' }) หรือ id="..." ในสตริง)
const ids = new Map(); // id -> [where]
const addId = (id, where) => { if (!ids.has(id)) ids.set(id, []); ids.get(id).push(where); };
html.split('\n').forEach((line, i) => { for (const x of line.matchAll(/\bid="([^"]+)"/g)) addId(x[1], `public/index.html:${i + 1}`); });
const selectors = [];
for (const f of files) {
  fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((line, i) => {
    for (const x of line.matchAll(/\bid:\s*'([A-Za-z][\w-]*)'/g)) addId(x[1], `${rel(f)}:${i + 1}`);
    for (const x of line.matchAll(/\bid="([A-Za-z][\w-]*)"/g)) addId(x[1], `${rel(f)}:${i + 1}`);
    // ข้าม selector ที่ประกอบตอนรัน เช่น `#rdStep${i}`
    for (const x of line.matchAll(/['"`]#([A-Za-z][\w-]*)(\$\{)?/g)) if (!x[2]) selectors.push({ id: x[1], where: `${rel(f)}:${i + 1}` });
  });
}
for (const [id, where] of ids) if (where.length > 1) errors.push(`id "${id}" ซ้ำ ${where.length} ที่: ${where.join(', ')}`);
for (const s of selectors) if (!ids.has(s.id) && !/^\/|^p\//.test(s.id)) warnings.push(`${s.where} ใช้ '#${s.id}' แต่ไม่พบ element ที่มี id นี้`);

for (const w of warnings) console.log(`warning  ${w}`);
for (const e of errors) console.log(`ERROR    ${e}`);
console.log(`\nตรวจ ${Object.keys(mods).length} ไฟล์ JS, ${ids.size} id — ${errors.length} error, ${warnings.length} warning`);
process.exit(errors.length ? 1 : 0);
