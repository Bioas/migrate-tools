'use strict';
/*
 * จำว่าเครื่องไหนมี Zabbix แล้ว — Nipa API ไม่มีข้อมูลนี้ จึงเก็บเองจาก 2 แหล่ง
 *   install  ติดตั้งสำเร็จผ่านเว็บนี้
 *   probe    กด "ทดสอบการเชื่อมต่อ" แล้วอ่าน package zabbix-* จาก dpkg
 * เก็บใน data/zabbix-hosts.json แยกตาม project — key = serverId (หรือ ip:<host> ถ้าไม่ได้เลือกจากรายการเครื่อง)
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./runtime');

const FILE = path.join(DATA_DIR, 'zabbix-hosts.json');
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

let cache = null;

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = {}; }
  if (!cache || typeof cache !== 'object') cache = {};
  return cache;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[zabbix-hosts] บันทึกไม่ได้:', e.message);
  }
}

// "zabbix-agent2=1:7.0.5-1+ubuntu22.04" -> { agent: '7.0.5' }
function fromPackages(pkgs) {
  const out = { agent: null, proxy: null };
  for (const p of pkgs || []) {
    const m = String(p).match(/^(zabbix-[a-z0-9-]+)=(?:\d+:)?(\d+\.\d+(?:\.\d+)?)/);
    if (!m) continue;
    if (/^zabbix-agent2?$/.test(m[1]) && !out.agent) out.agent = m[2];
    if (/^zabbix-proxy-/.test(m[1]) && !out.proxy) out.proxy = m[2];
  }
  return out;
}

function keyOf(meta, host) {
  return meta && meta.serverId && ID_RE.test(meta.serverId) ? meta.serverId : `ip:${host}`;
}

function put(meta, host, patch) {
  if (!meta || !meta.projectId || !ID_RE.test(meta.projectId)) return;
  const db = load();
  const proj = db[meta.projectId] || (db[meta.projectId] = {});
  const key = keyOf(meta, host);
  proj[key] = {
    ...(proj[key] || {}),
    serverId: meta.serverId || null,
    serverName: meta.serverName || (proj[key] && proj[key].serverName) || null,
    host,
    ...patch,
    checkedAt: Date.now(),
  };
  save();
}

// ผลจาก "ทดสอบการเชื่อมต่อ" — เป็นสถานะจริงล่าสุดของเครื่อง (รวมกรณีไม่มี zabbix เลย)
function recordProbe(meta, host, info) {
  const v = fromPackages(info.packages);
  put(meta, host, { agent: v.agent, proxy: v.proxy, hostname: info.hostname || null, source: 'probe' });
}

// ติดตั้งสำเร็จ — service ที่ติดตั้งใช้ version จากผลลัพธ์ ส่วนอีก service ใช้ค่าที่ตรวจเจอก่อนติดตั้ง
function recordInstall(job, env) {
  const before = fromPackages(job.hostInfo && job.hostInfo.packages);
  const version = (job.result && /^\d+\.\d+/.test(job.result.version || '') && job.result.version) || env.ZBX_VERSION;
  put(job.meta, job.host, {
    agent: job.service === 'agent' ? version : before.agent,
    proxy: job.service === 'proxy' ? version : before.proxy,
    hostname: (job.hostInfo && job.hostInfo.hostname) || null,
    zbxHostName: (job.result && (job.result.hostName || job.result.proxyName)) || null,
    source: 'install',
  });
}

function listForProject(projectId) {
  return (ID_RE.test(String(projectId || '')) && load()[projectId]) || {};
}

module.exports = { recordProbe, recordInstall, listForProject };
