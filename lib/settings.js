'use strict';
/*
 * ค่าตั้งค่าของเว็บ (ไม่มี secret) — เก็บใน data/settings.json
 *
 *   zabbix   ค่าเริ่มต้นของฟอร์มติดตั้ง
 *   vm       การเลือก IP ของเครื่องใน project
 *   projects ค่าเฉพาะ project (ว่าง = ใช้ค่ากลาง)
 *   sgPresets ชุด rule สำเร็จรูปที่ผู้ใช้สร้างเอง (หน้า Security Groups — เพิ่ม rule / สร้าง group)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
  // proxy กลาง: ติดตั้ง Agent 2 แบบ "ผ่าน proxy กลาง" = Server / ServerActive ชี้ไปที่ proxy นี้ และสร้าง host ให้ monitor ผ่าน proxy ชื่อนี้
  useCentralProxy: { label: 'ใช้ proxy กลางเป็นค่าเริ่มต้น', bool: true },
  centralProxyHost: { label: 'Proxy กลาง: Server / ServerActive', re: RE.serverActive, empty: true, nospace: true },
  centralProxyName: { label: 'ชื่อ proxy กลางใน Zabbix', re: /^[^\x00-\x1f\x7f]{1,128}$/, empty: true },
  proxyServer: { label: 'Proxy: Zabbix Server', re: RE.serverActive, empty: true, nospace: true },
  proxyMode: { label: 'Proxy mode', oneOf: ['active', 'passive'] },
  encryption: { label: 'Encryption', oneOf: ['psk', 'none'] },
};
const VM_FIELDS = {
  ipPreference: { label: 'IP ที่ใช้ SSH', oneOf: ['private', 'public'] },
  hideStopped: { label: 'ซ่อนเครื่องที่ไม่ได้เปิด', bool: true },
};
// Zabbix Server API — URL อย่างเดียว (token เก็บแยกใน lib/secrets.js)
// เครื่อง admin ที่ใช้ openstack CLI (เพิ่ม user project) — password เก็บแยกใน lib/secrets.js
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
    useCentralProxy: false,
    centralProxyHost: '202.94.168.100',
    centralProxyName: 'zabbix-proxy-01',
    proxyServer: 'stargazer.nipa.cloud',
    proxyMode: 'active',
    encryption: 'psk',
  },
  vm: { ipPreference: 'private', hideStopped: false },
  zabbixApi: { url: '', groupPattern: '{project}', linuxTemplate: 'Linux by Zabbix agent', windowsTemplate: 'Windows by Zabbix agent', autoCreate: true },
  adminHost: { host: '10.11.217.12', port: 12345, user: '', openrc: 'openrc', fingerprint: '' },
  projects: {},
  // ชุด rule ของ security group Hystax ที่ใช้อยู่จริงบน Nipa Cloud: ขาเข้า 7 + ขาออก 6 rule (TCP / IPv4 / 0.0.0.0/0 ทั้งหมด)
  // group ใหม่ของ OpenStack มี rule ขาออก "อนุญาตทั้งหมด" ติดมาด้วย — ถ้าต้องการให้ขาออกเหลือเฉพาะ 6 rule นี้ ต้องลบ 2 rule นั้นออกเอง
  sgPresets: [
    {
      id: 'hystax',
      name: 'Hystax',
      rows: [
        { direction: 'ingress', protocol: 'tcp', ports: '4443', remotes: '0.0.0.0/0', description: 'Hystax' },
        { direction: 'ingress', protocol: 'tcp', ports: '12201', remotes: '0.0.0.0/0', description: 'Hystax' },
        { direction: 'ingress', protocol: 'tcp', ports: '30080-30082', remotes: '0.0.0.0/0', description: 'Hystax' },
        { direction: 'ingress', protocol: 'tcp', ports: '3260', remotes: '0.0.0.0/0', description: 'Hystax (iSCSI)' },
        { direction: 'ingress', protocol: 'tcp', ports: '15000', remotes: '0.0.0.0/0', description: 'Hystax' },
        { direction: 'ingress', protocol: 'tcp', ports: '443', remotes: '0.0.0.0/0', description: 'Hystax (HTTPS)' },
        { direction: 'ingress', protocol: 'tcp', ports: '80', remotes: '0.0.0.0/0', description: 'Hystax (HTTP)' },
        { direction: 'egress', protocol: 'tcp', ports: '443', remotes: '0.0.0.0/0', description: 'Hystax (HTTPS)' },
        { direction: 'egress', protocol: 'tcp', ports: '80', remotes: '0.0.0.0/0', description: 'Hystax (HTTP)' },
        { direction: 'egress', protocol: 'tcp', ports: '3260', remotes: '0.0.0.0/0', description: 'Hystax (iSCSI)' },
        { direction: 'egress', protocol: 'tcp', ports: '8774', remotes: '0.0.0.0/0', description: 'Hystax (OpenStack Nova API)' },
        { direction: 'egress', protocol: 'tcp', ports: '5000', remotes: '0.0.0.0/0', description: 'Hystax (OpenStack Keystone API)' },
        { direction: 'egress', protocol: 'tcp', ports: '9696', remotes: '0.0.0.0/0', description: 'Hystax (OpenStack Neutron API)' },
      ],
    },
  ],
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

// ---------------------------------------------------------------- preset ของ Security Group
const PRESET_MAX = 50;
const PRESET_ROWS_MAX = 40;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const stripInvisible = (v) => String(v == null ? '' : v).replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').trim();

// แถวเดียวกับแถวในหน้าเพิ่ม rule: 1 แถว = port เดียวหรือช่วงเดียว · remote เว้นว่างได้ (กรอกตอนใช้)
function cleanPresetRow(r, where) {
  const src = r && typeof r === 'object' ? r : {};
  const direction = src.direction === 'egress' ? 'egress' : 'ingress';
  const protocol = stripInvisible(src.protocol).toLowerCase() || 'tcp';
  if (!['tcp', 'udp', 'icmp', 'any'].includes(protocol)) throw new SettingsError(`${where}protocol ต้องเป็น tcp / udp / icmp / any`);
  let ports = stripInvisible(src.ports);
  if (protocol === 'icmp' || protocol === 'any') ports = '';
  else if (ports) {
    const m = ports.match(/^(\d{1,5})(?:\s*[-:]\s*(\d{1,5}))?$/);
    const min = m ? Number(m[1]) : NaN;
    const max = m && m[2] != null ? Number(m[2]) : min;
    if (!m || min < 1 || max > 65535 || min > max) throw new SettingsError(`${where}port '${ports}' ไม่ถูกต้อง (ใช้ 443 หรือ 10050-10051 แถวละ 1 ค่า)`);
    ports = min === max ? String(min) : `${min}-${max}`;
  }
  const remoteList = stripInvisible(src.remotes).split(/[\s,;]+/).filter(Boolean);
  if (remoteList.length > 20) throw new SettingsError(`${where}remote ได้ไม่เกิน 20 ค่า`);
  if (remoteList.some((x) => !/^[0-9A-Fa-f.:/]{2,49}$/.test(x))) throw new SettingsError(`${where}remote ต้องเป็น IP หรือ CIDR`);
  const description = stripInvisible(src.description).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 255);
  return { direction, protocol, ports, remotes: remoteList.join(', '), description };
}

function cleanPresets(input, base) {
  if (!Array.isArray(input)) return base || [];
  if (input.length > PRESET_MAX) throw new SettingsError(`preset ได้ไม่เกิน ${PRESET_MAX} ชุด`);
  const names = new Set();
  const ids = new Set();
  return input.map((p, i) => {
    const src = p && typeof p === 'object' ? p : {};
    const name = stripInvisible(src.name);
    if (!name) throw new SettingsError(`preset ลำดับที่ ${i + 1}: กรุณาตั้งชื่อ`);
    if (name.length > 60 || CTRL_RE.test(name)) throw new SettingsError(`preset "${name.slice(0, 60)}": ชื่อยาวเกิน 60 ตัวอักษรหรือมีอักขระที่ไม่รองรับ`);
    if (names.has(name.toLowerCase())) throw new SettingsError(`มี preset ชื่อ "${name}" ซ้ำกัน`);
    names.add(name.toLowerCase());
    const rows = Array.isArray(src.rows) ? src.rows : [];
    if (!rows.length) throw new SettingsError(`preset "${name}": ต้องมี rule อย่างน้อย 1 แถว`);
    if (rows.length > PRESET_ROWS_MAX) throw new SettingsError(`preset "${name}": มีได้ไม่เกิน ${PRESET_ROWS_MAX} แถว`);
    let id = /^[a-z0-9-]{1,40}$/.test(String(src.id || '')) ? String(src.id) : '';
    if (!id || ids.has(id)) id = `p-${crypto.randomBytes(5).toString('hex')}`;
    ids.add(id);
    return { id, name, rows: rows.map((r, j) => cleanPresetRow(r, `preset "${name}" แถว ${j + 1}: `)) };
  });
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
    // ไม่ส่ง sgPresets มา = ใช้ของเดิม · ไฟล์ตั้งค่ารุ่นเก่าที่ยังไม่มี = ได้ preset ตั้งต้น (Hystax)
    sgPresets: cleanPresets(src.sgPresets, base.sgPresets || DEFAULTS.sgPresets),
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

module.exports = { loadSettings: load, saveSettings: save, SETTINGS_DEFAULTS: DEFAULTS, _test: { normalize, cleanPresets } };
