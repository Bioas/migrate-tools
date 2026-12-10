'use strict';
/*
 * ค่าตั้งค่าของเว็บ (ไม่มี secret) — เก็บใน data/settings.json
 *
 *   zabbix   ค่าเริ่มต้นของฟอร์มติดตั้ง
 *   vm       การเลือก IP ของเครื่องใน project
 *   projects ค่าเฉพาะ project (ว่าง = ใช้ค่ากลาง)
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./runtime');

const FILE = path.join(DATA_DIR, 'settings.json');

const RE = {
  version: /^\d+\.\d+$/,
  user: /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}$/,
  serverList: /^[\][A-Za-z0-9._:,;/-]{1,512}$/,
  serverActive: /^[\][A-Za-z0-9._:,;-]{1,512}$/,
  projectId: /^[A-Za-z0-9_-]{1,64}$/,
};

// type: oneOf | re | int | bool — empty: ยอมให้เป็นค่าว่าง
const ZABBIX_FIELDS = {
  service: { label: 'Service เริ่มต้น', oneOf: ['agent', 'proxy'] },
  version: { label: 'Zabbix version', re: RE.version },
  sshUser: { label: 'SSH user', re: RE.user },
  sshPort: { label: 'SSH port', int: [1, 65535] },
  agentServer: { label: 'Agent: Server', re: RE.serverList, empty: true, nospace: true },
  agentServerActive: { label: 'Agent: ServerActive', re: RE.serverActive, empty: true, nospace: true },
  firewall: { label: 'Firewall', oneOf: ['auto', 'skip'] },
  proxyServer: { label: 'Proxy: Zabbix Server', re: RE.serverActive, empty: true, nospace: true },
  proxyMode: { label: 'Proxy mode', oneOf: ['active', 'passive'] },
  encryption: { label: 'Encryption', oneOf: ['psk', 'none'] },
};
const VM_FIELDS = {
  ipPreference: { label: 'IP ที่ใช้ SSH', oneOf: ['private', 'public'] },
  hideStopped: { label: 'ซ่อนเครื่องที่ไม่ได้เปิด', bool: true },
};
// Zabbix Server API — URL อย่างเดียว (token เก็บแยกใน lib/secrets.js)
// เครื่อง admin ที่ใช้ openstack CLI (เพิ่มสมาชิก project) — password เก็บแยกใน lib/secrets.js
// fingerprint = host key ที่จำไว้ตั้งแต่เชื่อมต่อครั้งแรก (server เป็นคนตั้ง ไม่รับจากเบราว์เซอร์)
const ADMIN_HOST_FIELDS = {
  host: { label: 'เครื่อง admin: host', re: /^[A-Za-z0-9.:-]{1,253}$/, empty: true },
  port: { label: 'เครื่อง admin: port', int: [1, 65535] },
  // ส่งผ่าน SSH protocol ตรง ๆ (ไม่ผ่าน shell) — กันแค่ช่องว่าง / อักขระควบคุม (รองรับ DOMAIN\user, user@domain ฯลฯ)
  user: { label: 'เครื่อง admin: SSH user', re: /^[^\s\x00-\x1f\x7f]{1,128}$/, empty: true },
  openrc: { label: 'เครื่อง admin: path ของ openrc', re: /^~?[A-Za-z0-9._\/-]{1,200}$/ },
  fingerprint: { label: 'host key', re: /^SHA256:[A-Za-z0-9+\/]{43}$/, empty: true },
};
const NAME_LIST_RE = /^[^\x00-\x1f\x7f]{0,500}$/; // ชื่อหลายค่าคั่นด้วย ,
const ZABBIX_API_FIELDS = {
  // ชื่อ host group = รูปแบบนี้ ({project} = ชื่อ project) — ไม่มีใน Zabbix จะสร้างให้ตอนสร้าง host
  groupPattern: { label: 'รูปแบบชื่อ host group', re: /^[^\x00-\x1f\x7f]{0,128}$/, empty: true },
  linuxTemplate: { label: 'template สำหรับ Linux', re: NAME_LIST_RE, empty: true },
  windowsTemplate: { label: 'template สำหรับ Windows', re: NAME_LIST_RE, empty: true },
  autoCreate: { label: 'สร้าง host อัตโนมัติ', bool: true },
  url: { label: 'Zabbix API URL', re: /^https?:\/\/[^\s"'<>]{1,500}$/i, empty: true },
};
// ค่าเฉพาะ project — ทุกช่องว่างได้ (= ใช้ค่ากลาง)
const PROJECT_FIELDS = {
  agentServer: ZABBIX_FIELDS.agentServer,
  agentServerActive: ZABBIX_FIELDS.agentServerActive,
  proxyServer: ZABBIX_FIELDS.proxyServer,
  sshUser: { ...ZABBIX_FIELDS.sshUser, empty: true },
  ipPreference: { ...VM_FIELDS.ipPreference, empty: true },
};

const DEFAULTS = {
  zabbix: {
    service: 'agent',
    version: '7.0',
    sshUser: 'ubuntu',
    sshPort: 22,
    agentServer: '',
    agentServerActive: '',
    firewall: 'auto',
    proxyServer: 'stargazer.nipa.cloud',
    proxyMode: 'active',
    encryption: 'psk',
  },
  vm: { ipPreference: 'private', hideStopped: false },
  zabbixApi: { url: '', groupPattern: '{project}', linuxTemplate: 'Linux by Zabbix agent', windowsTemplate: 'Windows by Zabbix agent', autoCreate: true },
  adminHost: { host: '10.11.217.12', port: 12345, user: '', openrc: 'openrc', fingerprint: '' },
  projects: {},
};

class SettingsError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

function clean(fields, input, base, where) {
  const out = { ...base };
  const src = input && typeof input === 'object' ? input : {};
  for (const [key, f] of Object.entries(fields)) {
    if (!(key in src)) continue;
    let v = src[key];
    if (f.bool) { out[key] = Boolean(v); continue; }
    if (f.int) {
      const n = Number(v);
      if (!Number.isInteger(n) || n < f.int[0] || n > f.int[1]) throw new SettingsError(`${where}${f.label} ต้องเป็นตัวเลข ${f.int[0]}-${f.int[1]}`);
      out[key] = n;
      continue;
    }
    // ตัดอักขระมองไม่เห็นที่มักติดมาตอน copy (zero-width / BOM)
    v = v == null ? '' : String(v).replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').trim();
    if (f.nospace) v = v.replace(/\s+/g, '');
    if (!v) {
      if (!f.empty) throw new SettingsError(`${where}กรุณากรอก ${f.label}`);
      out[key] = '';
      continue;
    }
    if (f.oneOf && !f.oneOf.includes(v)) throw new SettingsError(`${where}${f.label} ต้องเป็น ${f.oneOf.join(' / ')}`);
    if (f.re && !f.re.test(v)) throw new SettingsError(`${where}${f.label} มีรูปแบบหรืออักขระที่ไม่รองรับ`);
    out[key] = v;
  }
  return out;
}

function normalize(input, base = DEFAULTS) {
  const src = input && typeof input === 'object' ? input : {};
  const projects = {};
  const srcProjects = src.projects && typeof src.projects === 'object' ? src.projects : base.projects;
  for (const [pid, p] of Object.entries(srcProjects || {})) {
    if (!RE.projectId.test(pid)) continue;
    const v = clean(PROJECT_FIELDS, p, {}, `project ${(p && p.name) || pid}: `);
    const name = String((p && p.name) || '').trim().slice(0, 255);
    // เก็บเฉพาะ project ที่มีค่าอย่างน้อย 1 ช่อง
    if (Object.values(v).some((x) => x !== '' && x != null)) projects[pid] = { name, ...v };
  }
  return {
    zabbix: clean(ZABBIX_FIELDS, src.zabbix, base.zabbix, ''),
    vm: clean(VM_FIELDS, src.vm, base.vm, ''),
    zabbixApi: clean(ZABBIX_API_FIELDS, src.zabbixApi, base.zabbixApi || DEFAULTS.zabbixApi, ''),
    adminHost: clean(ADMIN_HOST_FIELDS, src.adminHost, base.adminHost || DEFAULTS.adminHost, ''),
    projects,
  };
}

let cache = null;

function load() {
  if (cache) return cache;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* ใช้ค่า default */ }
  try {
    cache = normalize(raw || {}, DEFAULTS);
  } catch (e) {
    console.error('[settings] ไฟล์ตั้งค่าไม่ถูกต้อง ใช้ค่า default แทน:', e.message);
    cache = normalize({}, DEFAULTS);
  }
  return cache;
}

function save(input) {
  const next = normalize(input, load());
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
  fs.renameSync(tmp, FILE);
  cache = next;
  return next;
}

module.exports = { loadSettings: load, saveSettings: save, SETTINGS_DEFAULTS: DEFAULTS };
