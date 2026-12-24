'use strict';
/*
 * ตรวจว่าเครื่องที่รันโปรแกรมนี้ต่อ VPN แล้วหรือยัง และฟังก์ชันไหนของโปรแกรมต้องใช้ VPN
 *
 * "ต้องใช้ VPN" ดูจากปลายทางที่ฟังก์ชันนั้นเรียก: IP วงภายใน (10.x / 172.16-31.x / 192.168.x / 100.64.x ...)
 * หรือชื่อที่ resolve ไม่ได้นอกวง → ต้องใช้ VPN · IP / ชื่อสาธารณะ (เช่น Nipa Cloud API) → ไม่ต้อง
 * ปลายทางมาจากค่าตั้งค่าเท่านั้น (เครื่อง admin, Zabbix API, Nipa API) — ไม่รับ host จากเบราว์เซอร์ จึงใช้สแกนที่อื่นไม่ได้
 *
 * สถานะรวม (state)
 *   up    ปลายทางที่ต้องใช้ VPN เข้าถึงได้ครบ (หรือไม่มีปลายทางให้ลอง แต่เจอ adapter VPN)
 *   warn  เจอ adapter VPN / เข้าถึงได้บางปลายทาง แต่ยังมีปลายทางที่ไปไม่ถึง
 *   down  ไม่เจอ adapter VPN และไปปลายทางที่ต้องใช้ VPN ไม่ได้เลย
 *   idle  ไม่มีปลายทางที่ต้องใช้ VPN ในการตั้งค่า และไม่เจอ adapter VPN
 *
 * ตัวตัดสินจริงคือ "ไปถึงปลายทางได้ไหม" (TCP connect) — adapter VPN เป็นข้อมูลเสริมไว้แยกกรณี
 * "ยังไม่ได้ต่อ VPN" ออกจาก "ต่อแล้วแต่ route / firewall ยังไม่ผ่าน"
 */
const net = require('net');
const os = require('os');
const path = require('path');
const dns = require('dns').promises;
const { execFile } = require('child_process');
const { loadSettings } = require('./settings');
const adminCli = require('./admin-cli');

const PROBE_TIMEOUT_MS = 2500;
const DNS_TIMEOUT_MS = 3000;
const STATUS_TTL_MS = 8000;
const ADAPTER_TTL_MS = 30000;

// ---------------------------------------------------------------- ฟังก์ชันของโปรแกรมที่ใช้เครือข่าย
// needs = id ของปลายทางที่ต้องไปถึง · ssh = SSH ไปยังเครื่องใน project (IP ไม่ตายตัว — ต้องใช้ VPN เมื่อเป็น IP ภายใน)
const FUNCTIONS = [
  { id: 'home.connect', page: 'home', label: 'เชื่อมต่อ project (Application Credential)', needs: ['nipaApi'] },
  { id: 'vms.manage', page: 'vms', label: 'ดู / จัดการ VM', needs: ['nipaApi'] },
  { id: 'sg.manage', page: 'sg', label: 'จัดการ Security Groups', needs: ['nipaApi'] },
  { id: 'quota.list', page: 'vms', label: 'ดูโควตาของ project', needs: ['nipaApi'] },
  { id: 'quota.edit', page: 'vms', label: 'เพิ่ม / ลดโควตา (ผ่านเครื่อง admin)', needs: ['adminHost'], adminLogin: true },
  { id: 'members.list', page: 'members', label: 'ดูรายชื่อ user ใน project', needs: ['nipaApi'] },
  { id: 'members.add', page: 'members', label: 'เพิ่ม / แก้ role / เอา user ออก (ผ่านเครื่อง admin)', needs: ['adminHost'], adminLogin: true },
  { id: 'zabbix.ssh', page: 'zabbix', label: 'ทดสอบการเชื่อมต่อและติดตั้งผ่าน SSH ไปยัง IP ภายในของเครื่อง', ssh: true },
  { id: 'zabbix.api', page: 'zabbix', label: 'ดูสถานะ monitor / สร้าง host ใน Zabbix Server', needs: ['zabbixApi'] },
  { id: 'settings.admin', page: 'settings', label: 'ทดสอบการเชื่อมต่อเครื่อง admin', needs: ['adminHost'] },
  { id: 'settings.zabbixApi', page: 'settings', label: 'ทดสอบการเชื่อมต่อ Zabbix API', needs: ['zabbixApi'] },
];

// ---------------------------------------------------------------- จัดประเภท host: ภายใน (ต้อง VPN) / สาธารณะ / เครื่องนี้
function ipv4Parts(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  return m ? m.slice(1).map(Number) : null;
}

/** 'private' | 'loopback' | 'public' */
function ipKind(ip) {
  const v4 = ipv4Parts(ip.replace(/^::ffff:/i, ''));
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)) return 'private';
    return 'public';
  }
  const v6 = ip.toLowerCase();
  if (v6 === '::1') return 'loopback';
  if (/^f[cd]/.test(v6) || /^fe[89ab]/.test(v6)) return 'private'; // ULA / link-local
  return 'public';
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

const classCache = new Map(); // host -> { at, value }
/** { kind: 'vpn' | 'public' | 'local', ips, reason? } */
async function classify(host) {
  const key = host.toLowerCase();
  const hit = classCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  let value;
  if (net.isIP(host)) {
    const k = ipKind(host);
    value = { kind: k === 'private' ? 'vpn' : k === 'loopback' ? 'local' : 'public', ips: [host] };
  } else if (key === 'localhost') {
    value = { kind: 'local', ips: ['127.0.0.1'] };
  } else {
    try {
      const addrs = (await withTimeout(dns.lookup(host, { all: true }), DNS_TIMEOUT_MS)).map((a) => a.address);
      const kinds = addrs.map(ipKind);
      value = { kind: kinds.includes('private') ? 'vpn' : kinds.every((k) => k === 'loopback') ? 'local' : 'public', ips: addrs };
    } catch {
      // ชื่อที่ resolve ไม่ได้ — ส่วนใหญ่เป็นชื่อภายในที่ DNS ของ VPN เท่านั้นที่รู้จัก
      value = { kind: 'vpn', ips: [], reason: 'dns' };
    }
  }
  classCache.set(key, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------- ลองต่อ TCP
function probe(host, port) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    const sock = net.connect({ host, port });
    const finish = (reachable, error, note) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ reachable, ms: Date.now() - t0, error: error || null, note: note || null });
    };
    sock.setTimeout(PROBE_TIMEOUT_MS);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false, 'หมดเวลา — ไม่มีการตอบกลับ'));
    sock.once('error', (e) => {
      // ถูกปฏิเสธ = ไปถึงเครื่องแล้ว (มีคนตอบ RST) แต่ port นั้นปิดอยู่ — เส้นทางเครือข่ายใช้ได้
      if (e.code === 'ECONNREFUSED') return finish(true, null, 'ถึงเครื่องแล้ว แต่ port นี้ปิดอยู่');
      if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return finish(false, 'หา host ไม่เจอ (DNS)');
      if (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') return finish(false, 'ไปไม่ถึง — ไม่มีเส้นทางเครือข่าย');
      return finish(false, e.code || e.message);
    });
  });
}

// ---------------------------------------------------------------- adapter VPN ในเครื่อง
// ดูจาก "ชื่อ + คำอธิบาย" ของ adapter ที่ขึ้นอยู่ (มี IP) — ข้อมูลเสริมเท่านั้น ไม่ใช่ตัวตัดสินว่าต่อ VPN แล้วหรือยัง
const VPN_RE = /vpn|wireguard|wintun|tap-windows|tap0901|openvpn|anyconnect|cisco|globalprotect|palo ?alto|forti|pulse|juniper|zerotier|tailscale|nordlynx|proton|softether|sstp|l2tp|pptp|ipsec|check ?point|sonicwall|netextender|zscaler|sangfor|h3c/i;
const NIX_NAME_RE = /^(tun|tap|utun|wg|ppp|ipsec)\d*$/i;
const NOT_VPN_RE = /hyper-v|vethernet|vmware|virtualbox|vbox|bluetooth|loopback|wsl|docker/i;

/** ชื่อ adapter ที่ขึ้นอยู่และมี IP จริง (ไม่นับ loopback / link-local) — ชื่อตรงกับคอลัมน์ "Connection Name" ของ getmac */
function upInterfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    // macOS มี utun ของระบบ (iCloud Private Relay ฯลฯ) ที่มีแต่ IPv6 อยู่เสมอ — บน Mac นับเฉพาะ adapter ที่มี IPv4 จริง
    const isV4 = (a) => a.family === 'IPv4' || a.family === 4;
    const real = (addrs || []).some((a) => !a.internal && (process.platform === 'darwin' && !isV4(a) ? false : !(a.address.includes(':') ? /^fe80/i.test(a.address) : /^169\.254\./.test(a.address))));
    if (real) out.push(name);
  }
  return out;
}

const pickVpn = (list, nameOnly) => list.filter((a) => !NOT_VPN_RE.test(`${a.name} ${a.description}`)
  && (VPN_RE.test(a.description) || VPN_RE.test(a.name) || (nameOnly && NIX_NAME_RE.test(a.name))));

// Windows: getmac แสดงคำอธิบายของ adapter (เช่น "Fortinet SSL VPN Virtual Ethernet Adapter") — เร็วกว่า PowerShell มาก (~0.4 วินาที)
// และผลเป็น CSV ที่โครงสร้างคงที่ ไม่ขึ้นกับภาษาของ Windows
function windowsAdapters() {
  const up = upInterfaces();
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'getmac.exe');
  return new Promise((resolve) => {
    execFile(exe, ['/v', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000, encoding: 'utf8' }, (err, stdout) => {
      const desc = new Map();
      if (!err) {
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = /^"([^"]*)","([^"]*)"/.exec(line);
          if (m) desc.set(m[1], m[2]);
        }
      }
      resolve(pickVpn(up.map((name) => ({ name, description: desc.get(name) || name })), false));
    });
  });
}

let adapterCache = { at: 0, list: [] };
async function adapters(force) {
  if (!force && Date.now() - adapterCache.at < ADAPTER_TTL_MS) return adapterCache.list;
  const list = process.platform === 'win32' ? await windowsAdapters() : pickVpn(upInterfaces().map((name) => ({ name, description: name })), true);
  adapterCache = { at: Date.now(), list };
  return list;
}

// ---------------------------------------------------------------- ปลายทางจากค่าตั้งค่า
function hostPort(urlStr) {
  const u = new URL(urlStr);
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
}

function collectTargets(ctx) {
  const s = loadSettings();
  const out = [];
  try { out.push({ id: 'nipaApi', label: 'Nipa Cloud API (Keystone)', ...hostPort(ctx.nipaApiUrl) }); } catch { /* URL ไม่ถูกต้อง — ข้าม */ }
  if (s.adminHost.host) out.push({ id: 'adminHost', label: 'เครื่อง admin (openstack CLI)', host: s.adminHost.host, port: s.adminHost.port });
  if (s.zabbixApi.url) {
    try { out.push({ id: 'zabbixApi', label: 'Zabbix Server API', ...hostPort(s.zabbixApi.url) }); } catch { /* ข้าม */ }
  }
  return out;
}

// ---------------------------------------------------------------- สรุปผล
async function compute(ctx, force) {
  const base = collectTargets(ctx);
  const [list, found] = await Promise.all([
    Promise.all(base.map(async (t) => {
      const c = await classify(t.host);
      // ปลายทางสาธารณะก็ลองต่อไว้ด้วย (ให้เห็นว่า internet / API ใช้ได้) · ปลายทางบนเครื่องนี้ไม่ต้องลอง
      const r = c.kind === 'local' ? { reachable: true, ms: 0, error: null, note: null } : await probe(t.host, t.port);
      return { ...t, kind: c.kind, ips: c.ips, dnsFailed: c.reason === 'dns', ...r };
    })),
    adapters(force),
  ]);

  const vpnTargets = list.filter((t) => t.kind === 'vpn');
  const reachable = vpnTargets.filter((t) => t.reachable);
  const hasAdapter = found.length > 0;
  let state;
  if (vpnTargets.length) state = reachable.length === vpnTargets.length ? 'up' : reachable.length || hasAdapter ? 'warn' : 'down';
  else state = hasAdapter ? 'up' : 'idle';
  // ใช้ได้โดยไม่มี adapter VPN = อยู่ในวงเครือข่ายภายในอยู่แล้ว (เช่น ที่ออฟฟิศ)
  const via = state === 'up' ? (hasAdapter ? 'vpn' : vpnTargets.length ? 'lan' : null) : null;
  const pathUp = hasAdapter || reachable.length > 0; // มีเส้นทางเข้าวงภายในแล้ว (ใช้ตัดสิน SSH ไปเครื่องใน project)

  const byId = new Map(list.map((t) => [t.id, t]));
  const functions = FUNCTIONS.map((f) => {
    if (f.ssh) return { id: f.id, page: f.page, label: f.label, ssh: true, configured: true, needsVpn: true, ready: pathUp, needs: [] };
    const ts = f.needs.map((id) => byId.get(id));
    // adminLogin: ต้องตั้ง SSH user + password ของเครื่อง admin แล้วด้วย (ไม่งั้นต่อ VPN ก็ยังใช้ไม่ได้)
    const configured = ts.every(Boolean) && (!f.adminLogin || adminCli.isConfigured());
    return {
      id: f.id, page: f.page, label: f.label, needs: f.needs, configured,
      needsVpn: configured && ts.some((t) => t.kind === 'vpn'),
      ready: configured && ts.every((t) => t.reachable),
    };
  });

  return {
    state, via, hasAdapter, checkedAt: new Date().toISOString(),
    adapters: found,
    targets: list.map(({ id, label, host, port, kind, ips, dnsFailed, reachable: ok, ms, error, note }) => ({ id, label, host, port, kind, ips, dnsFailed, reachable: ok, ms, error, note })),
    functions,
  };
}

let cache = { key: '', at: 0, data: null };
let pending = null;

/** ctx = { nipaApiUrl } · force = ข้าม cache (ปุ่ม "ตรวจใหม่") */
async function status(ctx, force = false) {
  const key = JSON.stringify(collectTargets(ctx).map((t) => [t.id, t.host, t.port])); // ตั้งค่าเปลี่ยน = ตรวจใหม่ทันที
  if (!force && cache.data && cache.key === key && Date.now() - cache.at < STATUS_TTL_MS) return cache.data;
  if (pending && pending.key === key && !force) return pending.promise;
  const promise = compute(ctx, force).then((data) => {
    cache = { key, at: Date.now(), data };
    return data;
  }).finally(() => { if (pending && pending.promise === promise) pending = null; });
  pending = { key, promise };
  return promise;
}

module.exports = { status, FUNCTIONS, _test: { ipKind, classify, probe } };
