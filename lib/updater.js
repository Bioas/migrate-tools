'use strict';
/*
 * อัปเดตโปรแกรม — เช็ก GitHub Releases ของ repo ใน package.json ("updateRepo": "owner/repo")
 * release ต้องแนบ MigrationTools-Setup-<version>.exe (tag = v<version>)
 * install: โหลด Setup ลง %TEMP% → ตรวจ sha256 (ถ้า GitHub ส่ง digest มา) → รัน /VERYSILENT แล้วปิดโปรแกรมตัวเอง
 * URL ดาวน์โหลดมาจาก API ของ repo ที่ตั้งไว้เท่านั้น ไม่รับจาก client
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const pkg = require('../package.json');
const { IS_INSTALLED } = require('./runtime');

const REPO = process.env.NIPA_UPDATE_REPO || pkg.updateRepo || '';
// ชี้ API ไปที่อื่น (ใช้ทดสอบกับ mock server เท่านั้น) — ตั้งแล้วอนุญาตดาวน์โหลดจาก loopback ด้วย
const API = process.env.NIPA_UPDATE_API || 'https://api.github.com';
const ASSET_RE = /^(MigrationTools|NipaOpsConsole)-Setup-.*\.exe$/; // NipaOpsConsole = ชื่อไฟล์ของ release รุ่นก่อนเปลี่ยนชื่อ
const CACHE_MS = 6 * 3600e3;
const ALLOWED_HOSTS = /^(github\.com|api\.github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)$/;

let cache = { at: 0, data: null };

const parse = (v) => String(v).replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
function isNewer(a, b) {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

async function check(force = false) {
  const base = { current: pkg.version, configured: Boolean(REPO), canInstall: IS_INSTALLED && process.platform === 'win32' };
  if (!REPO) return { ...base, available: false };
  if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  let data;
  try {
    const res = await fetch(`${API}/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MigrationTools' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const rel = await res.json();
    const asset = (rel.assets || []).find((a) => ASSET_RE.test(a.name));
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    data = {
      ...base, latest, asset: asset ? { name: asset.name, url: asset.browser_download_url, size: asset.size, digest: asset.digest || '' } : null,
      available: Boolean(asset) && isNewer(latest, pkg.version), notes: String(rel.body || '').slice(0, 2000), page: rel.html_url,
    };
  } catch (e) {
    return { ...base, available: false, error: e.message }; // ไม่ cache error
  }
  cache = { at: Date.now(), data };
  return data;
}

async function install() {
  const info = await check(true);
  if (!info.canInstall) throw new Error('อัปเดตอัตโนมัติใช้ได้เฉพาะตัวติดตั้ง .exe บน Windows');
  if (!info.available) throw new Error('ไม่มีเวอร์ชันใหม่');
  const url = new URL(info.asset.url);
  const mock = process.env.NIPA_UPDATE_API && url.hostname === '127.0.0.1';
  if (!mock && (url.protocol !== 'https:' || !ALLOWED_HOSTS.test(url.hostname))) throw new Error('URL ดาวน์โหลดไม่ถูกต้อง');

  const res = await fetch(url, { headers: { 'User-Agent': 'MigrationTools' }, signal: AbortSignal.timeout(10 * 60e3) });
  if (!res.ok) throw new Error(`ดาวน์โหลดไม่สำเร็จ (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (info.asset.size && buf.length !== info.asset.size) throw new Error('ไฟล์ที่โหลดมาขนาดไม่ตรง — ลองใหม่');
  const m = /^sha256:([0-9a-f]{64})$/i.exec(info.asset.digest);
  if (m && crypto.createHash('sha256').update(buf).digest('hex') !== m[1].toLowerCase()) throw new Error('sha256 ของไฟล์ไม่ตรงกับ release');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nipa-update-'));
  const file = path.join(dir, info.asset.name);
  fs.writeFileSync(file, buf);
  // setup ปิดโปรแกรมเดิม (/CLOSEAPPLICATIONS) ติดตั้งทับ แล้วเปิดโปรแกรมใหม่เอง (/launch=1)
  spawn(file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/launch=1', `/LOG=${file}.log`], { detached: true, stdio: 'ignore', cwd: dir }).unref(); // cwd = temp: ไม่งั้น Setup ถือโฟลเดอร์ติดตั้งของแอปไว้ ลบไม่ได้
  return { version: info.latest };
}

module.exports = { check, install };
