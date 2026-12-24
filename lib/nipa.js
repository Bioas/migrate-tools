'use strict';
/*
 * Nipa Cloud API — routes สำหรับหน้า Security Groups
 *
 * Credential:
 *   - 1 Application Credential = 1 project (ใช้ข้าม project ไม่ได้) — ผู้ใช้เพิ่มได้หลายตัวเพื่อสลับ project
 *   - secret เก็บใน memory ของ server ผูกกับ session (cookie HttpOnly) — ไม่ส่งกลับไปที่เบราว์เซอร์ ไม่เขียนลงดิสก์
 *
 * การเปลี่ยนแปลงทุกครั้งเป็น 2 จังหวะ:
 *   POST .../sg/plan  -> คำนวณสิ่งที่จะเกิดขึ้น (rule ที่จะเพิ่ม / ข้ามเพราะมีแล้ว / จะลบ) + คำเตือน -> ได้ planId
 *   POST .../sg/apply -> ทำตาม plan ที่ผู้ใช้ตรวจแล้วเท่านั้น (ไม่คำนวณใหม่) -> ผลรายรายการ + บันทึก audit log
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./runtime');
const crypto = require('crypto');
const express = require('express');
const { OpenStackClient, OpenStackError } = require('./openstack');
const { loadSettings, saveSettings } = require('./settings');
const { getSecret, setSecret } = require('./secrets');
const savedProjects = require('./saved-projects');
const zabbixApi = require('./zabbix-api');
const adminCli = require('./admin-cli');
const { registerVmRoutes } = require('./vms');
const { registerQuotaRoutes } = require('./quota');

// role ที่เลือกให้ได้ตอนเพิ่ม user (รวมกับ role ที่มีคนใช้อยู่แล้วใน project)
const MEMBER_ROLES = ['member', 'reader', 'project_owner', 'resource_admin', 'resource_reader', 'database_admin', 'database_reader'];

const AUTH_URL = (process.env.NIPA_API_URL || 'https://cloud-api.nipa.cloud:5000').replace(/\/+$/, '');
const NIPA_REGION = process.env.NIPA_REGION || '';
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const PLAN_TTL_MS = 15 * 60 * 1000;
const APPLY_CONCURRENCY = 4;
const AUDIT_FILE = path.join(DATA_DIR, 'audit.jsonl');
const COOKIE = 'ops_sid';
const CONFIG_FORMAT = 'migration-tools-config';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ================================================================ sessions
const sessions = new Map(); // sid -> { id, projects: Map<projectId, OpenStackClient>, plans: Map, lastSeen }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getSession(req, res, create) {
  const sid = parseCookies(req.headers.cookie)[COOKIE];
  let s = sid && sessions.get(sid);
  if (!s && create) {
    const id = crypto.randomBytes(32).toString('hex');
    s = { id, projects: new Map(), plans: new Map(), lastSeen: Date.now() };
    sessions.set(id, s);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/api/nipa; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  }
  if (s) s.lastSeen = Date.now();
  return s || null;
}

function pruneSessions() {
  const now = Date.now();
  for (const [sid, s] of sessions) {
    for (const [pid, p] of s.plans) if (now - p.createdAt > PLAN_TTL_MS) s.plans.delete(pid);
    if (now - s.lastSeen > SESSION_IDLE_MS) {
      for (const c of s.projects.values()) c.revoke();
      sessions.delete(sid);
    }
  }
}
setInterval(pruneSessions, 10 * 60 * 1000).unref();

function projectSummary(c) {
  const i = c.info;
  return {
    id: i.project.id,
    name: i.project.name,
    domain: i.project.domain,
    user: i.user.name,
    roles: i.roles,
    region: i.region,
    appCred: i.appCred ? { name: i.appCred.name, restricted: i.appCred.restricted } : null,
    expiresAt: i.expiresAt,
    canWrite: i.roles.some((r) => /admin|member|_writer|^editor$/i.test(r)),
    fromEnv: c.fromEnv || null,
    saved: Boolean(c.credId && savedProjects.has(c.credId)),
  };
}

// ================================================================ project จาก .env
// NIPA_APP_CRED_ID / NIPA_APP_CRED_SECRET (และ _2 ถึง _9) — เชื่อมต่อให้ทุก session อัตโนมัติ
// secret อยู่ใน memory เท่านั้น (อ่านจาก environment) ไม่เขียนลงไฟล์ใด
const ENV_RETRY_MS = 60 * 1000;
const envProjects = new Map(); // projectId -> OpenStackClient
const envCreds = [];
for (const suffix of ['', ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `_${n}`)]) {
  const credId = (process.env[`NIPA_APP_CRED_ID${suffix}`] || '').trim();
  const credSecret = process.env[`NIPA_APP_CRED_SECRET${suffix}`] || '';
  if (credId && credSecret) envCreds.push({ name: `NIPA_APP_CRED_ID${suffix}`, credId, credSecret, lastTry: 0, error: null, pid: null });
}

// project ที่ผู้ใช้เคยเชื่อมต่อแล้วเลือก "จำไว้" (เข้ารหัสด้วย Windows — lib/saved-projects.js)
for (const sc of savedProjects.list()) {
  if (envCreds.some((e) => e.credId === sc.credId)) continue;
  envCreds.push({ name: `บันทึกไว้: ${sc.name || sc.credId.slice(0, 8)}`, credId: sc.credId, credSecret: sc.secret, lastTry: 0, error: null, pid: null, saved: true });
}

let envConnecting = null;
// เชื่อมต่อ credential จาก .env ที่ยังไม่สำเร็จ (ลองใหม่ได้ทุก ENV_RETRY_MS ถ้าเคยล้มเหลว)
function ensureEnvProjects() {
  if (envConnecting) return envConnecting;
  const todo = envCreds.filter((e) => !e.pid && Date.now() - e.lastTry > ENV_RETRY_MS);
  if (!todo.length) return Promise.resolve();
  envConnecting = Promise.all(todo.map(async (e) => {
    e.lastTry = Date.now();
    const client = new OpenStackClient({ authUrl: AUTH_URL, credId: e.credId, credSecret: e.credSecret, region: NIPA_REGION });
    try {
      await client.authenticate();
      e.pid = client.info.project.id;
      e.error = null;
      client.fromEnv = e.saved ? null : e.name;
      envProjects.set(e.pid, client);
      console.log(`[nipa] เชื่อมต่อ project ${client.info.project.name} จาก ${e.saved ? 'ที่บันทึกไว้' : e.name} แล้ว`);
    } catch (err) {
      e.error = err.message;
      console.warn(`[nipa] เชื่อมต่อ ${e.name} ไม่ได้: ${err.message}`);
    }
  })).finally(() => { envConnecting = null; });
  return envConnecting;
}

// project ที่ session นี้ใช้ได้: ที่เชื่อมต่อเองใน session + จาก .env (ของ session ทับถ้า id ซ้ำ)
function visibleProjects(s) {
  const m = new Map(envProjects);
  if (s) for (const [pid, c] of s.projects) m.set(pid, c);
  return m;
}

function getClient(req, res) {
  const s = getSession(req, res, true); // ต้องมี session เสมอ — เก็บ plan ของการเปลี่ยนแปลง
  const c = visibleProjects(s).get(req.params.pid);
  if (!c) throw new HttpError(401, 'ยังไม่ได้เชื่อมต่อ project นี้ หรือ session หมดอายุ — เพิ่ม Application Credential ใหม่');
  return { s, c };
}

// ================================================================ audit
function webUser(req) {
  const [type, b64] = (req.headers.authorization || '').split(' ');
  if (type === 'Basic' && b64) {
    const d = Buffer.from(b64, 'base64').toString('utf8');
    return d.slice(0, d.indexOf(':')) || 'unknown';
  }
  return 'local';
}

function audit(entry) {
  try {
    fs.mkdirSync(path.dirname(AUDIT_FILE), { recursive: true });
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch (e) {
    console.error('[audit] เขียน audit log ไม่ได้:', e.message);
  }
}

function readAudit(projectIds, limit) {
  let text = '';
  try { text = fs.readFileSync(AUDIT_FILE, 'utf8'); } catch { return []; }
  const out = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    try {
      const e = JSON.parse(lines[i]);
      if (projectIds.has(e.projectId)) out.push(e);
    } catch { /* ข้ามบรรทัดเสีย */ }
  }
  return out;
}

// ================================================================ rules
const PROTO_NUM = { 1: 'icmp', 6: 'tcp', 17: 'udp', 58: 'ipv6-icmp' };
const PORT_PROTOCOLS = new Set(['tcp', 'udp']);
const SENSITIVE_PORTS = new Map([
  [22, 'SSH'], [23, 'Telnet'], [3389, 'RDP'], [3306, 'MySQL'], [5432, 'PostgreSQL'], [1433, 'MSSQL'],
  [27017, 'MongoDB'], [6379, 'Redis'], [9200, 'Elasticsearch'], [10050, 'Zabbix agent'], [10051, 'Zabbix trapper'],
  [2375, 'Docker API'], [5900, 'VNC'], [445, 'SMB'], [11211, 'Memcached'],
]);

function normProto(p) {
  if (p == null || p === '' || p === 'any') return 'any';
  const s = String(p).toLowerCase();
  return PROTO_NUM[s] || s;
}
function normRemote(r) {
  if (!r || r === '0.0.0.0/0' || r === '::/0') return 'any';
  return r.toLowerCase();
}
// Nipa คืน rule แบบ "ทุก port" เป็น 0-65535 (หรือ 1-65535) — ถือว่าเท่ากับไม่ระบุ port
function normPorts(r) {
  const proto = normProto(r.protocol);
  let min = r.port_range_min == null ? null : Number(r.port_range_min);
  let max = r.port_range_max == null ? null : Number(r.port_range_max);
  if (!PORT_PROTOCOLS.has(proto)) { min = null; max = null; }
  if (min != null && min <= 1 && max === 65535) { min = null; max = null; }
  return { min, max };
}
function ruleKey(r) {
  const p = normPorts(r);
  return [
    r.direction, r.ethertype, normProto(r.protocol),
    p.min == null ? '' : p.min, p.max == null ? '' : p.max,
    r.remote_group_id ? '' : normRemote(r.remote_ip_prefix), r.remote_group_id || '',
  ].join('|');
}
function publicRule(r) {
  const p = normPorts(r);
  return {
    id: r.id,
    direction: r.direction,
    ethertype: r.ethertype,
    protocol: normProto(r.protocol),
    portMin: p.min,
    portMax: p.max,
    remote: r.remote_group_id ? null : (r.remote_ip_prefix || null),
    remoteGroupId: r.remote_group_id || null,
    description: r.description || '',
  };
}

function ipv4ToInt(ip) { return ip.split('.').reduce((a, o) => (a * 256) + Number(o), 0); }
function intToIpv4(n) { return [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.'); }

// คืน { cidr, ethertype } หรือ throw
function parseRemote(input) {
  const s = String(input).trim();
  let m = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/);
  if (m) {
    if (m[1].split('.').some((o) => Number(o) > 255)) throw new HttpError(400, `IP ไม่ถูกต้อง: ${s}`);
    const bits = m[2] == null ? 32 : Number(m[2]);
    if (bits > 32) throw new HttpError(400, `mask ไม่ถูกต้อง: ${s}`);
    const size = 2 ** (32 - bits);
    const net = Math.floor(ipv4ToInt(m[1]) / size) * size; // ปัด host bits ทิ้ง
    return { cidr: `${intToIpv4(net)}/${bits}`, ethertype: 'IPv4' };
  }
  m = s.match(/^([0-9a-fA-F:]+)(?:\/(\d{1,3}))?$/);
  if (m && m[1].includes(':')) {
    const bits = m[2] == null ? 128 : Number(m[2]);
    if (bits > 128) throw new HttpError(400, `mask ไม่ถูกต้อง: ${s}`);
    return { cidr: `${m[1].toLowerCase()}/${bits}`, ethertype: 'IPv6' };
  }
  throw new HttpError(400, `remote ต้องเป็น IP หรือ CIDR เช่น 10.0.0.5 หรือ 10.0.0.0/24 — ได้รับ '${s}'`);
}

function parsePorts(proto, ports) {
  const s = String(ports == null ? '' : ports).trim();
  if (!PORT_PROTOCOLS.has(proto)) {
    if (s) throw new HttpError(400, `protocol ${proto} ระบุ port ไม่ได้`);
    return { min: null, max: null };
  }
  if (!s || s === '*' || s.toLowerCase() === 'all') return { min: null, max: null };
  const m = s.match(/^(\d{1,5})(?:\s*[-:]\s*(\d{1,5}))?$/);
  if (!m) throw new HttpError(400, `port ไม่ถูกต้อง: '${s}' (ใช้ 22 หรือ 10050-10051)`);
  const min = Number(m[1]);
  const max = m[2] == null ? min : Number(m[2]);
  if (min < 1 || max > 65535 || min > max) throw new HttpError(400, `port ต้องอยู่ใน 1-65535 และ ต้น ≤ ปลาย: '${s}'`);
  return { min, max };
}

// spec จากหน้าเว็บ -> rule ของ Neutron (1 remote = 1 rule)
function expandSpecs(specs) {
  if (!Array.isArray(specs) || !specs.length) throw new HttpError(400, 'ยังไม่ได้ระบุ rule');
  if (specs.length > 50) throw new HttpError(400, 'ระบุได้ไม่เกิน 50 แถวต่อครั้ง');
  const out = [];
  specs.forEach((sp, i) => {
    const row = `แถว ${i + 1}: `;
    const direction = sp.direction === 'egress' ? 'egress' : sp.direction === 'ingress' ? 'ingress' : null;
    if (!direction) throw new HttpError(400, `${row}direction ต้องเป็น ingress หรือ egress`);
    const proto = normProto(sp.protocol);
    if (!['tcp', 'udp', 'icmp', 'any'].includes(proto)) throw new HttpError(400, `${row}protocol ต้องเป็น tcp / udp / icmp / any`);
    let ports;
    try { ports = parsePorts(proto, sp.ports); } catch (e) { throw new HttpError(400, row + e.message); }
    const remotes = (Array.isArray(sp.remotes) ? sp.remotes : String(sp.remotes || '').split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
    if (!remotes.length) throw new HttpError(400, `${row}ต้องระบุ remote (IP/CIDR) อย่างน้อย 1 ค่า — ถ้าต้องการเปิดให้ทุกที่ใส่ 0.0.0.0/0`);
    if (remotes.length > 50) throw new HttpError(400, `${row}remote ได้ไม่เกิน 50 ค่าต่อแถว`);
    const description = String(sp.description || '').trim().slice(0, 255);
    for (const r of remotes) {
      let parsed;
      try { parsed = parseRemote(r); } catch (e) { throw new HttpError(400, row + e.message); }
      out.push({
        direction,
        ethertype: parsed.ethertype,
        protocol: proto === 'any' ? null : proto,
        port_range_min: ports.min,
        port_range_max: ports.max,
        remote_ip_prefix: parsed.cidr,
        description,
      });
    }
  });
  return out;
}

function ruleWarnings(rule) {
  const w = [];
  if (rule.direction !== 'ingress' || normRemote(rule.remote_ip_prefix) !== 'any') return w;
  const proto = normProto(rule.protocol);
  const np = normPorts(rule);
  if (proto === 'any') w.push('เปิดทุก protocol / port All ให้ทุก IP บนอินเทอร์เน็ต');
  else if (PORT_PROTOCOLS.has(proto) && np.min == null) w.push(`เปิด ${proto.toUpperCase()} port All ให้ทุก IP บนอินเทอร์เน็ต`);
  else if (PORT_PROTOCOLS.has(proto)) {
    for (const [p, name] of SENSITIVE_PORTS) {
      if (p >= np.min && p <= np.max) w.push(`เปิด ${name} (${p}) ให้ทุก IP บนอินเทอร์เน็ต`);
    }
  }
  return w;
}

function describeRule(r) {
  const proto = normProto(r.protocol);
  const np = normPorts(r);
  let ports = '';
  if (PORT_PROTOCOLS.has(proto)) {
    ports = np.min == null ? ' All' : np.min === np.max ? ` ${np.min}` : ` ${np.min}-${np.max}`;
  }
  const remote = r.remote_group_id ? `group ${r.remote_group_id.slice(0, 8)}` : (normRemote(r.remote_ip_prefix) === 'any' ? `ทุก IP (${r.ethertype})` : r.remote_ip_prefix);
  return `${r.direction === 'ingress' ? 'IN ' : 'OUT'} ${proto === 'any' ? 'ทุก protocol' : proto.toUpperCase()}${ports} ${r.direction === 'ingress' ? 'จาก' : 'ไป'} ${remote}`;
}

// ================================================================ data loaders
// เครื่อง + port + floating IP ของ project (ใช้ทั้งหน้า Zabbix และ Security Groups)
async function loadInventory(c) {
  const pid = c.info.project.id;
  const [portRes, srvRes, fipRes, netRes] = await Promise.allSettled([
    c.request('network', 'GET', '/ports', { query: new URLSearchParams([['project_id', pid], ...['id', 'name', 'device_id', 'device_owner', 'network_id', 'security_groups', 'fixed_ips', 'port_security_enabled'].map((f) => ['fields', f])]) }),
    c.request('compute', 'GET', '/servers/detail', { query: { limit: '1000' } }),
    c.request('network', 'GET', '/floatingips', { query: new URLSearchParams([['project_id', pid], ...['floating_ip_address', 'port_id', 'fixed_ip_address'].map((f) => ['fields', f])]) }),
    // ชื่อ network ของแต่ละ NIC (ไว้แยกว่า IP ไหนอยู่วงไหน) — โหลดไม่ได้ก็แสดงแค่ IP
    c.request('network', 'GET', '/networks', { query: new URLSearchParams([['fields', 'id'], ['fields', 'name']]) }),
  ]);
  const netName = new Map(netRes.status === 'fulfilled' ? (netRes.value.networks || []).map((n) => [n.id, n.name]) : []);

  // floating IP แยกตาม port
  const fipByPort = new Map();
  if (fipRes.status === 'fulfilled') {
    for (const f of fipRes.value.floatingips || []) {
      if (!f.port_id || !f.floating_ip_address) continue;
      if (!fipByPort.has(f.port_id)) fipByPort.set(f.port_id, []);
      fipByPort.get(f.port_id).push(f.floating_ip_address);
    }
  }

  const servers = new Map(); // serverId -> { id, name, status, ports:[], novaPublic:[] }
  if (srvRes.status === 'fulfilled') {
    for (const s of srvRes.value.servers || []) {
      // บาง cloud ใส่ floating IP ไว้ใน addresses ของ Nova ด้วย — ใช้เป็นตัวสำรอง
      const novaPublic = [];
      for (const list of Object.values(s.addresses || {})) {
        for (const a of list || []) if (a['OS-EXT-IPS:type'] === 'floating' && a.addr) novaPublic.push(a.addr);
      }
      // os / image ใช้แยกเครื่อง Windows ในหน้า Zabbix ( metadata.os_type = windows | linux )
      const meta = s.metadata || {};
      const os = String(meta.os_type || '').toLowerCase() || null;
      const image = meta.image_name || (s.image && (s.image.name || s.image.id)) || null;
      servers.set(s.id, { id: s.id, name: s.name, status: s.status, created: s.created || null, os, image, ports: [], novaPublic });
    }
  }

  const ports = portRes.status === 'fulfilled' ? portRes.value.ports || [] : [];
  for (const p of ports) {
    if (!(p.device_owner || '').startsWith('compute:') || !p.device_id) continue;
    // port ค้างของเครื่องที่ไม่มีใน Nova แล้วจะถูกข้าม (ถ้าโหลดรายชื่อเครื่องไม่ได้ ใช้ id แทนชื่อ)
    if (!servers.has(p.device_id)) {
      if (srvRes.status === 'fulfilled') continue;
      servers.set(p.device_id, { id: p.device_id, name: p.device_id.slice(0, 8), status: null, created: null, ports: [], novaPublic: [] });
    }
    servers.get(p.device_id).ports.push({
      id: p.id,
      name: p.name || '',
      network: netName.get(p.network_id) || null,
      ips: (p.fixed_ips || []).map((x) => x.ip_address),
      publicIps: fipByPort.get(p.id) || [],
      securityGroups: p.security_groups || [],
      portSecurity: p.port_security_enabled !== false,
    });
  }

  const list = [...servers.values()].map(({ novaPublic, ...s }) => {
    const known = new Set(s.ports.flatMap((pt) => pt.publicIps));
    return { ...s, extraPublicIps: novaPublic.filter((ip) => !known.has(ip)) };
  }).sort((a, b) => a.name.localeCompare(b.name));

  return {
    ports,
    servers: list,
    portsKnown: portRes.status === 'fulfilled',
    serversKnown: srvRes.status === 'fulfilled',
    floatingKnown: fipRes.status === 'fulfilled',
    errors: [portRes, srvRes, fipRes].filter((r) => r.status === 'rejected').map((r) => r.reason.message),
  };
}

// เฉพาะ port (พอสำหรับนับว่า group ผูกกับเครื่องไหน) — ไม่ดึงรายชื่อเครื่องจาก Nova / floating IP / network ซึ่งช้ากว่ามาก
async function loadPortUsage(c) {
  const pid = c.info.project.id;
  try {
    const r = await c.request('network', 'GET', '/ports', { query: new URLSearchParams([['project_id', pid], ...['id', 'device_id', 'device_owner', 'security_groups'].map((f) => ['fields', f])]) });
    return { ports: r.ports || [], servers: [], portsKnown: true, serversKnown: false, floatingKnown: false, errors: [] };
  } catch (e) {
    return { ports: [], servers: [], portsKnown: false, serversKnown: false, floatingKnown: false, errors: [e.message] };
  }
}

// light: ใช้กับ plan ของ rule / ลบ group ซึ่งใช้แค่ id ของเครื่องที่ผูก group (ไม่ต้องมีชื่อ / IP ของเครื่อง)
async function loadGroups(c, { light = false } = {}) {
  const pid = c.info.project.id;
  const [sgRes, inv] = await Promise.all([
    c.request('network', 'GET', '/security-groups', { query: { project_id: pid } }).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })),
    light ? loadPortUsage(c) : loadInventory(c),
  ]);
  if (!sgRes.ok) throw sgRes.e;

  const serverName = new Map(inv.servers.map((s) => [s.id, s.name]));
  const usage = new Map(); // sgId -> { ports, servers:Set }
  for (const p of inv.ports) {
    for (const sg of p.security_groups || []) {
      if (!usage.has(sg)) usage.set(sg, { ports: 0, servers: new Set() });
      const u = usage.get(sg);
      u.ports++;
      if ((p.device_owner || '').startsWith('compute:') && p.device_id) u.servers.add(p.device_id);
    }
  }

  const groups = (sgRes.v.security_groups || []).map((g) => {
    const u = usage.get(g.id);
    return {
      id: g.id,
      name: g.name,
      description: g.description || '',
      stateful: g.stateful !== false,
      rules: (g.security_group_rules || []).map(publicRule),
      _raw: g,
      usage: u ? {
        ports: u.ports,
        servers: [...u.servers].map((id) => ({ id, name: serverName.get(id) || id.slice(0, 8) })).sort((a, b) => a.name.localeCompare(b.name)),
      } : { ports: 0, servers: [] },
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  return {
    groups,
    // เครื่องที่ไม่มี port เลย ใส่ security group ไม่ได้ — ไม่ต้องแสดง
    servers: inv.servers.filter((s) => s.ports.length),
    usageKnown: inv.portsKnown,
    serversKnown: inv.serversKnown,
  };
}

function stripRaw(groups) {
  return groups.map(({ _raw, ...g }) => g);
}

// ใส่ / เอา security group ออก: เลือกเป็นราย port (= ราย IP / NIC) ด้วย portIds
// หรือทั้งเครื่องด้วย serverIds (ทุก port ของเครื่อง) — group อื่นของ port ไม่ถูกแตะ
function buildAttachPlan(c, data, body) {
  const detach = body.action === 'detach';
  const groupIds = [...new Set((Array.isArray(body.groupIds) ? body.groupIds : []).map(String))];
  const serverIds = [...new Set((Array.isArray(body.serverIds) ? body.serverIds : []).map(String))];
  const portIds = [...new Set((Array.isArray(body.portIds) ? body.portIds : []).map(String))];
  if (!groupIds.length) throw new HttpError(400, 'ยังไม่ได้เลือก security group');
  if (!serverIds.length && !portIds.length) throw new HttpError(400, 'ยังไม่ได้เลือกเครื่อง / IP');
  if (groupIds.length > 20) throw new HttpError(400, 'เลือกได้ไม่เกิน 20 groups ต่อครั้ง');
  if (serverIds.length > 200) throw new HttpError(400, 'เลือกได้ไม่เกิน 200 เครื่องต่อครั้ง');
  if (portIds.length > 400) throw new HttpError(400, 'เลือกได้ไม่เกิน 400 IP ต่อครั้ง');
  if (!data.usageKnown) throw new HttpError(502, 'โหลดรายการ port ไม่ได้ — ลองใหม่อีกครั้ง');

  const groupById = new Map(data.groups.map((g) => [g.id, g]));
  const serverById = new Map(data.servers.map((s) => [s.id, s]));
  const groups = groupIds.map((id) => {
    const g = groupById.get(id);
    if (!g) throw new HttpError(404, `ไม่พบ security group ${id} ใน project นี้ (อาจถูกลบไปแล้ว — กดรีเฟรช)`);
    return g;
  });
  const groupNames = groups.map((g) => g.name).join(', ');

  // port ที่จะทำ: ตามที่เลือกราย IP (ต้องเป็น port ของเครื่องใน project นี้) หรือทุก port ของเครื่องที่เลือก
  const portOwner = new Map();
  for (const s of data.servers) for (const p of s.ports) portOwner.set(p.id, { s, p });
  const targets = [];
  for (const pid of portIds) {
    const t = portOwner.get(pid);
    if (!t) throw new HttpError(404, `ไม่พบ port / IP ${pid.slice(0, 8)} ในเครื่องของ project นี้ (อาจถูกลบไปแล้ว — กดรีเฟรช)`);
    targets.push(t);
  }
  for (const sid of serverIds) {
    const s = serverById.get(sid);
    if (!s) throw new HttpError(404, `ไม่พบเครื่อง ${sid} ใน project นี้ (อาจถูกลบไปแล้ว — กดรีเฟรช)`);
    for (const p of s.ports) if (!targets.some((t) => t.p.id === p.id)) targets.push({ s, p });
  }

  const items = [];
  const warnings = new Set();
  for (const { s, p } of targets) {
    const where = `${p.network ? `${p.network} · ` : ''}${p.ips.length ? p.ips.join(', ') : `port ${p.id.slice(0, 8)}`}`;
    // แสดงผลจัดกลุ่มตามเครื่อง (groupId/groupName ใช้เป็นหัวข้อในหน้า plan)
    const base = { groupId: s.id, groupName: s.name, serverId: s.id, serverName: s.name, portId: p.id };
    if (detach) {
      const hit = groups.filter((g) => p.securityGroups.includes(g.id));
      if (!hit.length) {
        items.push({ ...base, op: 'skip', text: `${where} → ${groupNames}`, reason: 'ไม่มี group นี้' });
        continue;
      }
      const w = [];
      if (hit.length === p.securityGroups.length) {
        w.push(`${s.name} (${where}) จะไม่เหลือ security group เลย — traffic ขาเข้าทั้งหมดของ port นี้จะถูกบล็อก`);
      }
      w.forEach((x) => warnings.add(x));
      items.push({ ...base, op: 'remove', removeGroupIds: hit.map((g) => g.id), text: `${where} → ${hit.map((g) => g.name).join(', ')}`, warnings: w });
      continue;
    }
    if (!p.portSecurity) {
      items.push({ ...base, op: 'skip', text: `${where} ← ${groupNames}`, reason: 'port นี้ปิด port security — ใส่ security group ไม่ได้' });
      continue;
    }
    const missing = groups.filter((g) => !p.securityGroups.includes(g.id));
    if (!missing.length) {
      items.push({ ...base, op: 'skip', text: `${where} ← ${groupNames}`, reason: 'มี group นี้อยู่แล้ว' });
      continue;
    }
    const w = missing.filter((g) => g.rules.some((r) => {
      const raw = { direction: r.direction, remote_ip_prefix: r.remote, ethertype: r.ethertype, protocol: r.protocol === 'any' ? null : r.protocol, port_range_min: r.portMin, port_range_max: r.portMax };
      return !r.remoteGroupId && ruleWarnings(raw).length > 0;
    })).map((g) => `group ${g.name} เปิด port ให้ทุก IP บนอินเทอร์เน็ต — เครื่องที่ใส่จะถูกเปิดตามไปด้วย`);
    w.forEach((x) => warnings.add(x));
    items.push({ ...base, op: 'add', addGroupIds: missing.map((g) => g.id), text: `${where} ← ${missing.map((g) => g.name).join(', ')}`, warnings: w });
  }

  const counts = { add: 0, remove: 0, skip: 0 };
  items.forEach((i) => { counts[i.op]++; });
  const affected = new Set(items.filter((i) => i.op !== 'skip').map((i) => i.serverId));
  const affectedPorts = items.filter((i) => i.op !== 'skip').length;
  if (detach && affected.size) warnings.add(`การเอา group ออกมีผลทันทีกับ ${affected.size} เครื่อง — traffic ที่ group นี้เคยอนุญาตจะถูกบล็อก ถ้าไม่มี group อื่นอนุญาตไว้`);
  return {
    id: crypto.randomBytes(8).toString('hex'),
    createdAt: Date.now(),
    projectId: c.info.project.id,
    projectName: c.info.project.name,
    action: detach ? 'detach' : 'attach',
    items,
    counts,
    warnings: [...warnings],
    affectedServers: affected.size,
    affectedPorts,
    groupCount: groups.length,
    groupNames: groups.map((g) => g.name),
    // detach มีคำเตือนเสมอ — ยืนยันด้วยการพิมพ์เฉพาะตอนเครื่องเยอะ หรือ port จะไม่เหลือ group
    requireTyped: affected.size >= 10 || (detach ? items.some((i) => (i.warnings || []).length) : warnings.size > 0),
  };
}

// ================================================================ plan / apply
function buildPlan(c, groups, body) {
  const action = body.action;
  const ids = Array.isArray(body.groupIds) ? body.groupIds.map(String) : [];
  const byId = new Map(groups.map((g) => [g.id, g]));
  const items = [];   // { groupId, groupName, op:'add'|'remove'|'skip', rule (neutron form), ruleId?, text, warnings[] , reason? }
  const warnings = new Set();

  if (action === 'add' || action === 'remove-match') {
    if (!ids.length) throw new HttpError(400, 'ยังไม่ได้เลือก security group');
    if (ids.length > 100) throw new HttpError(400, 'เลือกได้ไม่เกิน 100 groups ต่อครั้ง');
    const rules = expandSpecs(body.rules);
    for (const gid of ids) {
      const g = byId.get(gid);
      if (!g) throw new HttpError(404, `ไม่พบ security group ${gid} ใน project นี้ (อาจถูกลบไปแล้ว — กดรีเฟรช)`);
      const existing = new Map(g._raw.security_group_rules.map((r) => [ruleKey(r), r]));
      const seen = new Set();
      for (const r of rules) {
        const key = ruleKey(r);
        if (seen.has(key)) continue;
        seen.add(key);
        if (action === 'add') {
          if (existing.has(key)) {
            items.push({ groupId: g.id, groupName: g.name, op: 'skip', text: describeRule(r), reason: 'มี rule นี้อยู่แล้ว' });
          } else {
            const w = ruleWarnings(r);
            w.forEach((x) => warnings.add(x));
            items.push({ groupId: g.id, groupName: g.name, op: 'add', rule: { ...r, security_group_id: g.id }, text: describeRule(r), warnings: w });
          }
        } else {
          const hit = existing.get(key);
          if (hit) items.push({ groupId: g.id, groupName: g.name, op: 'remove', ruleId: hit.id, text: describeRule(hit), warnings: [] });
          else items.push({ groupId: g.id, groupName: g.name, op: 'skip', text: describeRule(r), reason: 'ไม่มี rule นี้ใน group' });
        }
      }
    }
  } else if (action === 'remove-ids') {
    const ruleIds = new Set((Array.isArray(body.ruleIds) ? body.ruleIds : []).map(String));
    if (!ruleIds.size) throw new HttpError(400, 'ยังไม่ได้เลือก rule ที่จะลบ');
    for (const g of groups) {
      for (const r of g._raw.security_group_rules) {
        if (ruleIds.has(r.id)) {
          items.push({ groupId: g.id, groupName: g.name, op: 'remove', ruleId: r.id, text: describeRule(r), warnings: [] });
          ruleIds.delete(r.id);
        }
      }
    }
    if (ruleIds.size) throw new HttpError(404, `ไม่พบ rule ${ruleIds.size} รายการ (อาจถูกลบไปแล้ว — กดรีเฟรช)`);
  } else {
    throw new HttpError(400, 'action ไม่ถูกต้อง');
  }

  // คำเตือนเรื่องการลบ
  const removing = items.filter((i) => i.op === 'remove');
  if (removing.length) {
    const affected = new Set();
    for (const i of removing) {
      const g = byId.get(i.groupId);
      g.usage.servers.forEach((s) => affected.add(s.id));
      const raw = g._raw.security_group_rules.find((r) => r.id === i.ruleId);
      if (raw && raw.direction === 'egress' && normProto(raw.protocol) === 'any' && normRemote(raw.remote_ip_prefix) === 'any') {
        const w = `ลบ rule ขาออกทั้งหมด (${raw.ethertype}) ของ ${g.name} — เครื่องที่ใช้ group นี้อาจออกอินเทอร์เน็ต/อัปเดต package ไม่ได้`;
        i.warnings.push(w);
        warnings.add(w);
      }
    }
    if (affected.size) warnings.add(`การลบมีผลทันทีกับ ${affected.size} เครื่องที่ใช้ group เหล่านี้`);
  }

  const affectedServers = new Set();
  for (const i of items) if (i.op !== 'skip') byId.get(i.groupId).usage.servers.forEach((s) => affectedServers.add(s.id));

  const counts = { add: 0, remove: 0, skip: 0 };
  items.forEach((i) => { counts[i.op]++; });

  return {
    id: crypto.randomBytes(8).toString('hex'),
    createdAt: Date.now(),
    projectId: c.info.project.id,
    projectName: c.info.project.name,
    action,
    items,
    counts,
    warnings: [...warnings],
    affectedServers: affectedServers.size,
    groupCount: new Set(items.map((i) => i.groupId)).size,
    // ต้องพิมพ์ชื่อ project ยืนยันเมื่อเปลี่ยนเยอะ หรือมีความเสี่ยง
    requireTyped: warnings.size > 0 || counts.add + counts.remove >= 10,
  };
}

function publicPlan(p) {
  return {
    id: p.id,
    action: p.action,
    projectName: p.projectName,
    counts: p.counts,
    warnings: p.warnings,
    affectedServers: p.affectedServers,
    groupCount: p.groupCount,
    groupNames: p.groupNames || null,
    requireTyped: p.requireTyped,
    expiresAt: p.createdAt + PLAN_TTL_MS,
    items: p.items.map((i, idx) => ({ idx, groupId: i.groupId, groupName: i.groupName, op: i.op, text: i.text, reason: i.reason || null, warnings: i.warnings || [] })),
  };
}

async function runLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function applyPlan(c, plan) {
  const todo = plan.items.map((it, idx) => ({ it, idx })).filter((x) => x.it.op !== 'skip');
  return runLimited(todo, APPLY_CONCURRENCY, async ({ it, idx }) => {
    try {
      if (it.portId) {
        // อ่าน group ล่าสุดของ port ก่อน แล้วรวมกัน — ไม่ทับ group ที่มีคนเพิ่มหลังทำ plan
        const cur = await c.request('network', 'GET', `/ports/${encodeURIComponent(it.portId)}`);
        const have = cur.port.security_groups || [];
        if (it.removeGroupIds) {
          const keep = have.filter((g) => !it.removeGroupIds.includes(g));
          if (keep.length === have.length) return { idx, ok: true, note: 'ไม่มี group นี้แล้ว (ถูกเอาออกก่อนหน้านี้)' };
          await c.request('network', 'PUT', `/ports/${encodeURIComponent(it.portId)}`, { body: { port: { security_groups: keep } } });
          return { idx, ok: true };
        }
        const add = it.addGroupIds.filter((g) => !have.includes(g));
        if (!add.length) return { idx, ok: true, note: 'มี group นี้อยู่แล้ว (ถูกเพิ่มก่อนหน้านี้)' };
        await c.request('network', 'PUT', `/ports/${encodeURIComponent(it.portId)}`, { body: { port: { security_groups: [...have, ...add] } } });
        return { idx, ok: true };
      }
      if (it.op === 'add') {
        const r = await c.request('network', 'POST', '/security-group-rules', { body: { security_group_rule: it.rule } });
        return { idx, ok: true, ruleId: r.security_group_rule.id };
      }
      await c.request('network', 'DELETE', `/security-group-rules/${encodeURIComponent(it.ruleId)}`);
      return { idx, ok: true, ruleId: it.ruleId };
    } catch (e) {
      // rule ซ้ำ (มีคนเพิ่มไปก่อน) / ถูกลบไปแล้ว — ถือว่าได้ผลตามที่ต้องการ
      if (it.op === 'add' && e.status === 409) return { idx, ok: true, note: 'มีอยู่แล้ว (ถูกเพิ่มก่อนหน้านี้)' };
      if (it.op === 'remove' && e.status === 404) return { idx, ok: true, note: 'ถูกลบไปแล้วก่อนหน้านี้' };
      return { idx, ok: false, error: e.message };
    }
  });
}

// ================================================================ router
function createNipaRouter() {
  const router = express.Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // คำสั่งที่เปลี่ยนแปลงต้องเป็น JSON เท่านั้น (กัน cross-site form post)
  router.use((req, _res, next) => {
    if (req.method !== 'GET' && req.method !== 'DELETE' && !req.is('application/json')) return next(new HttpError(415, 'ต้องส่งเป็น application/json'));
    next();
  });

  router.get('/config', (_req, res) => res.json({ authUrl: AUTH_URL, canRemember: savedProjects.available() }));

  router.get('/projects', wrap(async (req, res) => {
    await ensureEnvProjects();
    const s = getSession(req, res, false);
    res.json({
      projects: [...visibleProjects(s).values()].map(projectSummary),
      envErrors: envCreds.filter((e) => e.error).map((e) => ({ name: e.name, error: e.error, saved: Boolean(e.saved), credId: e.saved ? e.credId : null })),
    });
  }));

  router.post('/projects', wrap(async (req, res) => {
    const credId = String((req.body && req.body.credId) || '').trim();
    const credSecret = String((req.body && req.body.credSecret) || '');
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(credId)) throw new HttpError(400, 'Application Credential ID ไม่ถูกต้อง');
    if (!credSecret || credSecret.length > 512 || /[\r\n]/.test(credSecret)) throw new HttpError(400, 'กรุณากรอก Application Credential Secret');

    const client = new OpenStackClient({ authUrl: AUTH_URL, credId, credSecret, region: NIPA_REGION });
    try {
      await client.authenticate();
    } catch (e) {
      throw new HttpError(e.status === 401 ? 401 : 502, e.message);
    }
    const s = getSession(req, res, true);
    const pid = client.info.project.id;
    const old = s.projects.get(pid);
    if (old) old.revoke();
    s.projects.set(pid, client);
    // จำไว้ในเครื่องถ้าผู้ใช้ไม่ปิด (ค่าเริ่มต้น = จำ) และเครื่องนี้เข้ารหัสได้
    const remember = !(req.body && req.body.remember === false);
    const remembered = remember && savedProjects.add({ name: client.info.project.name, credId, secret: credSecret });
    audit({ action: 'connect', webUser: webUser(req), nipaUser: client.info.user.name, projectId: pid, projectName: client.info.project.name, appCred: client.info.appCred && client.info.appCred.name, remembered });
    res.status(201).json({ project: projectSummary(client), replaced: Boolean(old), remembered });
  }));

  router.delete('/projects/:pid', wrap(async (req, res) => {
    const s = getSession(req, res, false);
    const c = (s && s.projects.get(req.params.pid)) || null;
    const fromStore = envProjects.get(req.params.pid);
    if (!c && fromStore && fromStore.credId && savedProjects.has(fromStore.credId)) { // project ที่โหลดจากที่บันทึกไว้ตอนเปิดโปรแกรม
      savedProjects.remove(fromStore.credId);
      envProjects.delete(req.params.pid);
      const i = envCreds.findIndex((e) => e.credId === fromStore.credId);
      if (i >= 0) envCreds.splice(i, 1);
      await fromStore.revoke();
      return res.json({ ok: true });
    }
    if (!c && envProjects.has(req.params.pid)) throw new HttpError(400, 'project นี้เชื่อมต่อจาก .env — ลบ credential ออกจาก .env แล้ว restart server ถ้าไม่ต้องการใช้');
    if (!c) throw new HttpError(404, 'ไม่พบ project นี้ใน session');
    s.projects.delete(req.params.pid);
    for (const [id, p] of s.plans) if (p.projectId === req.params.pid) s.plans.delete(id);
    if (c.credId) {
      savedProjects.remove(c.credId);
      const i = envCreds.findIndex((e) => e.saved && e.credId === c.credId);
      if (i >= 0) { envProjects.delete(envCreds[i].pid); envCreds.splice(i, 1); }
    }
    await c.revoke();
    res.json({ ok: true });
  }));

  router.delete('/saved/:credId', wrap(async (req, res) => {
    const credId = String(req.params.credId || '');
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(credId)) throw new HttpError(400, 'credential id ไม่ถูกต้อง');
    const had = savedProjects.remove(credId);
    const i = envCreds.findIndex((e) => e.saved && e.credId === credId);
    if (i >= 0) { if (envCreds[i].pid) envProjects.delete(envCreds[i].pid); envCreds.splice(i, 1); }
    if (!had && i < 0) throw new HttpError(404, 'ไม่พบรายการที่บันทึกไว้');
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------------- config ไฟล์ (ส่งออก / นำเข้า)
  // ไฟล์มี secret (credential ของ project, Zabbix API token, SSH password) — ผู้ใช้ต้องเก็บเอง
  // ส่งออกเฉพาะ project ที่เชื่อมต่อใน session นี้ (ของ .env อยู่ใน .env อยู่แล้ว)
  router.post('/config/export', wrap(async (req, res) => {
    const s = getSession(req, res, false);
    const settings = loadSettings();
    const { fingerprint, ...adminHost } = settings.adminHost; // host key เป็นของเครื่องนี้ ให้จำใหม่ตอนเชื่อมต่อ
    const secrets = {};
    if (getSecret('zabbixApiToken')) secrets.zabbixApiToken = getSecret('zabbixApiToken');
    if (getSecret('adminSshPassword')) secrets.adminSshPassword = getSecret('adminSshPassword');
    res.json({
      format: CONFIG_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: { ...settings, adminHost },
      secrets,
      projects: (() => {
        const out = s ? [...s.projects.values()].map((c) => ({ name: c.info.project.name, credId: c.credId, credSecret: c.credSecret })) : [];
        for (const sc of savedProjects.list()) if (!out.some((p) => p.credId === sc.credId)) out.push({ name: sc.name, credId: sc.credId, credSecret: sc.secret });
        return out;
      })(),
    });
  }));

  router.post('/config/import', wrap(async (req, res) => {
    const b = req.body;
    if (!b || b.format !== CONFIG_FORMAT) throw new HttpError(400, 'ไฟล์นี้ไม่ใช่ config ของ Migration tools');
    if (b.version !== 1) throw new HttpError(400, `ไม่รองรับ config version ${b.version}`);
    const projects = Array.isArray(b.projects) ? b.projects : [];
    if (projects.length > 50) throw new HttpError(400, 'มี project ในไฟล์มากเกินไป');
    const sec = b.secrets && typeof b.secrets === 'object' ? b.secrets : {};
    const okSecret = (v) => typeof v === 'string' && v && v.length <= 512 && !/[\r\n]/.test(v);

    // ตรวจค่าทั้งหมดก่อนเขียนอะไร — ไฟล์เสียจะได้ไม่ทับค่าเดิมครึ่ง ๆ กลาง ๆ
    const incoming = b.settings && typeof b.settings === 'object' ? { ...b.settings } : {};
    const prev = loadSettings().adminHost;
    if (incoming.adminHost && typeof incoming.adminHost === 'object') {
      const ah = incoming.adminHost;
      const same = String(ah.host || '').trim() === prev.host && Number(ah.port) === prev.port;
      incoming.adminHost = { ...ah, fingerprint: same ? prev.fingerprint : '' };
    }
    let settings;
    try { settings = saveSettings(incoming); } catch (e) { throw new HttpError(400, e.message); }
    if (okSecret(sec.zabbixApiToken) && !/\s/.test(sec.zabbixApiToken)) setSecret('zabbixApiToken', sec.zabbixApiToken);
    if (okSecret(sec.adminSshPassword)) setSecret('adminSshPassword', sec.adminSshPassword);
    zabbixApi.clearCache();

    const s = getSession(req, res, true);
    const results = [];
    for (const p of projects) {
      const label = String((p && p.name) || '').slice(0, 100);
      const credId = String((p && p.credId) || '').trim();
      const credSecret = String((p && p.credSecret) || '');
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(credId) || !okSecret(credSecret)) { results.push({ name: label, ok: false, error: 'credential ในไฟล์ไม่ถูกต้อง' }); continue; }
      const client = new OpenStackClient({ authUrl: AUTH_URL, credId, credSecret, region: NIPA_REGION });
      try {
        await client.authenticate();
        const pid = client.info.project.id;
        const old = s.projects.get(pid);
        if (old) old.revoke();
        s.projects.set(pid, client);
        savedProjects.add({ name: client.info.project.name, credId, secret: credSecret });
        audit({ action: 'connect', webUser: webUser(req), nipaUser: client.info.user.name, projectId: pid, projectName: client.info.project.name, appCred: client.info.appCred && client.info.appCred.name, via: 'config-import' });
        results.push({ name: client.info.project.name, ok: true });
      } catch (e) {
        results.push({ name: label || credId.slice(0, 8), ok: false, error: e.message });
      }
    }
    res.json({ settings, results });
  }));
  router.get('/:pid/security-groups', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const data = await loadGroups(c);
    res.json({ ...data, groups: stripRaw(data.groups), project: projectSummary(c), loadedAt: Date.now() });
  }));

  // เครื่องใน project ที่อยู่ใน Zabbix Server แล้ว (จับคู่ด้วย IP / ชื่อ) — token อยู่ฝั่ง server เท่านั้น
  router.get('/:pid/zabbix-monitor', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const url = loadSettings().zabbixApi.url;
    const token = getSecret('zabbixApiToken');
    if (!url || !token) return res.json({ configured: false });
    const inv = await loadInventory(c);
    const servers = inv.servers.map((s) => ({
      id: s.id,
      name: s.name,
      privateIps: [...new Set(s.ports.flatMap((p) => p.ips))],
      publicIps: [...new Set([...s.ports.flatMap((p) => p.publicIps), ...s.extraPublicIps])],
    }));
    try {
      const r = await zabbixApi.monitorStatus(url, token, servers, `${c.info.project.id}|${req.query.refresh ? Date.now() : ''}`);
      res.json({ configured: true, ok: true, server: zabbixApi.endpointOf(url).replace(/^https?:\/\/([^/]+).*$/, '$1'), ...r });
    } catch (e) {
      res.json({ configured: true, ok: false, error: e.message });
    }
  }));

  // ---------------------------------------------------------------- user: เพิ่ม / แก้ / ถอน role ผ่านเครื่อง admin (openrc)
  // role ที่ให้ project อื่นได้: ชุดเดียวกับหน้า "User" — ไม่มี admin ระดับ cloud
  const OTHER_ROLES = [...new Set([...MEMBER_ROLES, '_member_', 'biller'])].sort();
  const clean = (v) => String(v == null ? '' : v).replace(/[​-‏⁠﻿]/g, '').trim();
  const asList = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(/[\s,;]+/)).map(clean).filter(Boolean);

  // email หลายคน: array หรือข้อความคั่นด้วย , ; เว้นวรรค ขึ้นบรรทัด — ตัดตัวซ้ำ (ไม่สนตัวพิมพ์)
  function parseEmails(v) {
    const seen = new Set();
    const out = asList(v).map((e) => e.replace(/^<|>$/g, '')).filter((e) => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
    if (!out.length) throw new HttpError(400, 'กรุณากรอก email ของ user อย่างน้อย 1 คน');
    if (out.length > adminCli.MAX_USERS) throw new HttpError(400, `เพิ่มได้ครั้งละไม่เกิน ${adminCli.MAX_USERS} คน (กรอกมา ${out.length})`);
    return out;
  }
  function parseRoles(v, allowed, { required = true } = {}) {
    const out = [...new Set(asList(v))];
    if (required && !out.length) throw new HttpError(400, 'กรุณาเลือก role อย่างน้อย 1 อัน');
    const bad = out.filter((r) => !allowed.includes(r));
    if (bad.length) throw new HttpError(400, `role "${bad.join(', ')}" ไม่อยู่ในรายการที่เลือกได้`);
    return out;
  }

  // ผลตรวจ/ผลเพิ่ม + คำสั่งที่ (จะ) รัน ต่อ user
  const batchView = (p) => ({
    project: p.project,
    rows: p.rows.map((r) => ({ ...r, commands: r.user ? r.add.map((role) => adminCli.describeRoleOp('add', r.user.id, p.project.id, role)) : [] })),
  });

  // audit 1 แถวต่อ role ที่สั่งเพิ่ม
  function auditAdd(req, nipaUser, inp, p, error) {
    const changes = p
      ? p.rows.filter((r) => r.results).flatMap((r) => r.results.map((x) => ({ group: r.user.name, op: 'add', rule: `role ${x.role}`, ok: x.ok, error: x.error })))
      : [{ group: inp.emails.join(', '), op: 'add', rule: `role ${inp.roles.join(', ')}`, ok: false, error: error && error.message }];
    if (!changes.length) return;
    const ok = changes.filter((x) => x.ok).length;
    audit({
      action: 'member.add', webUser: webUser(req), nipaUser,
      projectId: p ? p.project.id : null, projectName: p ? p.project.name : inp.project,
      summary: { add: changes.length, remove: 0, groups: 0, ok, failed: changes.length - ok },
      changes,
    });
  }

  async function addBatch(req, res, nipaUser, inp) {
    let p;
    try { p = await adminCli.applyMembers(inp); } catch (e) { auditAdd(req, nipaUser, inp, null, e); throw e; }
    auditAdd(req, nipaUser, inp, p);
    res.json(batchView(p));
  }

  // ---------- project อื่น (ไม่ต้องเชื่อมต่อ project นั้นในเว็บ)
  function otherInput(body) {
    const b = body || {};
    const inp = {
      project: clean(b.project),
      projectDomain: clean(b.projectDomain) || 'nipacloud',
      userDomain: clean(b.userDomain) || clean(b.projectDomain) || 'nipacloud',
    };
    if (!inp.project) throw new HttpError(400, 'กรุณากรอก project ID หรือชื่อ project');
    return { ...inp, emails: parseEmails(b.emails != null ? b.emails : b.email), roles: parseRoles(b.roles != null ? b.roles : b.role, OTHER_ROLES) };
  }

  router.get('/admin/roles', (_req, res) => res.json({ roles: OTHER_ROLES, configured: adminCli.isConfigured(), maxUsers: adminCli.MAX_USERS }));

  // รายชื่อ user ทั้ง domain สำหรับช่วยพิมพ์ email — ดึงจากเครื่อง admin ใช้เวลาหลายวินาที จึงเก็บ cache ไว้
  const USER_DIR_TTL_MS = 10 * 60 * 1000;
  const userDir = new Map(); // domain -> { at, users } หรือ { promise } ระหว่างโหลด
  router.get('/admin/users', wrap(async (req, res) => {
    const domain = clean(req.query.domain) || 'nipacloud';
    let e = userDir.get(domain);
    if (!e || req.query.refresh || (e.at && Date.now() - e.at > USER_DIR_TTL_MS)) {
      e = {
        promise: adminCli.listUsers(domain).then(
          (users) => { userDir.set(domain, { at: Date.now(), users }); return users; },
          (err) => { userDir.delete(domain); throw err; }),
      };
      userDir.set(domain, e);
    }
    const users = e.users || await e.promise;
    res.json({ domain, users, cachedAt: (userDir.get(domain) || {}).at || Date.now() });
  }));

  router.post('/admin/member-check', wrap(async (req, res) => {
    res.json(batchView(await adminCli.planMembers(otherInput(req.body))));
  }));

  router.post('/admin/member-add', wrap(async (req, res) => {
    await addBatch(req, res, 'openrc (เครื่อง admin)', otherInput(req.body));
  }));

  // ---------- project ที่เปิดอยู่
  async function loadMembers(c) {
    const pid = c.info.project.id;
    const r = await c.request('identity', 'GET', '/v3/role_assignments', { query: { 'scope.project.id': pid, include_names: 'true' } });
    const users = new Map();
    const groups = new Map();
    for (const a of r.role_assignments || []) {
      const role = a.role && a.role.name;
      if (a.user) {
        const u = users.get(a.user.id) || { id: a.user.id, name: a.user.name, domain: a.user.domain && a.user.domain.name, roles: [] };
        if (role && !u.roles.includes(role)) u.roles.push(role);
        users.set(a.user.id, u);
      } else if (a.group) {
        const g = groups.get(a.group.id) || { id: a.group.id, name: a.group.name, domain: a.group.domain && a.group.domain.name, roles: [] };
        if (role && !g.roles.includes(role)) g.roles.push(role);
        groups.set(a.group.id, g);
      }
    }
    const byName = (a, b) => String(a.name).localeCompare(String(b.name));
    const list = [...users.values()].sort(byName);
    list.forEach((u) => u.roles.sort());
    const roles = [...new Set([...MEMBER_ROLES, ...list.flatMap((u) => u.roles)])].sort();
    return { users: list, groups: [...groups.values()].sort(byName), roles };
  }

  router.get('/:pid/members', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const m = await loadMembers(c);
    res.json({ ...m, domain: c.info.project.domain, me: c.info.user.id, adminConfigured: adminCli.isConfigured(), maxUsers: adminCli.MAX_USERS });
  }));

  async function projectInput(c, body) {
    const m = await loadMembers(c);
    const b = body || {};
    return {
      project: c.info.project.id,
      projectDomain: c.info.project.domain,
      userDomain: c.info.project.domain,
      emails: parseEmails(b.emails != null ? b.emails : b.email),
      roles: parseRoles(b.roles != null ? b.roles : b.role, m.roles),
    };
  }

  // ตรวจก่อนเพิ่ม: user มีจริงไหม / มี role อะไรอยู่แล้ว / จะรันคำสั่งอะไร
  router.post('/:pid/members/check', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    res.json(batchView(await adminCli.planMembers(await projectInput(c, req.body))));
  }));

  router.post('/:pid/members/add', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    await addBatch(req, res, c.info.user.name, await projectInput(c, req.body));
  }));

  // แก้ role ของ user ที่มีอยู่ (ถอนทุก role = เอาออกจาก project)
  function rolesInput(c, m, body) {
    const b = body || {};
    const user = m.users.find((u) => u.id === clean(b.userId));
    if (!user) throw new HttpError(404, 'ไม่พบ user นี้ใน project — โหลดรายชื่อใหม่แล้วลองอีกครั้ง');
    const add = parseRoles(b.add, m.roles, { required: false }).filter((r) => !user.roles.includes(r));
    const remove = parseRoles(b.remove, user.roles, { required: false });
    if (!add.length && !remove.length) throw new HttpError(400, 'ไม่มี role ที่ต้องเปลี่ยน');
    if (remove.length && user.id === c.info.user.id) {
      throw new HttpError(400, 'ถอน role ของ user ที่เว็บใช้เชื่อมต่อ project นี้ไม่ได้ — จะทำให้ Application Credential ใช้งานไม่ได้');
    }
    if (remove.includes('project_owner') && !m.users.some((u) => u.id !== user.id && u.roles.includes('project_owner'))) {
      throw new HttpError(400, 'ต้องเหลือ project_owner อย่างน้อย 1 คน — เพิ่ม project_owner คนอื่นก่อน');
    }
    return { user, add, remove };
  }

  router.post('/:pid/members/roles', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const m = await loadMembers(c);
    const { user, add, remove } = rolesInput(c, m, req.body);
    const projectId = c.info.project.id;
    if (req.body && req.body.dryRun) {
      return res.json({
        user, add, remove,
        leaves: remove.length === user.roles.length && !add.length,
        commands: [...add.map((r) => adminCli.describeRoleOp('add', user.id, projectId, r)), ...remove.map((r) => adminCli.describeRoleOp('remove', user.id, projectId, r))],
      });
    }
    let r;
    let error = null;
    try { r = await adminCli.setMemberRoles({ projectId, userId: user.id, add, remove }); } catch (e) { error = e; }
    const results = r ? r.results : [...add.map((role) => ({ op: 'add', role })), ...remove.map((role) => ({ op: 'remove', role }))].map((x) => ({ ...x, ok: false, error: error.message }));
    const ok = results.filter((x) => x.ok).length;
    audit({
      action: remove.length && !add.length && remove.length === user.roles.length ? 'member.remove' : 'member.roles',
      webUser: webUser(req), nipaUser: c.info.user.name, projectId, projectName: c.info.project.name,
      summary: { add: add.length, remove: remove.length, groups: 0, ok, failed: results.length - ok },
      changes: results.map((x) => ({ group: user.name, op: x.op, rule: `role ${x.role}`, ok: x.ok, error: x.error })),
    });
    if (error) throw error;
    res.json({ user, roles: r.roles, results });
  }));

  // รายชื่อเครื่องสำหรับหน้า Zabbix (IP ภายใน + floating IP)
  router.get('/:pid/servers', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const inv = await loadInventory(c);
    if (!inv.serversKnown && !inv.portsKnown) throw new OpenStackError(502, `โหลดรายชื่อเครื่องไม่ได้: ${inv.errors.join(' / ')}`);
    res.json({
      servers: inv.servers.map((s) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        created: s.created,
        os: s.os || null,
        image: s.image || null,
        privateIps: [...new Set(s.ports.flatMap((p) => p.ips))],
        publicIps: [...new Set([...s.ports.flatMap((p) => p.publicIps), ...s.extraPublicIps])],
      })),
      floatingKnown: inv.floatingKnown,
      warnings: inv.errors,
      loadedAt: Date.now(),
    });
  }));

  // สร้าง security group ใหม่ (Neutron ใส่ rule ขาออกทั้งหมดให้อัตโนมัติ)
  router.post('/:pid/sg/groups', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const description = String(body.description || '').trim();
    if (!name) throw new HttpError(400, 'กรุณาตั้งชื่อ group');
    if (name.length > 255 || /[\r\n]/.test(name)) throw new HttpError(400, 'ชื่อ group ยาวเกิน 255 ตัวอักษร หรือมีขึ้นบรรทัดใหม่');
    if (description.length > 255 || /[\r\n]/.test(description)) throw new HttpError(400, 'คำอธิบายยาวเกิน 255 ตัวอักษร หรือมีขึ้นบรรทัดใหม่');
    if (name.toLowerCase() === 'default') throw new HttpError(400, 'ใช้ชื่อ default ไม่ได้ — เป็นชื่อ group ของระบบ');
    const pid = c.info.project.id;
    const existing = await c.request('network', 'GET', '/security-groups', { query: { project_id: pid, name } });
    if ((existing.security_groups || []).length) throw new HttpError(409, `มี group ชื่อ "${name}" อยู่แล้วใน project นี้`);

    const r = await c.request('network', 'POST', '/security-groups', { body: { security_group: { name, description } } });
    const g = r.security_group;
    audit({
      action: 'sg.create', webUser: webUser(req), nipaUser: c.info.user.name, projectId: pid, projectName: c.info.project.name,
      summary: { add: 1, remove: 0, groups: 1, ok: 1, failed: 0 },
      changes: [{ group: g.name, groupId: g.id, op: 'add', rule: description ? `สร้าง group — ${description}` : 'สร้าง group', ok: true, error: null }],
    });
    res.status(201).json({ group: { id: g.id, name: g.name } });
  }));

  // ลบ security group — dryRun: true = ตรวจอย่างเดียว (บอกว่าลบได้ / ติดอะไร)
  router.post('/:pid/sg/groups/delete', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const body = req.body || {};
    const ids = [...new Set((Array.isArray(body.groupIds) ? body.groupIds : []).map(String))];
    if (!ids.length) throw new HttpError(400, 'ยังไม่ได้เลือก group');
    if (ids.length > 50) throw new HttpError(400, 'ลบได้ไม่เกิน 50 groups ต่อครั้ง');

    const { groups, usageKnown } = await loadGroups(c, { light: true }); // ตรวจจากข้อมูลล่าสุดเสมอ (นับ port พอ ไม่ต้องมีรายชื่อเครื่อง)
    if (!usageKnown) throw new HttpError(502, 'โหลดรายการ port ไม่ได้ — ตรวจไม่ได้ว่า group ยังถูกใช้อยู่หรือไม่ ลองใหม่อีกครั้ง');
    const byId = new Map(groups.map((g) => [g.id, g]));
    const targets = [];
    const blocked = [];
    for (const id of ids) {
      const g = byId.get(id);
      if (!g) { blocked.push({ id, name: id.slice(0, 8), reason: 'ไม่พบ group นี้แล้ว (อาจถูกลบไปแล้ว)' }); continue; }
      if (g.name === 'default') { blocked.push({ id, name: g.name, reason: 'group default ของ project ลบไม่ได้' }); continue; }
      if (g.usage.ports) {
        blocked.push({ id, name: g.name, reason: `ยังมี ${g.usage.servers.length} เครื่อง (${g.usage.ports} port) ใช้อยู่ — เอาเครื่องออกก่อน` });
        continue;
      }
      targets.push(g);
    }
    // rule ใน group อื่นที่อ้างถึง group ที่จะลบ (remote group) จะใช้ไม่ได้/ถูกลบตามไปด้วย
    const targetIds = new Set(targets.map((g) => g.id));
    const refs = [];
    for (const g of groups) {
      if (targetIds.has(g.id)) continue;
      const n = g.rules.filter((r) => r.remoteGroupId && targetIds.has(r.remoteGroupId)).length;
      if (n) refs.push({ id: g.id, name: g.name, rules: n });
    }

    const plan = { delete: targets.map((g) => ({ id: g.id, name: g.name, rules: g.rules.length })), blocked, refs };
    if (body.dryRun) return res.json({ plan });
    if (!targets.length) throw new HttpError(409, 'ไม่มี group ที่ลบได้');

    const results = await runLimited(targets, APPLY_CONCURRENCY, async (g) => {
      try {
        await c.request('network', 'DELETE', `/security-groups/${encodeURIComponent(g.id)}`);
        return { id: g.id, name: g.name, ok: true };
      } catch (e) {
        if (e.status === 404) return { id: g.id, name: g.name, ok: true, note: 'ถูกลบไปแล้วก่อนหน้านี้' };
        if (e.status === 409) return { id: g.id, name: g.name, ok: false, error: `ยังถูกใช้งานอยู่ (${e.message})` };
        return { id: g.id, name: g.name, ok: false, error: e.message };
      }
    });
    const ok = results.filter((r) => r.ok).length;
    audit({
      action: 'sg.delete', webUser: webUser(req), nipaUser: c.info.user.name, projectId: c.info.project.id, projectName: c.info.project.name,
      summary: { add: 0, remove: results.length, groups: results.length, ok, failed: results.length - ok },
      warnings: refs.map((r) => `${r.name}: ${r.rules} rule อ้างถึง group ที่ถูกลบ`),
      changes: results.map((r) => ({ group: r.name, groupId: r.id, op: 'remove', rule: 'ลบ group', ok: r.ok, error: r.error || null })),
    });
    res.json({ results, ok, failed: results.length - ok, plan });
  }));

  router.post('/:pid/sg/plan', wrap(async (req, res) => {
    const { s, c } = getClient(req, res);
    const body = req.body || {};
    const attach = body.action === 'attach' || body.action === 'detach';
    // ใช้ข้อมูลล่าสุดเสมอ · plan ของ rule ใช้แค่ group + port (เร็วกว่ามาก) — ใส่/เอา group ออกจากเครื่องต้องมีรายชื่อเครื่องครบ
    const data = await loadGroups(c, { light: !attach });
    const plan = attach ? buildAttachPlan(c, data, body) : buildPlan(c, data.groups, body);
    if (!plan.counts.add && !plan.counts.remove) {
      return res.json({ plan: { ...publicPlan(plan), id: null } });
    }
    s.plans.set(plan.id, plan);
    res.json({ plan: publicPlan(plan) });
  }));

  router.post('/:pid/sg/apply', wrap(async (req, res) => {
    const { s, c } = getClient(req, res);
    const planId = String((req.body && req.body.planId) || '');
    const plan = s.plans.get(planId);
    if (!plan || plan.type === 'quota' || plan.projectId !== req.params.pid) throw new HttpError(404, 'ไม่พบ plan นี้ — อาจหมดอายุ (15 นาที) หรือถูกใช้ไปแล้ว ให้ตรวจสอบใหม่อีกครั้ง');
    if (Date.now() - plan.createdAt > PLAN_TTL_MS) { s.plans.delete(planId); throw new HttpError(410, 'plan หมดอายุแล้ว — ให้ตรวจสอบใหม่อีกครั้ง'); }
    if (plan.requireTyped && String((req.body && req.body.confirmText) || '').trim() !== plan.projectName) {
      throw new HttpError(400, `ต้องพิมพ์ชื่อ project "${plan.projectName}" เพื่อยืนยัน`);
    }
    s.plans.delete(planId); // ใช้ได้ครั้งเดียว

    const started = Date.now();
    const results = await applyPlan(c, plan);
    const ok = results.filter((r) => r.ok).length;
    const failed = results.length - ok;

    audit({
      action: `sg.${plan.action}`,
      webUser: webUser(req),
      nipaUser: c.info.user.name,
      projectId: plan.projectId,
      projectName: plan.projectName,
      summary: { add: plan.counts.add, remove: plan.counts.remove, groups: plan.groupCount, ok, failed, ms: Date.now() - started },
      warnings: plan.warnings,
      changes: results.map((r) => {
        const it = plan.items[r.idx];
        if (it.portId) return { group: it.serverName, serverId: it.serverId, portId: it.portId, op: it.removeGroupIds ? 'detach' : 'attach', rule: it.text, groupIds: it.addGroupIds || it.removeGroupIds, ok: r.ok, error: r.error || null };
        return { group: it.groupName, groupId: it.groupId, op: it.op, rule: it.text, ruleId: r.ruleId || it.ruleId || null, ok: r.ok, error: r.error || null };
      }),
    });

    res.json({ ok, failed, results, ms: Date.now() - started });
  }));

  // หน้า VM — ดู lib/vms.js
  registerVmRoutes(router, { getClient, wrap, audit, webUser, HttpError, publicRule, ruleWarnings });

  // หน้า Quota — ดู lib/quota.js
  registerQuotaRoutes(router, { getClient, getSession, wrap, audit, webUser, HttpError, adminCli });

  router.get('/audit', (req, res) => {
    const s = getSession(req, res, false);
    const ids = new Set(visibleProjects(s).keys());
    const limit = Math.min(Number(req.query.limit) || 30, 200);
    res.json({ entries: readAudit(ids, limit) });
  });

  // error handler ของ router นี้ — แปลง error ของ OpenStack ให้อ่านง่าย
  // eslint-disable-next-line no-unused-vars
  router.use((err, _req, res, _next) => {
    let status = err.status || 500;
    let message = err.message || 'Internal error';
    if (err instanceof OpenStackError) {
      if (err.status === 403) message = `ไม่มีสิทธิ์ทำรายการนี้ใน project (${err.message})`;
      if (err.status === 401) message = 'credential ใช้ไม่ได้แล้ว (อาจถูกลบหรือหมดอายุ) — เชื่อมต่อใหม่';
      status = err.status >= 400 && err.status < 600 ? err.status : 502;
    }
    if (err instanceof adminCli.AdminCliError) status = err.status;
    if (status >= 500 && !(err instanceof OpenStackError) && !(err instanceof adminCli.AdminCliError)) console.error(err);
    res.status(status).json({ error: message });
  });

  return router;
}

const nipaConfig = () => ({ authUrl: AUTH_URL, region: NIPA_REGION });

module.exports = { createNipaRouter, nipaConfig, _test: { expandSpecs, parseRemote, parsePorts, ruleKey, ruleWarnings, describeRule, loadGroups } };
