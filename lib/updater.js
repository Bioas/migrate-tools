'use strict';
/*
 * อัปเดตโปรแกรม — เช็ก GitHub Releases ของ repo ใน package.json ("updateRepo": "owner/repo")
 * release ต้องแนบไฟล์ของแต่ละระบบ (tag = v<version>):
 *   Windows  MigrationTools-Setup-<version>.exe  (ชื่อเดิม NipaOpsConsole-Setup-* ให้แอปรุ่นเก่ามองเห็น)
 *   macOS    MigrationTools-<version>-mac-<arm64|x64>.zip  (ตรงกับ process.arch ของแอปที่รันอยู่)
 * install Windows: โหลด Setup ลง %TEMP% → ตรวจ sha256 (ถ้า GitHub ส่ง digest มา) → รัน /VERYSILENT แล้วตัวติดตั้งปิดโปรแกรมนี้เอง
 * install macOS:   โหลด .zip → ตรวจ sha256 → แตกด้วย ditto → สคริปต์สลับ .app (รอแอปนี้ปิด → ย้ายของเก่าเป็น backup → ใส่ของใหม่ → เปิดใหม่)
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
const WIN_ASSET_RE = /^(MigrationTools|NipaOpsConsole)-Setup-.*\.exe$/; // NipaOpsConsole = ชื่อไฟล์ของ release รุ่นก่อนเปลี่ยนชื่อ
const macAssetRe = (arch) => new RegExp(`^MigrationTools-.*-mac-${arch}\\.zip$`);

/** ไฟล์ของ release ที่ใช้กับเครื่องนี้ (platform / arch ส่งเข้าได้เพื่อทดสอบ) */
function pickAsset(assets, platform = process.platform, arch = process.arch) {
  const re = platform === 'darwin' ? macAssetRe(arch) : WIN_ASSET_RE;
  return (assets || []).find((a) => re.test(a.name)) || null;
}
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
  const base = { current: pkg.version, configured: Boolean(REPO), canInstall: IS_INSTALLED && (process.platform === 'win32' || process.platform === 'darwin') };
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
    const asset = pickAsset(rel.assets);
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

// ---------------------------------------------------------------- ติดตั้งรุ่นใหม่ (รันเบื้องหลัง — หน้าเว็บถามความคืบหน้าผ่าน progress())
// stage: idle → downloading → verifying → extracting (Setup แตกไฟล์ ~30 วินาที) → ตัวติดตั้งปิดแอปนี้เองตอนเริ่มติดตั้ง
//        failed ถ้าสะดุด (หน้าเว็บมีปุ่มลองใหม่)
const state = { stage: 'idle', platform: process.platform, version: null, received: 0, total: 0, error: null, startedAt: 0, extractingAt: 0, logFile: '' };
const RUNNING = ['downloading', 'verifying', 'extracting', 'installing'];
const EXTRACT_TIMEOUT_MS = 3 * 60e3;

const progress = () => ({ ...state, now: Date.now() });

async function download(info) {
  const url = new URL(info.asset.url);
  const mock = process.env.NIPA_UPDATE_API && url.hostname === '127.0.0.1';
  if (!mock && (url.protocol !== 'https:' || !ALLOWED_HOSTS.test(url.hostname))) throw new Error('URL ดาวน์โหลดไม่ถูกต้อง');
  const res = await fetch(url, { headers: { 'User-Agent': 'MigrationTools' }, signal: AbortSignal.timeout(10 * 60e3) });
  if (!res.ok) throw new Error(`ดาวน์โหลดไม่สำเร็จ (HTTP ${res.status})`);
  state.total = Number(res.headers.get('content-length')) || info.asset.size || 0;
  const chunks = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    state.received += value.length;
  }
  return Buffer.concat(chunks);
}

/** /Applications/Migration tools.app/Contents/MacOS/x → /Applications/Migration tools.app (ไม่ใช่ bundle → null) */
function appBundleOf(execPath) {
  const m = /^(.*?\.app)\/Contents\/MacOS\//.exec(String(execPath));
  return m ? m[1] : null;
}

/**
 * สคริปต์สลับ .app (รันด้วย /bin/sh หลังแอปปิด): swap.sh <pid> <newApp> <targetApp> <log>
 *   รอ pid จบ → ย้ายของเก่าเป็น <target>.old-<pid> → ใส่ของใหม่ (mv ไม่ได้ใช้ ditto) → ล้าง quarantine → ลบ backup → เปิดแอป
 *   ใส่ของใหม่ไม่สำเร็จ = ย้าย backup กลับและเปิดของเดิม (ผู้ใช้ไม่เหลือแอปว่าง)
 * NIPA_OPEN_CMD ไว้ทดสอบ (ค่าเริ่มต้น open)
 */
function macSwapScript() {
  return `#!/bin/sh
PID="$1"; NEW="$2"; TARGET="$3"; LOG="$4"
OPEN="\${NIPA_OPEN_CMD:-open}"
exec >>"$LOG" 2>&1
echo "[$(date)] waiting for pid $PID to quit"
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i+1))
  if [ "$i" -gt 240 ]; then echo "gave up waiting for the app to quit"; exit 1; fi
  sleep 0.5
done
BACKUP="$TARGET.old-$$"
if [ -e "$TARGET" ]; then
  mv "$TARGET" "$BACKUP" || { echo "cannot move the old app aside"; $OPEN "$TARGET"; exit 1; }
fi
if mv "$NEW" "$TARGET" 2>/dev/null || ditto "$NEW" "$TARGET"; then
  echo "new app in place"
else
  echo "install failed - restoring the old app"
  rm -rf "$TARGET"
  [ -e "$BACKUP" ] && mv "$BACKUP" "$TARGET"
  $OPEN "$TARGET"
  exit 1
fi
xattr -cr "$TARGET" 2>/dev/null || true
rm -rf "$BACKUP"
$OPEN "$TARGET"
echo "[$(date)] done"
`;
}

const execFileP = (cmd, args) => new Promise((resolve, reject) => {
  require('child_process').execFile(cmd, args, (err, stdout, stderr) => (err ? reject(new Error(`${cmd} ${err.code || ''} ${String(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout)));
});

async function runMac(file, dir) {
  state.stage = 'extracting';
  state.extractingAt = Date.now();
  const target = appBundleOf(process.execPath);
  if (!target) throw new Error('หา .app ของโปรแกรมนี้ไม่เจอ — อัปเดตอัตโนมัติใช้ได้เฉพาะแอปที่ติดตั้งแล้ว');
  if (/^\/Volumes\/|\/AppTranslocation\//.test(target)) throw new Error('โปรแกรมนี้รันจาก DMG / โฟลเดอร์ชั่วคราว — ลากไปไว้ในโฟลเดอร์ Applications แล้วเปิดจากที่นั่นก่อน จึงจะอัปเดตได้');
  try { fs.accessSync(path.dirname(target), fs.constants.W_OK); } catch {
    throw new Error(`ไม่มีสิทธิ์เขียนใน ${path.dirname(target)} — ย้ายโปรแกรมไปไว้ใน Applications ของคุณเอง (~/Applications) หรือดาวน์โหลด .dmg จากหน้า release มาติดตั้งทับ`);
  }
  const out = path.join(dir, 'extracted');
  await execFileP('/usr/bin/ditto', ['-x', '-k', file, out]);
  const apps = fs.readdirSync(out).filter((n) => n.endsWith('.app'));
  if (apps.length !== 1) throw new Error('ไฟล์อัปเดตไม่ใช่ .app ตัวเดียว — ลองใหม่');
  const script = path.join(dir, 'swap.sh');
  fs.writeFileSync(script, macSwapScript(), { mode: 0o755 });
  state.logFile = path.join(dir, 'swap.log');
  state.stage = 'installing';
  spawn('/bin/sh', [script, String(process.pid), path.join(out, apps[0]), target, state.logFile], { detached: true, stdio: 'ignore' }).unref();
  // ให้หน้าจอความคืบหน้าเห็นขั้น "ติดตั้ง" ก่อน แล้วปิดตัวเองให้สคริปต์สลับ .app (สคริปต์รอ pid นี้จบ)
  setTimeout(() => process.exit(0), 2500);
}

async function run(info) {
  const buf = await download(info);
  state.stage = 'verifying';
  if (info.asset.size && buf.length !== info.asset.size) throw new Error('ไฟล์ที่โหลดมาขนาดไม่ตรง — ลองใหม่');
  const m = /^sha256:([0-9a-f]{64})$/i.exec(info.asset.digest);
  if (m && crypto.createHash('sha256').update(buf).digest('hex') !== m[1].toLowerCase()) throw new Error('sha256 ของไฟล์ไม่ตรงกับ release');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nipa-update-'));
  const file = path.join(dir, info.asset.name);
  fs.writeFileSync(file, buf);
  if (process.platform === 'darwin') { await runMac(file, dir); return; }
  state.logFile = `${file}.log.app.log`;
  state.stage = 'extracting';
  state.extractingAt = Date.now();
  // Setup แตกไฟล์ (~30 วินาที) แล้วเปิดหน้าต่างตัวติดตั้งในโหมดอัปเดต (/update=1) ซึ่งปิดแอปนี้เอง ติดตั้งทับ และเปิดแอปใหม่ (/launch=1)
  // cwd = temp: ไม่งั้น Setup ถือโฟลเดอร์ติดตั้งของแอปไว้ ลบไม่ได้ · แอปนี้ต้องเปิดค้างไว้จนตัวติดตั้งปิดให้ (ให้หน้าจอความคืบหน้าอยู่ต่อ)
  const child = spawn(file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/launch=1', '/update=1', `/LOG=${file}.log`], { detached: true, stdio: 'ignore', cwd: dir });
  child.on('exit', (code) => {
    // ตัวติดตั้งจบทั้งที่แอปนี้ยังไม่ถูกปิด = ติดตั้งไม่สำเร็จ (ถ้าสำเร็จ แอปนี้ถูกปิดไปแล้ว ไม่มีโอกาสมาถึงตรงนี้)
    if (state.stage === 'extracting') { state.stage = 'failed'; state.error = `ตัวติดตั้งจบการทำงานก่อนเวลา (exit code ${code}) — ดู log: ${state.logFile}`; }
  });
  child.unref();
  setTimeout(() => {
    if (state.stage === 'extracting') { state.stage = 'failed'; state.error = `ตัวติดตั้งไม่เริ่มทำงานภายใน ${EXTRACT_TIMEOUT_MS / 60e3} นาที — ดู log: ${state.logFile}`; }
  }, EXTRACT_TIMEOUT_MS).unref();
}

/** เริ่มอัปเดต (คืนทันที — ดูความคืบหน้าด้วย progress()) */
async function start() {
  if (RUNNING.includes(state.stage)) return { version: state.version, already: true };
  const info = await check(true);
  if (!info.canInstall) throw new Error('อัปเดตอัตโนมัติใช้ได้เฉพาะโปรแกรมที่ติดตั้งแล้ว (Windows / macOS)');
  if (!info.available) throw new Error('ไม่มีเวอร์ชันใหม่');
  Object.assign(state, { stage: 'downloading', version: info.latest, received: 0, total: info.asset.size || 0, error: null, startedAt: Date.now(), extractingAt: 0, logFile: '' });
  run(info).catch((e) => { state.stage = 'failed'; state.error = e.message; });
  return { version: info.latest };
}

module.exports = { check, start, progress, _test: { pickAsset, appBundleOf, macSwapScript } };
