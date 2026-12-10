'use strict';
/*
 * Zabbix Server API (JSON-RPC) — ใช้ดูว่าเครื่องไหนใน project ถูก monitor อยู่แล้ว
 *
 * จับคู่เครื่องกับ Zabbix:
 *   1. IP — host ที่มี interface ใช้ IP ของเครื่อง (private หรือ public)
 *   2. ชื่อ — host / proxy ที่ชื่อตรงกับชื่อเครื่อง (ใช้เมื่อจับคู่ด้วย IP ไม่ได้)
 *
 * การยืนยันตัวตน: Zabbix 6.4+ ใช้ header "Authorization: Bearer <token>", version เก่ากว่าใช้ field "auth"
 * token อยู่ฝั่ง server เท่านั้น (lib/secrets.js)
 */

const TIMEOUT_MS = 20000;
const CACHE_MS = 60 * 1000;

class ZabbixApiError extends Error {
  constructor(message, status) { super(message); this.status = status || 502; }
}

// รับได้ทั้ง https://host, https://host/zabbix หรือ URL เต็ม .../api_jsonrpc.php
function endpointOf(url) {
  const u = String(url || '').trim().replace(/\/+$/, '');
  if (!u) return null;
  return /api_jsonrpc\.php$/i.test(u) ? u : `${u}/api_jsonrpc.php`;
}

const verCache = new Map(); // endpoint -> version

async function rpc(endpoint, method, params, token, useHeader) {
  const body = { jsonrpc: '2.0', method, params: params || {}, id: 1 };
  const headers = { 'Content-Type': 'application/json-rpc' };
  if (token && useHeader) headers.Authorization = `Bearer ${token}`;
  if (token && !useHeader) body.auth = token;
  let res;
  try {
    res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'หมดเวลา' : (e.cause && (e.cause.code || e.cause.message)) || e.message;
    throw new ZabbixApiError(`เชื่อมต่อ Zabbix API ไม่ได้ (${why}) — ตรวจ URL และว่าเครื่องที่รันเว็บนี้เข้าถึง Zabbix Server ได้ (VPN / firewall)`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch {
    throw new ZabbixApiError(`Zabbix API ตอบกลับไม่ใช่ JSON (HTTP ${res.status}) — URL อาจไม่ใช่ api_jsonrpc.php`);
  }
  if (data.error) {
    const msg = [data.error.message, data.error.data].filter(Boolean).join(': ');
    const authFail = /not authori[sz]ed|session terminated|re-login|invalid.*token|api token expired/i.test(msg);
    throw new ZabbixApiError(authFail ? `API token ใช้ไม่ได้ (${msg})` : `Zabbix API: ${msg}`, authFail ? 401 : 502);
  }
  return data.result;
}

async function apiVersion(endpoint) {
  if (verCache.has(endpoint)) return verCache.get(endpoint);
  const v = await rpc(endpoint, 'apiinfo.version', {}, null); // method นี้ห้ามส่ง auth
  verCache.set(endpoint, v);
  return v;
}

const major = (v) => { const [a, b] = String(v).split('.').map(Number); return a * 100 + (b || 0); };

function client(url, token) {
  const endpoint = endpointOf(url);
  if (!endpoint) throw new ZabbixApiError('ยังไม่ได้ตั้ง URL ของ Zabbix API ในหน้าตั้งค่า', 400);
  if (!token) throw new ZabbixApiError('ยังไม่ได้ตั้ง API token ของ Zabbix ในหน้าตั้งค่า', 400);
  return {
    endpoint,
    async version() { return apiVersion(endpoint); },
    async call(method, params) {
      const v = await apiVersion(endpoint);
      return rpc(endpoint, method, params, token, major(v) >= 604);
    },
  };
}

// ทดสอบจากหน้าตั้งค่า: version + จำนวน host ที่ token นี้เห็น
async function testConnection(url, token) {
  const c = client(url, token);
  const version = await c.version();
  const count = await c.call('host.get', { countOutput: true });
  return { version, hosts: Number(count) || 0, endpoint: c.endpoint };
}

const cache = new Map(); // key -> { at, value }

/*
 * servers: [{ id, name, privateIps, publicIps }]
 * คืน { version, matches: { serverId: { kind:'host'|'proxy', name, host, status, available, matchedBy, ip } } }
 */
async function monitorStatus(url, token, servers, cacheKey) {
  const hit = cacheKey && cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const c = client(url, token);
  const version = await c.version();
  const v7 = major(version) >= 700;

  const ipToServer = new Map();
  for (const s of servers) for (const ip of [...s.privateIps, ...s.publicIps]) ipToServer.set(ip, s);
  const ips = [...ipToServer.keys()];
  const names = [...new Set(servers.map((s) => s.name))];

  const [ifaces, byName, proxies] = await Promise.all([
    ips.length ? c.call('hostinterface.get', { output: ['hostid', 'ip', 'dns', 'type', 'available'], filter: { ip: ips } }) : [],
    names.length ? c.call('host.get', { output: ['hostid', 'host', 'name', 'status'], filter: { host: names } }) : [],
    c.call('proxy.get', v7 ? { output: 'extend' } : { output: 'extend', selectInterface: 'extend' }),
  ]);

  const hostIds = [...new Set(ifaces.map((i) => i.hostid))];
  const hosts = hostIds.length ? await c.call('host.get', { output: ['hostid', 'host', 'name', 'status'], hostids: hostIds }) : [];
  const hostById = new Map([...hosts, ...byName].map((h) => [h.hostid, h]));

  const matches = {};
  const pick = (s, m) => { if (!matches[s.id] || (matches[s.id].matchedBy === 'name' && m.matchedBy === 'ip')) matches[s.id] = m; };
  const hostInfo = (h) => ({ kind: 'host', name: h.name || h.host, host: h.host, status: h.status === '1' ? 'disabled' : 'enabled' });

  // 1) จับคู่ด้วย IP ของ interface — agent interface (type 1) มีสถานะ available ให้ด้วย
  for (const i of ifaces) {
    const s = ipToServer.get(i.ip);
    const h = hostById.get(i.hostid);
    if (!s || !h) continue;
    const prev = matches[s.id];
    const available = i.type === '1' ? Number(i.available) : (prev && prev.available) || 0;
    pick(s, { ...hostInfo(h), available, matchedBy: 'ip', ip: i.ip });
    if (prev && prev.matchedBy === 'ip' && i.type === '1') matches[s.id].available = available;
  }
  // 2) จับคู่ด้วยชื่อ host
  const serverByName = new Map(servers.map((s) => [s.name.toLowerCase(), s]));
  for (const h of byName) {
    const s = serverByName.get(String(h.host).toLowerCase());
    if (s) pick(s, { ...hostInfo(h), available: 0, matchedBy: 'name', ip: null });
  }
  // 3) proxy — ด้วย IP (address / interface) หรือชื่อ
  for (const p of proxies) {
    const name = p.name || p.host;
    const addrs = [p.address, p.proxy_address, p.interface && p.interface.ip, p.interface && p.interface.dns].filter(Boolean)
      .flatMap((a) => String(a).split(',')).map((a) => a.trim());
    let s = addrs.map((a) => ipToServer.get(a)).find(Boolean);
    const by = s ? 'ip' : 'name';
    if (!s) s = serverByName.get(String(name).toLowerCase());
    if (!s) continue;
    const m = { kind: 'proxy', name, host: name, status: 'enabled', available: 0, matchedBy: by, ip: s ? addrs.find((a) => ipToServer.has(a)) || null : null };
    // เครื่องที่เป็นทั้ง host และ proxy — เก็บ proxy ไว้เพิ่ม
    if (matches[s.id] && matches[s.id].kind === 'host') matches[s.id].proxy = name;
    else pick(s, m);
  }

  const value = { version, matches, checkedAt: Date.now() };
  if (cacheKey) cache.set(cacheKey, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------- สร้าง host หลังติดตั้ง agent
// URL หน้าเว็บ Zabbix (ตัด api_jsonrpc.php ออก) — ใช้ทำลิงก์ไปหน้ารายการ host
const webBaseOf = (url) => endpointOf(url).replace(/\/api_jsonrpc\.php$/i, '');

// รายชื่อ host group / template / proxy ให้เลือกในฟอร์ม
async function catalog(url, token) {
  const c = client(url, token);
  const v7 = major(await c.version()) >= 700;
  const [groups, templates, proxies] = await Promise.all([
    c.call('hostgroup.get', { output: ['groupid', 'name'] }),
    c.call('template.get', { output: ['templateid', 'host', 'name'] }),
    c.call('proxy.get', { output: v7 ? ['proxyid', 'name'] : ['proxyid', 'host'] }),
  ]);
  const byName = (a, b) => a.localeCompare(b);
  return {
    groups: groups.map((g) => g.name).sort(byName),
    templates: templates.map((t) => t.name || t.host).sort(byName),
    proxies: proxies.map((p) => p.name || p.host).sort(byName),
  };
}

/*
 * ตรวจก่อน แล้วค่อยสร้าง host สำหรับ agent ที่เพิ่งติดตั้ง
 *   exists       มี host ชื่อนี้อยู่แล้ว (ไม่แก้ไขอะไร)
 *   ip-in-use    IP นี้ถูก host อื่นใช้อยู่ — ไม่สร้างซ้ำ ให้คนตัดสินใจเอง
 *   created      สร้างใหม่พร้อม interface agent, group, template (และ proxy ถ้าระบุ)
 * group / template / proxy ระบุเป็นชื่อ — ไม่พบชื่อไหนจะ error พร้อมบอกชื่อที่ไม่พบ
 */
async function ensureAgentHost(url, token, { host, name, ip, port = '10050', groups = [], templates = [], proxy = '' }) {
  const c = client(url, token);
  const v7 = major(await c.version()) >= 700;
  const web = webBaseOf(url);
  const linkOf = (h) => `${web}/zabbix.php?action=host.list&filter_host=${encodeURIComponent(h)}&filter_set=1`;

  const existing = await c.call('host.get', { output: ['hostid', 'host', 'name', 'status'], filter: { host: [host] } });
  if (existing.length) {
    const h = existing[0];
    return { status: 'exists', hostid: h.hostid, host: h.host, name: h.name, link: linkOf(h.host) };
  }
  const ifs = await c.call('hostinterface.get', { output: ['hostid', 'ip'], filter: { ip: [ip] } });
  if (ifs.length) {
    const other = await c.call('host.get', { output: ['hostid', 'host', 'name'], hostids: [ifs[0].hostid] });
    const o = other[0] || { hostid: ifs[0].hostid, host: '?', name: '?' };
    return { status: 'ip-in-use', hostid: o.hostid, host: o.host, name: o.name, link: linkOf(o.host) };
  }

  if (!groups.length) throw new ZabbixApiError('ต้องระบุ host group อย่างน้อย 1 กลุ่ม', 400);
  const gFound = await c.call('hostgroup.get', { output: ['groupid', 'name'], filter: { name: groups } });
  const gMissing = groups.filter((g) => !gFound.some((x) => x.name === g));
  // group ที่ยังไม่มี (เช่น group ตามชื่อ project) — สร้างให้ (Zabbix ต้องใช้ token ของ Super admin)
  const createdGroups = [];
  for (const name of gMissing) {
    try {
      const r = await c.call('hostgroup.create', { name });
      gFound.push({ groupid: r.groupids[0], name });
      createdGroups.push(name);
    } catch (e) {
      const perm = /no permissions|not authori[sz]ed|permission/i.test(e.message);
      throw new ZabbixApiError(perm
        ? `ไม่มีสิทธิ์สร้าง host group "${name}" (ต้องเป็น Super admin) — ให้ admin สร้าง group ใน Zabbix ก่อน หรือเลือก group ที่มีอยู่แล้ว`
        : `สร้าง host group "${name}" ไม่สำเร็จ: ${e.message}`, 400);
    }
  }

  let tFound = [];
  if (templates.length) {
    const [byName, byHost] = await Promise.all([
      c.call('template.get', { output: ['templateid', 'host', 'name'], filter: { name: templates } }),
      c.call('template.get', { output: ['templateid', 'host', 'name'], filter: { host: templates } }),
    ]);
    tFound = [...new Map([...byName, ...byHost].map((t) => [t.templateid, t])).values()];
    const tMissing = templates.filter((t) => !tFound.some((x) => x.name === t || x.host === t));
    if (tMissing.length) throw new ZabbixApiError(`ไม่พบ template: ${tMissing.join(', ')}`, 400);
  }

  const params = {
    host,
    interfaces: [{ type: 1, main: 1, useip: 1, ip, dns: '', port: String(port) }],
    groups: gFound.map((g) => ({ groupid: g.groupid })),
    templates: tFound.map((t) => ({ templateid: t.templateid })),
  };
  // ชื่อที่แสดง (visible name) ต้องไม่ซ้ำ — ซ้ำก็ใช้ชื่อเทคนิคแทน
  if (name && name !== host) {
    const dup = await c.call('host.get', { output: ['hostid'], filter: { name: [name] } });
    if (!dup.length) params.name = name;
  }
  if (proxy) {
    const pr = await c.call('proxy.get', v7 ? { output: ['proxyid', 'name'], filter: { name: [proxy] } } : { output: ['proxyid', 'host'], filter: { host: [proxy] } });
    if (!pr.length) throw new ZabbixApiError(`ไม่พบ proxy: ${proxy}`, 400);
    if (v7) { params.monitored_by = 1; params.proxyid = pr[0].proxyid; } else params.proxy_hostid = pr[0].proxyid;
  }
  const r = await c.call('host.create', params);
  cache.clear(); // ให้ป้าย Zabbix ในรายการเครื่องอัปเดต
  return { status: 'created', hostid: r.hostids[0], host, name: params.name || host, link: linkOf(host), groups, createdGroups, templates: tFound.map((t) => t.name || t.host), proxy: proxy || null };
}

function clearCache() { cache.clear(); verCache.clear(); }

module.exports = { testConnection, monitorStatus, catalog, ensureAgentHost, clearCache, endpointOf, ZabbixApiError };
