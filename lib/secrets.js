'use strict';
/*
 * secret ที่ผู้ใช้ตั้งจากหน้าตั้งค่า (ตอนนี้มีแค่ Zabbix API token)
 * เก็บใน data/secrets.json ฝั่ง server เท่านั้น — ไม่ส่งค่ากลับไปที่เบราว์เซอร์ (บอกได้แค่ว่าตั้งไว้แล้วหรือยัง)
 * data/ อยู่ใน .gitignore
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./runtime');

const FILE = path.join(DATA_DIR, 'secrets.json');
let cache = null;

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = {}; }
  if (!cache || typeof cache !== 'object') cache = {};
  return cache;
}

function getSecret(name) {
  const v = load()[name];
  return typeof v === 'string' && v ? v : null;
}

function setSecret(name, value) {
  const db = load();
  if (value) db[name] = value;
  else delete db[name];
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

module.exports = { getSecret, setSecret };
