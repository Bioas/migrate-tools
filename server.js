'use strict';
/*
 * Migration tools
 * เว็บสำหรับติดตั้ง Zabbix Agent 2 / Zabbix Proxy บน VM ผ่าน SSH
 *
 * ขั้นตอนต่อ 1 งาน:
 *   SSH (password) -> ตรวจ OS / สิทธิ์ sudo -> upload script ไป /tmp/zbx-web.XXXX
 *   -> รัน `sudo bash run.sh` (run.sh = export env + install.sh -y) -> stream log กลับมาที่เว็บ (SSE)
 */

const fs = require('fs');
const { ENV_FILE, readAppFile, serveAppDir } = require('./lib/runtime');

// โหลด .env (ถ้ามี) ก่อน require module อื่น — ค่าใน environment ที่ตั้งไว้แล้วจะไม่ถูกทับ
{
  if (fs.existsSync(ENV_FILE)) {
    if (typeof process.loadEnvFile === 'function') process.loadEnvFile(ENV_FILE);
    else console.warn('[WARN] Node รุ่นนี้ไม่มี process.loadEnvFile (ต้อง 20.12+) — ไม่ได้โหลด .env');
  }
}

const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const express = require('express');
const { Client } = require('ssh2');
const { createNipaRouter, nipaConfig } = require('./lib/nipa');
const { loadSettings, saveSettings } = require('./lib/settings');
const zbxHosts = require('./lib/zabbix-hosts');
const { getSecret, setSecret } = require('./lib/secrets');
const zabbixApi = require('./lib/zabbix-api');
const updater = require('./lib/updater');
const appOnly = require('./lib/app-only');
const adminCli = require('./lib/admin-cli');
const vpn = require('./lib/vpn');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const WEB_USER = process.env.WEB_USER || '';
const WEB_PASS = process.env.WEB_PASS || '';
const ZBX_REPO_BASE = (process.env.ZBX_REPO_BASE || 'https://repo.zabbix.com/zabbix').replace(/\/+$/, '');
const MAX_LINES = 20000;
const MAX_JOBS = 300;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const FALLBACK_VERSIONS = ['6.0', '6.4', '7.0', '7.2', '7.4'];
const FINAL = new Set(['success', 'failed', 'cancelled']);
const MAX_PARALLEL_JOBS = Math.max(1, Number(process.env.MAX_PARALLEL_JOBS) || 5); // ติดตั้งพร้อมกันได้กี่เครื่อง ที่เหลือรอคิว

// ============================================================ validation
const RE = {
  host: /^[A-Za-z0-9.:-]{1,253}$/,
  user: /^[A-Za-z0-9._][A-Za-z0-9._@-]{0,63}$/,
  version: /^\d+\.\d+$/,
  serverList: /^[\][A-Za-z0-9._:,;/-]{1,512}$/,   // Server= ของ agent (ใส่ CIDR ได้)
  serverActive: /^[\][A-Za-z0-9._:,;-]{1,512}$/, // ServerActive= / Server= ของ proxy
  proxyHostname: /^[A-Za-z0-9._ -]{1,128}$/,
};

const SERVICES = {
  agent: {
    label: 'Zabbix Agent 2',
    script: 'install-zabbix-agent2.sh',
    fields: {
      ZBX_VERSION: { label: 'Zabbix version', required: true, re: RE.version },
      ZBX_SERVER: { label: 'Server', required: true, re: RE.serverList, nospace: true },
      ZBX_SERVER_ACTIVE: { label: 'ServerActive', re: RE.serverActive, nospace: true },
      FIREWALL: { label: 'Firewall', oneOf: ['auto', 'skip'] },
    },
  },
  proxy: {
    label: 'Zabbix Proxy',
    script: 'install-zabbix-proxy.sh',
    fields: {
      ZBX_VERSION: { label: 'Zabbix version', required: true, re: RE.version },
      ZBX_SERVER: { label: 'Zabbix Server', re: RE.serverActive, nospace: true },
      PROXY_HOSTNAME: { label: 'Proxy hostname', re: RE.proxyHostname },
      PROXY_MODE: { label: 'Proxy mode', oneOf: ['active', 'passive'] },
      TIMEOUT: { label: 'Timeout', re: /^([1-9]|[12][0-9]|30)$/ },
      ENCRYPTION: { label: 'Encryption', oneOf: ['psk', 'none'] },
      PSK_IDENTITY: { label: 'PSK Identity', re: /^[^\r\n]{1,128}$/ },
      DB_ENGINE: { label: 'Database', oneOf: ['mariadb', 'mysql', 'existing'] },
      DB_HOST: { label: 'DB host', re: /^[A-Za-z0-9._:-]{1,253}$/ },
      DB_PASS: { label: 'DB password', re: /^[^'\\\r\n]{1,128}$/, secret: true },
      DB_ADMIN_PASS: { label: 'DB admin password', re: /^[^\r\n]{1,256}$/, secret: true },
    },
  },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ข้อมูลประกอบของงาน (project / เครื่องที่เลือก) — ใช้แสดงผลและกรองประวัติเท่านั้น
function validateMeta(m) {
  if (!m || typeof m !== 'object') return null;
  const id = (v) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(v || '')) ? String(v) : null);
  const name = (v) => String(v || '').replace(/[\r\n]/g, ' ').trim().slice(0, 255) || null;
  const out = { projectId: id(m.projectId), projectName: name(m.projectName), serverId: id(m.serverId), serverName: name(m.serverName) };
  if (/^[a-z0-9]{6,32}$/.test(String(m.batchId || ''))) out.batchId = String(m.batchId); // งานที่สั่งพร้อมกันหลายเครื่อง
  return out.projectId ? out : null;
}

// ตัวเลือก "สร้าง host ใน Zabbix หลังติดตั้ง agent สำเร็จ"
function validateZabbixHost(z) {
  if (!z || typeof z !== 'object' || !z.create) return null;
  const name = (v) => String(v || '').replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').trim();
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(name).filter(Boolean);
  const out = { create: true, groups: list(z.groups), templates: list(z.templates), proxy: name(z.proxy) };
  for (const x of [...out.groups, ...out.templates, out.proxy]) {
    if (x.length > 128 || /[\x00-\x1f\x7f]/.test(x)) throw new HttpError(400, `ชื่อ group / template / proxy ไม่ถูกต้อง: ${x.slice(0, 40)}`);
  }
  if (out.groups.length > 10 || out.templates.length > 10) throw new HttpError(400, 'ระบุ group / template ได้ไม่เกิน 10 ค่า');
  if (!out.groups.length) throw new HttpError(400, 'สร้าง host ใน Zabbix: ต้องระบุ host group อย่างน้อย 1 กลุ่ม');
  return out;
}

// สร้าง host ใน Zabbix ให้ job ที่ติดตั้ง agent สำเร็จ — ผลเก็บใน job.zabbixHost (ไม่ทำให้งานติดตั้งล้มเหลว)
async function createZabbixHostForJob(job, opts, log) {
  const url = loadSettings().zabbixApi.url;
  const token = getSecret('zabbixApiToken');
  const hostName = job.result && job.result.hostName;
  try {
    if (!url || !token) throw new Error('ยังไม่ได้ตั้งค่า Zabbix Server API ในหน้าตั้งค่า');
    if (!hostName) throw new Error('ไม่ทราบ Host name ของเครื่อง (script ไม่ได้รายงานมา)');
    const r = await withTimeout(zabbixApi.ensureAgentHost(url, token, {
      host: hostName, name: job.meta && job.meta.serverName, ip: job.host, groups: opts.groups, templates: opts.templates, proxy: opts.proxy,
    }), 45000, 'Zabbix API ตอบช้าเกินไป');
    job.zabbixHost = { ...r, at: Date.now() };
    if (log) {
      if (r.status === 'created' && r.createdGroups && r.createdGroups.length) log(`สร้าง host group ใหม่: ${r.createdGroups.join(', ')}`);
      if (r.status === 'created') log(`สร้าง host "${r.host}" ใน Zabbix แล้ว (hostid ${r.hostid}) · group: ${opts.groups.join(', ')}${r.templates.length ? ` · template: ${r.templates.join(', ')}` : ''}${r.proxy ? ` · proxy: ${r.proxy}` : ''}`);
      else if (r.status === 'exists') log(`มี host "${r.host}" ใน Zabbix อยู่แล้ว — ไม่ได้สร้างซ้ำ`);
      else log(`ไม่ได้สร้าง host — IP ${job.host} ถูก host "${r.host}" ใช้อยู่แล้วใน Zabbix`);
    }
  } catch (e) {
    job.zabbixHost = { status: 'failed', error: e.message, at: Date.now() };
    if (log) log(`สร้าง host ใน Zabbix ไม่สำเร็จ: ${e.message} (การติดตั้ง agent ยังสำเร็จ)`);
  }
  return job.zabbixHost;
}

function validateConn(body) {
  const c = body || {};
  const host = String(c.host || '').trim().replace(/^\[(.*)\]$/, '$1');
  if (!RE.host.test(host)) throw new HttpError(400, 'IP / hostname ไม่ถูกต้อง');
  const port = c.port === undefined || c.port === '' ? 22 : Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'SSH port ต้องเป็น 1-65535');
  const username = String(c.username || '').trim();
  if (!RE.user.test(username)) throw new HttpError(400, 'username ไม่ถูกต้อง');
  const password = c.password == null ? '' : String(c.password);
  if (!password) throw new HttpError(400, 'กรุณากรอก password');
  const sudoPassword = c.sudoPassword ? String(c.sudoPassword) : password;
  if (/[\r\n]/.test(password) || /[\r\n]/.test(sudoPassword)) throw new HttpError(400, 'password ห้ามมีขึ้นบรรทัดใหม่');
  return { host, port, username, password, sudoPassword };
}

function validateParams(service, params) {
  const spec = SERVICES[service];
  if (!spec) throw new HttpError(400, 'service ไม่ถูกต้อง');
  const env = {};
  for (const [key, f] of Object.entries(spec.fields)) {
    let v = params && params[key] != null ? String(params[key]) : '';
    if (!f.secret) v = v.trim();
    if (f.nospace) v = v.replace(/\s+/g, '');
    if (!v) {
      if (f.required) throw new HttpError(400, `กรุณากรอก ${f.label}`);
      continue;
    }
    if (f.oneOf && !f.oneOf.includes(v)) throw new HttpError(400, `${f.label} ต้องเป็น ${f.oneOf.join(' / ')}`);
    if (f.re && !f.re.test(v)) throw new HttpError(400, `${f.label} มีรูปแบบหรืออักขระที่ไม่รองรับ`);
    env[key] = v;
  }
  return env;
}

// ============================================================ helpers
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b[()][A-Za-z0-9]/g, '');

function loadScript(name) {
  // normalize CRLF -> LF (เผื่อไฟล์ถูกแก้บน Windows)
  const body = readAppFile(`scripts/${name}`);
  if (!body) throw new Error(`ไม่พบสคริปต์ ${name}`);
  return body.toString('utf8').replace(/\r\n/g, '\n');
}

// ------------------------------------------------------------ Windows (script for manual install)
// เครื่อง Windows ใน Nipa ไม่ได้เปิด SSH/WinRM — สร้าง PowerShell script ให้คัดลอกไปวางในเครื่อง
const WINDOWS_SCRIPT = 'install-zabbix-agent2.ps1';
// ค่าในสคริปต์อยู่ใน single-quoted string ของ PowerShell — escape ด้วย '' เท่านั้น
const psq = (s) => String(s == null ? '' : s).replace(/'/g, "''");
function buildWindowsAgentScript({ version, server, serverActive, hostName, firewall }) {
  const values = {
    ZBX_VERSION: version,
    ZBX_SERVER: server,
    ZBX_SERVER_ACTIVE: serverActive || server,
    ZBX_HOSTNAME: hostName,
    FIREWALL: firewall || 'auto',
  };
  return loadScript(WINDOWS_SCRIPT).replace(/@([A-Z_]+)@/g, (m, key) => (key in values ? psq(values[key]) : m));
}
// ชื่อเครื่อง Windows: A-Z a-z 0-9 - ยาว 1-63 และไม่ขึ้นต้น/ลงท้ายด้วย -
const WIN_HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function makeMasker(secrets) {
  // ซ่อนเฉพาะ secret ที่ยาวพอ (กันไปทับคำทั่วไปใน log)
  const list = [...new Set(secrets.filter((s) => s && s.length >= 8))].sort((a, b) => b.length - a.length);
  return (text) => list.reduce((t, s) => t.split(s).join('********'), text);
}

function lineSplitter(onLine) {
  const dec = new StringDecoder('utf8');
  let buf = '';
  return {
    write(chunk) {
      buf += dec.write(chunk);
      let hold = '';
      if (buf.endsWith('\r')) { hold = '\r'; buf = buf.slice(0, -1); }
      const parts = buf.split(/\r\n|\n|\r/);
      buf = parts.pop() + hold;
      parts.forEach(onLine);
    },
    end() {
      buf += dec.end();
      buf = buf.replace(/\r$/, '');
      if (buf) onLine(buf);
      buf = '';
    },
  };
}

function withTimeout(promise, ms, msg) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg || 'timeout')), ms); }),
  ]).finally(() => clearTimeout(t));
}

// ============================================================ SSH
function friendlySshError(e, c) {
  const m = String((e && e.message) || e);
  if (e && e.level === 'client-authentication') return new Error('SSH login ไม่สำเร็จ — username หรือ password ไม่ถูกต้อง (หรือเครื่องปิด PasswordAuthentication)');
  if (e && e.code === 'ECONNREFUSED') return new Error(`เชื่อมต่อ ${c.host}:${c.port} ไม่ได้ (connection refused) — ตรวจว่า sshd ทำงานและ port ถูกต้อง`);
  if (e && e.code === 'ENOTFOUND') return new Error(`หา host '${c.host}' ไม่เจอ (DNS)`);
  if (e && (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH')) return new Error(`ไปถึง ${c.host} ไม่ได้ (host/network unreachable)`);
  if (e && e.code === 'ETIMEDOUT' || /timed out/i.test(m)) return new Error(`เชื่อมต่อ ${c.host}:${c.port} หมดเวลา — ตรวจ IP / firewall / security group`);
  return new Error(`SSH error: ${m}`);
}

function sshConnect(c) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let fingerprint = '';
    let settled = false;
    conn.on('ready', () => { settled = true; resolve({ conn, fingerprint }); });
    conn.on('error', (e) => {
      if (!settled) { settled = true; reject(friendlySshError(e, c)); }
    });
    conn.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      finish(prompts.map(() => c.password));
    });
    try {
      conn.connect({
        host: c.host,
        port: c.port,
        username: c.username,
        password: c.password,
        tryKeyboard: true,
        readyTimeout: 20000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 8,
        hostVerifier: (key) => {
          fingerprint = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          return true;
        },
      });
    } catch (e) {
      settled = true;
      reject(friendlySshError(e, c));
    }
  });
}

function sshExec(conn, cmd, opts = {}) {
  const { stdin, onStdout, onStderr, onStream } = opts;
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      if (onStream) onStream(stream);
      const outDec = new StringDecoder('utf8');
      const errDec = new StringDecoder('utf8');
      let out = '';
      let errOut = '';
      let code = null;
      let signal = null;
      stream.on('data', (d) => { if (onStdout) onStdout(d); else out += outDec.write(d); });
      stream.stderr.on('data', (d) => { if (onStderr) onStderr(d); else errOut += errDec.write(d); });
      stream.on('exit', (c, sig) => { code = c; signal = sig || null; });
      stream.on('close', () => {
        out += outDec.end();
        errOut += errDec.end();
        resolve({ code, signal, out, err: errOut });
      });
      if (stdin != null && stdin !== '') stream.end(stdin);
      else stream.end();
    });
  });
}

async function sshUpload(conn, remotePath, content) {
  const r = await sshExec(conn, `umask 077; cat > ${shq(remotePath)}`, { stdin: content });
  if (r.code !== 0) throw new Error(`upload ${remotePath} ไม่สำเร็จ: ${r.err.trim() || 'exit ' + r.code}`);
}

const PROBE_CMD = [
  '. /etc/os-release 2>/dev/null',
  'echo "${PRETTY_NAME:-unknown}"',
  'echo "${ID:-}"',
  'echo "${VERSION_ID:-}"',
  'hostname',
  'id -u',
  'if command -v sudo >/dev/null 2>&1; then echo yes; else echo no; fi',
  "dpkg-query -W -f='${Package} ${Version} ${db:Status-Abbrev}\\n' 'zabbix-*' 2>/dev/null | awk '$3 ~ /^ii/ {print $1\"=\"$2}'",
  'true',
].join('\n');

async function probeHost(conn) {
  const r = await withTimeout(sshExec(conn, PROBE_CMD), 30000, 'ตรวจข้อมูลเครื่องปลายทางหมดเวลา');
  const lines = r.out.split('\n').map((s) => s.trim());
  const [pretty, id, versionId, hostname, uid, hasSudo, ...rest] = lines;
  return {
    pretty: pretty || 'unknown',
    id: id || '',
    versionId: versionId || '',
    hostname: hostname || '',
    uid: uid || '',
    hasSudo: hasSudo === 'yes',
    packages: rest.filter(Boolean),
  };
}

const SUDO_LABEL = {
  root: 'login เป็น root',
  nopasswd: 'sudo (NOPASSWD)',
  password: 'sudo ด้วย password',
};

async function checkSudo(conn, info, sudoPassword) {
  if (info.uid === '0') return { mode: 'root', ok: true, label: SUDO_LABEL.root };
  if (!info.hasSudo) return { mode: 'none', ok: false, msg: 'ไม่พบคำสั่ง sudo และ user ไม่ใช่ root' };
  let r = await withTimeout(sshExec(conn, 'sudo -n true'), 20000, 'ตรวจ sudo หมดเวลา');
  if (r.code === 0) return { mode: 'nopasswd', ok: true, label: SUDO_LABEL.nopasswd };
  r = await withTimeout(sshExec(conn, "sudo -k -S -p '' true", { stdin: sudoPassword + '\n' }), 20000, 'ตรวจ sudo หมดเวลา');
  if (r.code === 0) return { mode: 'password', ok: true, label: SUDO_LABEL.password };
  const detail = r.err.trim().split('\n').filter(Boolean).pop();
  let msg = 'sudo ไม่ผ่าน — sudo password ไม่ถูกต้อง หรือ user นี้ไม่มีสิทธิ์ sudo';
  if (/tty/i.test(detail || '')) msg = 'sudo ต้องการ tty (requiretty) — ปิด requiretty ใน sudoers หรือใช้ user root';
  return { mode: 'password', ok: false, msg: detail ? `${msg} (${detail})` : msg };
}

// ============================================================ jobs
const jobs = new Map();

function publicJob(job) {
  return {
    id: job.id,
    service: job.service,
    serviceLabel: SERVICES[job.service].label,
    host: job.host,
    port: job.port,
    username: job.username,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    error: job.error,
    result: job.result,
    hostInfo: job.hostInfo ? { pretty: job.hostInfo.pretty, hostname: job.hostInfo.hostname } : null,
    params: job.displayParams,
    meta: job.meta,
    zabbixHost: job.zabbixHost || null,
    zabbixHostReq: job.zabbixHostReq ? { groups: job.zabbixHostReq.groups, templates: job.zabbixHostReq.templates, proxy: job.zabbixHostReq.proxy } : null,
    lineCount: job.lines.length + job.droppedLines,
  };
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(job, event, data) {
  for (const res of job.clients) {
    try { sseSend(res, event, data); } catch { /* client หลุด */ }
  }
}

function emit(job, kind, text) {
  const line = { t: Date.now(), k: kind, s: job.mask(stripAnsi(String(text))) };
  job.lines.push(line);
  if (job.lines.length > MAX_LINES) { job.lines.shift(); job.droppedLines++; }
  broadcast(job, 'line', line);
}

function setStatus(job, status, error) {
  job.status = status;
  if (error !== undefined) job.error = error;
  if (FINAL.has(status)) job.endedAt = Date.now();
  broadcast(job, 'status', publicJob(job));
  if (FINAL.has(status)) {
    setImmediate(drainQueue); // มีที่ว่าง — เริ่มงานถัดไปในคิว
    for (const res of job.clients) {
      try { sseSend(res, 'done', {}); res.end(); } catch { /* ignore */ }
    }
    job.clients.clear();
  }
}

function parseResult(job) {
  const out = job.lines.filter((l) => l.k === 'out').map((l) => l.s);
  let start = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (/=+\s*ติดตั้งเสร็จ\s*=+/.test(out[i])) { start = i; break; }
  }
  if (start < 0) return null;
  const summary = [];
  for (let i = start + 1; i < out.length; i++) {
    if (/^=+$/.test(out[i].trim())) break;
    summary.push(out[i]);
  }
  const pick = (re) => {
    for (const s of summary) { const m = s.match(re); if (m) return m[1].trim(); }
    return null;
  };
  const r = { summary: summary.join('\n').replace(/^\n+|\n+$/g, ''), version: (summary[0] || '').trim() || null };
  if (job.service === 'proxy') {
    Object.assign(r, {
      proxyName: pick(/^\s*Proxy name\s*:\s*(.+)$/),
      mode: pick(/^\s*Mode\s*:\s*(.+)$/),
      pskIdentity: pick(/^\s*PSK identity\s*:\s*(.+)$/),
      psk: pick(/^\s*PSK\s*:\s*([0-9A-Fa-f]{32,})\s*$/),
      publicIp: pick(/Proxy address[^:]*:\s*(\S+)/),
    });
  } else {
    r.hostName = pick(/^\s*Host name\s*:\s*(\S+)/);
  }
  return r;
}

function buildRunner(dir, env) {
  const lines = [
    '#!/usr/bin/env bash',
    '# generated by Migration tools — ลบตัวเองหลังรันเสร็จ',
    'export DEBIAN_FRONTEND=noninteractive',
  ];
  for (const [k, v] of Object.entries(env)) lines.push(`export ${k}=${shq(v)}`);
  lines.push(
    'cd / || exit 1',
    `bash ${shq(dir + '/install.sh')} -y`,
    'rc=$?',
    `rm -rf -- ${shq(dir)}`,
    'exit "$rc"',
  );
  return lines.join('\n') + '\n';
}

function describeParams(service, env) {
  const fields = SERVICES[service].fields;
  const out = {};
  for (const [k, v] of Object.entries(env)) out[k] = fields[k] && fields[k].secret ? '********' : v;
  return out;
}

async function runJob(job, c, env) {
  const spec = SERVICES[job.service];
  const sys = (s) => emit(job, 'sys', s);
  let conn = null;
  try {
    job.startedAt = Date.now();
    setStatus(job, 'connecting');
    sys(`เชื่อมต่อ SSH ${c.username}@${c.host}:${c.port} ...`);
    const r0 = await sshConnect(c);
    conn = r0.conn;
    job.conn = conn;
    conn.on('close', () => { job.conn = null; });
    sys(`เชื่อมต่อสำเร็จ — host key ${r0.fingerprint}`);
    if (job.cancelRequested) throw new Error('ยกเลิกโดยผู้ใช้');

    const info = await probeHost(conn);
    job.hostInfo = info;
    sys(`เครื่องปลายทาง: ${info.hostname} — ${info.pretty}`);
    if (info.id && !['ubuntu', 'debian'].includes(info.id)) {
      emit(job, 'warn', `OS '${info.id}' ไม่ใช่ Ubuntu/Debian — script อาจทำงานไม่ได้`);
    }
    if (info.packages.length) sys(`package zabbix ที่ติดตั้งอยู่แล้ว: ${info.packages.join(', ')}`);

    const sudo = await checkSudo(conn, info, c.sudoPassword);
    if (!sudo.ok) throw new Error(sudo.msg);
    sys(`สิทธิ์ root: ${sudo.label}`);
    if (job.cancelRequested) throw new Error('ยกเลิกโดยผู้ใช้');

    const mk = await sshExec(conn, 'umask 077 && mktemp -d /tmp/zbx-web.XXXXXXXX');
    const dir = mk.out.trim();
    if (mk.code !== 0 || !/^\/tmp\/zbx-web\.[A-Za-z0-9]+$/.test(dir)) {
      throw new Error(`สร้าง temp directory บนเครื่องปลายทางไม่ได้: ${mk.err.trim() || dir || 'exit ' + mk.code}`);
    }
    job.remoteDir = dir;
    await sshUpload(conn, `${dir}/install.sh`, loadScript(spec.script));
    await sshUpload(conn, `${dir}/run.sh`, buildRunner(dir, env));
    sys(`อัปโหลด ${spec.script} -> ${dir}/`);
    if (job.cancelRequested) throw new Error('ยกเลิกโดยผู้ใช้');

    const runner = `bash ${shq(dir + '/run.sh')}`;
    let cmd = runner;
    let stdin = null;
    if (sudo.mode === 'nopasswd') cmd = `sudo -n ${runner}`;
    else if (sudo.mode === 'password') { cmd = `sudo -k -S -p '' ${runner}`; stdin = c.sudoPassword + '\n'; }

    const shown = Object.entries(job.displayParams).map(([k, v]) => `${k}=${v}`).join(' ');
    sys(`รัน: ${shown} ${spec.script} -y`);
    sys('─'.repeat(60));
    setStatus(job, 'running');

    const outSplit = lineSplitter((l) => emit(job, 'out', l));
    const errSplit = lineSplitter((l) => emit(job, 'out', l));
    const res = await sshExec(conn, cmd, {
      stdin,
      onStdout: (d) => outSplit.write(d),
      onStderr: (d) => errSplit.write(d),
      onStream: (s) => { job.stream = s; },
    });
    outSplit.end();
    errSplit.end();
    job.stream = null;
    job.exitCode = res.code;
    sys('─'.repeat(60));

    if (job.cancelRequested) {
      sys('งานถูกยกเลิก');
      setStatus(job, 'cancelled', 'ยกเลิกโดยผู้ใช้');
    } else if (res.code === 0) {
      job.result = parseResult(job);
      job.remoteDir = null; // run.sh ลบให้แล้ว
      sys('ติดตั้งสำเร็จ (exit 0)');
      zbxHosts.recordInstall(job, env);
      // ก่อนปิดสถานะ success เพื่อให้ log การสร้าง host ส่งถึงหน้าเว็บแบบสด
      if (job.zabbixHostReq) {
        sys('สร้าง host ใน Zabbix Server...');
        await createZabbixHostForJob(job, job.zabbixHostReq, sys);
      }
      setStatus(job, 'success', null);
    } else {
      job.result = parseResult(job);
      const why = res.code == null
        ? `การเชื่อมต่อหลุดระหว่างรัน${res.signal ? ` (signal ${res.signal})` : ''}`
        : `script จบด้วย exit code ${res.code}`;
      emit(job, 'err', `ติดตั้งไม่สำเร็จ — ${why} (ดูบรรทัด [FAIL] ด้านบน)`);
      setStatus(job, 'failed', why);
    }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (job.cancelRequested) {
      sys(`ยกเลิกแล้ว${msg && !/ยกเลิก/.test(msg) ? ` (${msg})` : ''}`);
      setStatus(job, 'cancelled', 'ยกเลิกโดยผู้ใช้');
    } else {
      emit(job, 'err', msg);
      setStatus(job, 'failed', msg);
    }
  } finally {
    if (conn) {
      if (job.remoteDir && job.conn) {
        try { await withTimeout(sshExec(conn, `rm -rf -- ${shq(job.remoteDir)}`), 5000); } catch { /* ignore */ }
      }
      try { conn.end(); } catch { /* ignore */ }
    }
    job.conn = null;
    job.stream = null;
  }
}

// ---------------------------------------------------------------- คิว: ติดตั้งพร้อมกันไม่เกิน MAX_PARALLEL_JOBS
const jobQueue = []; // [{ job, c, env }]
const activeJobs = () => [...jobs.values()].filter((j) => j.status === 'connecting' || j.status === 'running').length;

function startOrQueue(job, c, env) {
  if (activeJobs() < MAX_PARALLEL_JOBS) { runJob(job, c, env); return; }
  jobQueue.push({ job, c, env });
  emit(job, 'sys', `รอคิว — กำลังติดตั้งพร้อมกันครบ ${MAX_PARALLEL_JOBS} เครื่องแล้ว จะเริ่มเมื่อมีเครื่องติดตั้งเสร็จ`);
}

function drainQueue() {
  while (jobQueue.length && activeJobs() < MAX_PARALLEL_JOBS) {
    const q = jobQueue.shift();
    if (q.job.status !== 'queued') continue;
    runJob(q.job, q.c, q.env);
  }
}

function cancelJob(job) {
  if (FINAL.has(job.status) || job.cancelRequested) return false;
  // ยังรอคิวอยู่ — เอาออกจากคิวแล้วจบเลย (ยังไม่ได้แตะเครื่องปลายทาง)
  const qi = jobQueue.findIndex((q) => q.job === job);
  if (qi >= 0) {
    jobQueue.splice(qi, 1);
    job.cancelRequested = true;
    emit(job, 'sys', 'ยกเลิกก่อนเริ่ม — ยังไม่ได้เชื่อมต่อเครื่องปลายทาง');
    setStatus(job, 'cancelled', 'ยกเลิกก่อนเริ่ม');
    return true;
  }
  job.cancelRequested = true;
  emit(job, 'warn', 'ขอยกเลิก — ส่งสัญญาณ TERM ไปยัง process บนเครื่องปลายทาง แล้วตัดการเชื่อมต่อ');
  try { if (job.stream) job.stream.signal('TERM'); } catch { /* sshd บางตัวไม่รองรับ signal */ }
  setTimeout(() => {
    if (!FINAL.has(job.status) && job.conn) { try { job.conn.end(); } catch { /* ignore */ } }
  }, 4000);
  return true;
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (FINAL.has(j.status) && now - (j.endedAt || j.createdAt) > JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size > MAX_JOBS) {
    const finished = [...jobs.values()].filter((j) => FINAL.has(j.status)).sort((a, b) => a.createdAt - b.createdAt);
    while (jobs.size > MAX_JOBS && finished.length) jobs.delete(finished.shift().id);
  }
}
setInterval(pruneJobs, 10 * 60 * 1000).unref();

// ============================================================ Zabbix versions
let versionCache = { at: 0, data: null };
async function getVersions() {
  if (versionCache.data && Date.now() - versionCache.at < 60 * 60 * 1000) return versionCache.data;
  try {
    const res = await fetch(`${ZBX_REPO_BASE}/`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const set = new Set();
    for (const m of html.matchAll(/href="(?:[^"]*\/)?(\d+)\.(\d+)\/"/g)) {
      if (Number(m[1]) >= 6) set.add(`${m[1]}.${m[2]}`);
    }
    const versions = [...set].sort((a, b) => {
      const [a1, a2] = a.split('.').map(Number);
      const [b1, b2] = b.split('.').map(Number);
      return a1 - b1 || a2 - b2;
    });
    if (!versions.length) throw new Error('ไม่พบ version');
    versionCache = { at: Date.now(), data: { versions, source: 'repo' } };
  } catch (e) {
    versionCache = { at: Date.now() - 55 * 60 * 1000, data: { versions: FALLBACK_VERSIONS, source: 'fallback', error: e.message } };
  }
  return versionCache.data;
}

// ============================================================ HTTP
const app = express();
app.disable('x-powered-by');

// ให้ electron/main.js รู้ว่า server พร้อมแล้ว (อยู่ก่อน Basic Auth — ไม่มีข้อมูลลับ)
app.get('/api/ping', (_req, res) => {
  exitWhenIdle(OPEN_GRACE_MS); // กำลังจะเปิดหน้าต่าง — อย่าเพิ่งปิด
  res.set('Cache-Control', 'no-store').json({ app: 'zabbix-remote-installer' });
});
appOnly.install(app, PORT); // เปิดได้จากหน้าต่างของโปรแกรมเท่านั้น (เมื่อเปิดผ่าน electron/main.js)

// ============================================================ ปิด server เมื่อปิดหน้าต่างโปรแกรม
// เฉพาะตอนเปิดผ่าน electron/main.js (NIPA_EXIT_ON_CLOSE=1) — npm start ไม่ปิดเอง
// ทุกหน้าต่างต่อ /api/presence ค้างไว้ (shell.js) · ไม่เหลือหน้าต่างเกิน CLOSE_GRACE_MS (กัน reload) → ปิด
// ยังมีงานติดตั้งค้าง → รอจนเสร็จก่อน
const EXIT_ON_CLOSE = process.env.NIPA_EXIT_ON_CLOSE === '1';
const CLOSE_GRACE_MS = 8000;
const OPEN_GRACE_MS = 60000;
let openWindows = 0;
let idleTimer = null;

function exitWhenIdle(ms) {
  clearTimeout(idleTimer);
  if (!EXIT_ON_CLOSE || openWindows) return;
  idleTimer = setTimeout(() => {
    if ([...jobs.values()].some((j) => !FINAL.has(j.status))) return exitWhenIdle(5000);
    console.log('ปิดหน้าต่างโปรแกรมแล้ว — ปิด server');
    process.exit(0);
  }, ms);
}
exitWhenIdle(OPEN_GRACE_MS); // ไม่มีหน้าต่างมาเลย (เช่น เปิด browser ไม่ได้) ก็ไม่ค้างไว้

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

if (WEB_USER && WEB_PASS) {
  app.use((req, res, next) => {
    const [type, b64] = (req.headers.authorization || '').split(' ');
    if (type === 'Basic' && b64) {
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i >= 0 && safeEqual(decoded.slice(0, i), WEB_USER) && safeEqual(decoded.slice(i + 1), WEB_PASS)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Migration tools", charset="UTF-8"').status(401).send('Unauthorized');
  });
}

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json({ limit: '64kb' }));

app.get('/api/presence', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  openWindows++;
  clearTimeout(idleTimer);
  const keepAlive = setInterval(() => res.write(': ka\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    openWindows--;
    exitWhenIdle(CLOSE_GRACE_MS);
  });
});

app.use(serveAppDir('public'));
// ฟอนต์ self-host (ใช้งานได้แม้เครื่องที่รันเว็บไม่มี internet)
app.use('/fonts/anuphan', serveAppDir('node_modules/@fontsource-variable/anuphan', { maxAge: 30 * 86400e3, immutable: true }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get('/api/update', wrap(async (req, res) => res.json(await updater.check(req.query.force === '1'))));

app.post('/api/update/install', wrap(async (req, res) => {
  if (!req.is('application/json')) return res.status(415).json({ error: 'Unsupported Media Type' });
  res.json(await updater.start()); // คืนทันที — ดาวน์โหลด/ติดตั้งทำเบื้องหลัง ตัวติดตั้งปิดโปรแกรมนี้เองตอนเริ่มติดตั้ง
}));

app.get('/api/update/progress', (_req, res) => res.set('Cache-Control', 'no-store').json(updater.progress()));

app.get('/api/versions', wrap(async (_req, res) => {
  res.json(await getVersions());
}));

// สถานะ VPN + ฟังก์ชันที่ต้องใช้ VPN — ดู lib/vpn.js (?refresh=1 = ตรวจใหม่ ไม่ใช้ผลที่จำไว้)
app.get('/api/vpn', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await vpn.status({ nipaApiUrl: nipaConfig().authUrl }, req.query.refresh === '1'));
}));

// Nipa Cloud API (Security Groups / รายชื่อเครื่อง) — ดู lib/nipa.js
app.use('/api/nipa', createNipaRouter());

// ============================================================ settings (ไม่มี secret)
function systemInfo() {
  const nipa = nipaConfig();
  return {
    nipaAuthUrl: nipa.authUrl,
    nipaRegion: nipa.region || null,
    webAuth: Boolean(WEB_USER && WEB_PASS),
    listen: `${HOST}:${PORT}`,
    zbxRepo: ZBX_REPO_BASE,
    zabbixApi: { tokenSet: Boolean(getSecret('zabbixApiToken')) }, // ไม่ส่งค่า token
    adminHost: { passwordSet: Boolean(getSecret('adminSshPassword')), configured: adminCli.isConfigured() }, // ไม่ส่ง password
  };
}

// เครื่องที่รู้ว่ามี Zabbix แล้ว (จากการติดตั้ง / ทดสอบการเชื่อมต่อ) — ดู lib/zabbix-hosts.js
app.get('/api/zabbix-hosts', (req, res) => {
  res.json({ hosts: zbxHosts.listForProject(req.query.projectId) });
});

app.get('/api/settings', (_req, res) => {
  res.json({ settings: loadSettings(), system: systemInfo() });
});

app.put('/api/settings', wrap(async (req, res) => {
  if (!req.is('application/json')) throw new HttpError(415, 'ต้องส่งเป็น application/json');
  const body = req.body || {};
  const sec = body.secrets || {};
  // host key ของเครื่อง admin: server เป็นคนตั้ง — เบราว์เซอร์สั่งได้แค่ "ล้าง" (หรือล้างเองเมื่อเปลี่ยน host/port)
  const prev = loadSettings().adminHost;
  const incoming = body.settings && typeof body.settings === 'object' ? { ...body.settings } : {};
  if (incoming.adminHost && typeof incoming.adminHost === 'object') {
    const ah = incoming.adminHost;
    const moved = String(ah.host || '').trim() !== prev.host || Number(ah.port) !== prev.port;
    incoming.adminHost = { ...ah, fingerprint: sec.resetAdminHostKey || moved ? '' : prev.fingerprint };
  }
  const settings = saveSettings(incoming);
  // token: ส่งมาเฉพาะตอนตั้ง/เปลี่ยน — ว่าง = ใช้ค่าเดิม
  if (sec.clearAdminSshPassword) setSecret('adminSshPassword', null);
  else if (typeof sec.adminSshPassword === 'string' && sec.adminSshPassword) {
    if (sec.adminSshPassword.length > 512 || /[\r\n]/.test(sec.adminSshPassword)) throw new HttpError(400, 'SSH password ไม่ถูกต้อง');
    setSecret('adminSshPassword', sec.adminSshPassword);
  }
  if (sec.clearZabbixApiToken) setSecret('zabbixApiToken', null);
  else if (typeof sec.zabbixApiToken === 'string' && sec.zabbixApiToken.trim()) {
    const t = sec.zabbixApiToken.trim();
    if (t.length > 512 || /\s/.test(t)) throw new HttpError(400, 'API token ไม่ถูกต้อง');
    setSecret('zabbixApiToken', t);
  }
  zabbixApi.clearCache();
  res.json({ settings, system: systemInfo() });
}));

// ทดสอบเครื่อง admin จากหน้าตั้งค่า: SSH + source openrc + openstack token issue (ไม่แสดงค่า token)
app.post('/api/admin-cli/test', wrap(async (req, res) => {
  const b = req.body || {};
  const override = {};
  if (b.host) override.host = String(b.host).trim();
  if (b.port) override.port = Number(b.port);
  if (b.user) override.user = String(b.user).replace(/[\u200B-\u200F\u2060\uFEFF]/g, '').trim(); // ตัดอักขระมองไม่เห็นจากการ copy
  if (b.openrc) override.openrc = String(b.openrc).trim();
  if (typeof b.password === 'string' && b.password) override.password = b.password;
  if (override.host && !/^[A-Za-z0-9.:-]{1,253}$/.test(override.host)) throw new HttpError(400, 'host ไม่ถูกต้อง');
  if (override.user) {
    // ชื่อ user ส่งผ่าน SSH protocol ตรง ๆ ไม่ผ่าน shell — กันแค่ช่องว่าง / อักขระควบคุม และบอกให้ชัดว่าเจออะไร
    const bad = [...new Set([...override.user].filter((ch) => /[\s\x00-\x1f\x7f]/.test(ch)))];
    if (bad.length) throw new HttpError(400, `SSH user มี${bad.some((ch) => ch === ' ') ? 'ช่องว่าง' : 'อักขระที่มองไม่เห็น (เช่น tab / ขึ้นบรรทัด)'} — ลบออกแล้วลองใหม่`);
    if (override.user.length > 128) throw new HttpError(400, 'SSH user ยาวเกิน 128 ตัวอักษร');
  }
  if (override.openrc && !/^~?[A-Za-z0-9._\/-]{1,200}$/.test(override.openrc)) throw new HttpError(400, 'path ของ openrc ไม่ถูกต้อง');
  if (override.port && !(override.port >= 1 && override.port <= 65535)) throw new HttpError(400, 'port ไม่ถูกต้อง');
  try {
    res.json({ ok: true, ...(await adminCli.test(override)), settings: loadSettings() });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
}));

// รายชื่อ host group / template / proxy จาก Zabbix (ให้เลือกในฟอร์ม)
app.get('/api/zabbix-api/catalog', wrap(async (_req, res) => {
  const url = loadSettings().zabbixApi.url;
  const token = getSecret('zabbixApiToken');
  if (!url || !token) return res.json({ configured: false });
  try {
    res.json({ configured: true, ...(await zabbixApi.catalog(url, token)) });
  } catch (e) {
    res.json({ configured: true, error: e.message });
  }
}));

// สร้าง host ให้งานที่ติดตั้ง agent สำเร็จไปแล้ว (กดทีหลัง)
app.post('/api/jobs/:id/zabbix-host', wrap(async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'ไม่พบงานนี้ (อาจถูกล้างไปแล้ว หรือ server ถูก restart)');
  if (job.service !== 'agent' || job.status !== 'success') throw new HttpError(400, 'สร้าง host ได้เฉพาะงานติดตั้ง agent ที่สำเร็จแล้ว');
  const opts = validateZabbixHost({ ...(req.body || {}), create: true });
  const r = await createZabbixHostForJob(job, opts, (s) => emit(job, 'sys', s));
  res.json({ zabbixHost: r, job: publicJob(job) });
}));

// Windows: สร้างสคริปต์ PowerShell พร้อมค่าจริง (หน้าเว็บเอาไปคัดลอก/ดาวน์โหลด)
app.post('/api/windows/agent-script', wrap(async (req, res) => {
  const body = req.body || {};
  const env = validateParams('agent', body.params);
  const hostName = String(body.hostName || '').trim();
  if (!WIN_HOSTNAME_RE.test(hostName)) throw new HttpError(400, 'ชื่อเครื่อง Windows ใช้ได้เฉพาะ A-Z a-z 0-9 - (1-63 ตัว ไม่ขึ้นต้น/ลงท้ายด้วย -)');
  const script = buildWindowsAgentScript({
    version: env.ZBX_VERSION,
    server: env.ZBX_SERVER,
    serverActive: env.ZBX_SERVER_ACTIVE,
    hostName,
    firewall: env.FIREWALL,
  });
  const safe = hostName.replace(/[^A-Za-z0-9._-]/g, '_');
  res.json({ script, fileName: `install-zabbix-agent2-${safe}.ps1`, hostName });
}));

// สร้าง host ใน Zabbix โดยไม่ต้องมี "งานติดตั้ง" (เครื่อง Windows ที่ติดตั้งเอง / สร้างล่วงหน้า)
app.post('/api/zabbix-host', wrap(async (req, res) => {
  const body = req.body || {};
  const hostName = String(body.host || '').trim();
  if (!hostName || hostName.length > 255 || /[\x00-\x1f\x7f]/.test(hostName)) throw new HttpError(400, 'ชื่อ host ไม่ถูกต้อง');
  const ip = String(body.ip || '').trim();
  if (!ip) throw new HttpError(400, 'ต้องระบุ IP ของเครื่อง (agent interface)');
  if (!RE.host.test(ip)) throw new HttpError(400, 'IP ไม่ถูกต้อง');
  const opts = validateZabbixHost({ ...body, create: true });
  const url = loadSettings().zabbixApi.url;
  const token = getSecret('zabbixApiToken');
  if (!url || !token) throw new HttpError(400, 'ยังไม่ได้ตั้งค่า Zabbix Server API ในหน้าตั้งค่า');
  const name = body.name ? String(body.name).replace(/[\r\n]/g, ' ').trim().slice(0, 255) : null;
  const zabbixHost = await withTimeout(zabbixApi.ensureAgentHost(url, token, {
    host: hostName, name, ip, groups: opts.groups, templates: opts.templates, proxy: opts.proxy,
  }), 45000, 'Zabbix API ตอบช้าเกินไป');
  res.json({ zabbixHost });
}));

// ทดสอบ Zabbix API จากหน้าตั้งค่า — ใช้ค่าที่กรอก (ถ้ามี) ไม่งั้นใช้ค่าที่บันทึกไว้
app.post('/api/zabbix-api/test', wrap(async (req, res) => {
  const body = req.body || {};
  const url = String(body.url || loadSettings().zabbixApi.url || '').trim();
  if (url && !/^https?:\/\/[^\s"'<>]{1,500}$/i.test(url)) throw new HttpError(400, 'URL ต้องขึ้นต้นด้วย http:// หรือ https://');
  const token = (typeof body.token === 'string' && body.token.trim()) || getSecret('zabbixApiToken');
  try {
    res.json({ ok: true, ...(await zabbixApi.testConnection(url, token)) });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
}));

app.post('/api/test', wrap(async (req, res) => {
  const c = validateConn(req.body && req.body.conn);
  let conn;
  try {
    const r = await sshConnect(c);
    conn = r.conn;
    const info = await probeHost(conn);
    const sudo = await checkSudo(conn, info, c.sudoPassword);
    zbxHosts.recordProbe(validateMeta(req.body && req.body.meta), c.host, info);
    res.json({ ok: true, fingerprint: r.fingerprint, info, sudo });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    res.json({ ok: false, error: e.message });
  } finally {
    if (conn) conn.end();
  }
}));

app.post('/api/jobs', wrap(async (req, res) => {
  const body = req.body || {};
  const service = String(body.service || '');
  const c = validateConn(body.conn);
  const env = validateParams(service, body.params);
  const meta = validateMeta(body.meta);
  const zabbixHostReq = service === 'agent' ? validateZabbixHost(body.zabbixHost) : null;

  for (const j of jobs.values()) {
    if (!FINAL.has(j.status) && j.host === c.host) {
      throw new HttpError(409, `มีงานกำลังรันบน ${c.host} อยู่แล้ว (job ${j.id}) — รอให้เสร็จก่อน`);
    }
  }
  pruneJobs();

  const secrets = [c.password, c.sudoPassword, env.DB_PASS, env.DB_ADMIN_PASS];
  const job = {
    id: crypto.randomBytes(5).toString('hex'),
    service,
    host: c.host,
    port: c.port,
    username: c.username,
    status: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    endedAt: null,
    exitCode: null,
    error: null,
    result: null,
    hostInfo: null,
    displayParams: describeParams(service, env),
    meta,
    zabbixHostReq,
    zabbixHost: null,
    lines: [],
    droppedLines: 0,
    clients: new Set(),
    mask: makeMasker(secrets),
    conn: null,
    stream: null,
    remoteDir: null,
    cancelRequested: false,
  };
  jobs.set(job.id, job);
  startOrQueue(job, c, env); // ทำงานเบื้องหลัง — ติดตามผลผ่าน SSE
  res.status(201).json({ id: job.id });
}));

app.get('/api/jobs', (req, res) => {
  const pid = req.query.projectId ? String(req.query.projectId) : null;
  const list = [...jobs.values()]
    .filter((j) => !pid || (j.meta && j.meta.projectId === pid))
    .sort((a, b) => b.createdAt - a.createdAt).map(publicJob);
  res.json({ jobs: list });
});

function getJob(req) {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'ไม่พบงานนี้ (อาจถูกล้างไปแล้ว หรือ server ถูก restart)');
  return job;
}

app.get('/api/jobs/:id', wrap(async (req, res) => {
  const job = getJob(req);
  res.json({ job: publicJob(job), lines: job.lines });
}));

app.get('/api/jobs/:id/stream', wrap(async (req, res) => {
  const job = getJob(req);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  sseSend(res, 'snapshot', { job: publicJob(job), lines: job.lines });
  if (FINAL.has(job.status)) {
    sseSend(res, 'done', {});
    return res.end();
  }
  job.clients.add(res);
  const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 20000);
  req.on('close', () => { clearInterval(hb); job.clients.delete(res); });
}));

app.post('/api/jobs/:id/cancel', wrap(async (req, res) => {
  const job = getJob(req);
  if (!cancelJob(job)) throw new HttpError(409, 'งานนี้จบไปแล้ว หรือกำลังยกเลิกอยู่');
  res.json({ ok: true });
}));

app.get('/api/jobs/:id/log', wrap(async (req, res) => {
  const job = getJob(req);
  const pad = (n) => String(n).padStart(2, '0');
  const ts = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const head = [
    `# ${SERVICES[job.service].label} -> ${job.username}@${job.host}:${job.port}`,
    `# job ${job.id}  status=${job.status}  started=${new Date(job.startedAt || job.createdAt).toISOString()}`,
    `# params: ${Object.entries(job.displayParams).map(([k, v]) => `${k}=${v}`).join(' ')}`,
    '',
  ];
  const body = job.lines.map((l) => `${ts(l.t)} ${l.k === 'out' ? '' : `[web] `}${l.s}`);
  const safeHost = job.host.replace(/[^A-Za-z0-9.-]/g, '_');
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="zabbix-${job.service}-${safeHost}-${job.id}.log"`);
  res.send(head.concat(body).join('\n') + '\n');
}));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Internal error' });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Migration tools: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !(WEB_USER && WEB_PASS)) {
    console.warn('[WARN] เปิดให้เข้าจากเครื่องอื่นได้แต่ไม่ได้ตั้ง WEB_USER/WEB_PASS — ใครก็ได้ที่เข้าถึง port นี้สามารถสั่งติดตั้งได้');
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[ERROR] port ${PORT} ถูกใช้อยู่ — อาจเปิดโปรแกรมนี้ไว้แล้ว (ลองเปิด http://127.0.0.1:${PORT}) หรือตั้ง PORT อื่น`);
  } else {
    console.error(e);
  }
  process.exit(1);
});
