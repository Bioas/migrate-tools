'use strict';
/*
 * โหมดติดตั้ง / ถอนการติดตั้ง ของตัวแอปเอง (เรียกจาก main.js)
 *
 *   MigrationTools.exe --installer [--silent] [--launch] [--dir=<โฟลเดอร์>] [--log=<ไฟล์>]
 *       ตัวติดตั้งรันจากโฟลเดอร์แอปที่แตกไว้ (Setup.exe แตกลง temp) → คัดลอกตัวเองไปที่ปลายทาง
 *       แล้วลงทะเบียน Add/Remove Programs + ทางลัด Start Menu / Desktop
 *   MigrationTools.exe --uninstall [--silent]
 *       รันจากโฟลเดอร์ที่ติดตั้ง (Add/Remove Programs เรียกคำสั่งนี้) → ปิดแอป ลบไฟล์ ทางลัด และ registry
 *
 * ไม่มีสิทธิ์ admin ก็ติดตั้งได้ (ปลายทางเริ่มต้นอยู่ใน %LOCALAPPDATA%\Programs) — .env วางข้าง .exe แก้ไขได้
 * ข้อมูลผู้ใช้ (%APPDATA%\Migration tools) และ .env ไม่ถูกลบตอนติดตั้งทับ / ถอน (เว้นแต่เลือกลบข้อมูลตอนถอน)
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

process.noAsar = true; // คัดลอก resources\app.asar เป็นไฟล์ธรรมดา ไม่ให้ Electron มองเป็นโฟลเดอร์

const PRODUCT = 'Migration tools';
const FOLDER = 'Migration tools';
const EXE = 'MigrationTools.exe';
const REG_ROOT = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const UNINSTALL_KEY = `${REG_ROOT}\\MigrationTools`;
const OLD_INNO_KEY = `${REG_ROOT}\\{6C1D2B7E-4F3A-4E0B-9A55-2D7B0C8E41A3}_is1`; // ตัวติดตั้งรุ่นเก่า (Inno Setup)
const SOURCE = path.dirname(process.execPath);
// รุ่นก่อนเปลี่ยนชื่อเป็น Migration tools ลงทะเบียนไว้ด้วยชื่อ Nipa Ops Console — ติดตั้งใหม่แล้วเก็บของเก่าทิ้ง
const LEGACY_PRODUCT = 'Nipa Ops Console';
const LEGACY_EXE = 'NipaOpsConsole.exe';
const LEGACY_KEY = `${REG_ROOT}\\NipaOpsConsole`;

let logFile = '';
const log = (msg) => {
  if (!logFile) return;
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch { /* ignore */ }
};

const run = (cmd, args, env) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, env: { ...process.env, ...env } }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
});
const ps = (script, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], env);

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full, base) : [{ rel: path.relative(base, full), size: fs.statSync(full).size }];
  });
}

const defaultDir = () => path.join(process.env.LOCALAPPDATA, 'Programs', FOLDER);
/** ปลายทางจริงเป็นโฟลเดอร์ย่อยชื่อโปรแกรมเสมอ — เลือกโฟลเดอร์ใดก็ไม่ไปปนกับไฟล์อื่น */
const resolveTarget = (chosen) => (path.basename(chosen).toLowerCase() === FOLDER.toLowerCase() ? chosen : path.join(chosen, FOLDER));

async function installedLocation() {
  const r = await run('reg', ['query', UNINSTALL_KEY, '/v', 'InstallLocation']);
  const m = /InstallLocation\s+REG_SZ\s+(.+)/.exec(r.out);
  return m ? m[1].trim() : '';
}

async function freeBytes(dir) {
  let d = dir;
  while (d && !fs.existsSync(d)) {
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  try {
    const s = await fs.promises.statfs(d);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

/** ปิดโปรแกรมที่รันจากโฟลเดอร์นี้ (ยกเว้นตัวเองและลูกของตัวเอง) */
async function stopRunning(dir) {
  await ps(
    "$d = $env:NIPA_DIR.TrimEnd('\\') + '\\'; "
    + 'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) '
    + '-and $_.ProcessId -ne [int]$env:NIPA_PID -and $_.ParentProcessId -ne [int]$env:NIPA_PID } '
    + '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 800',
    { NIPA_DIR: dir, NIPA_PID: String(process.pid) },
  );
}

/** เวอร์ชันที่ติดตั้งอยู่ก่อนหน้า (รวมรุ่นก่อนเปลี่ยนชื่อ) — ไม่มี = ติดตั้งครั้งแรก */
async function previousVersion() {
  for (const key of [UNINSTALL_KEY, LEGACY_KEY]) {
    const r = await run('reg', ['query', key, '/v', 'DisplayVersion']);
    const m = /DisplayVersion\s+REG_SZ\s+(\S+)/.exec(r.out);
    if (m) return m[1];
  }
  return '';
}

const startMenuLink = (name = PRODUCT) => path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${name}.lnk`);
const desktopLink = (name = PRODUCT) => path.join(app.getPath('desktop'), `${name}.lnk`);

/**
 * ลบโฟลเดอร์หลังเราปิดตัว (ลองซ้ำจนลบได้) — ใช้เมื่อโปรเซสอื่นยังถือโฟลเดอร์นั้นเป็น working directory อยู่
 * เช่น Setup ที่แอปเก่าเปิดมา (รุ่น 1.0.1 ไม่ได้ตั้ง cwd ให้ Setup)
 */
function deleteLater(dir) {
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Wait-Process -Id ${process.pid} -Timeout 30`,
    `$d = ${q(dir)}`,
    'for ($i = 0; $i -lt 60; $i++) { if (-not (Test-Path -LiteralPath $d)) { break }; Remove-Item -LiteralPath $d -Recurse -Force; Start-Sleep -Seconds 1 }',
    'Remove-Item -LiteralPath $PSCommandPath -Force',
  ].join('\r\n');
  const file = path.join(os.tmpdir(), `nipa-cleanup-${process.pid}.ps1`);
  fs.writeFileSync(file, script, 'utf8');
  // cmd start: PowerShell ที่ spawn ตรง ๆ ตายพร้อมแอปที่ปิดตัว (ดู doUninstall)
  spawn('cmd.exe', ['/c', 'start', '""', '/b', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', file], { stdio: 'ignore', windowsHide: true }).unref();
}

/**
 * ลบการติดตั้งรุ่นเก่าที่ใช้ชื่อ Nipa Ops Console (โฟลเดอร์ ทางลัด registry) — ย้าย .env มาให้ถ้าที่ใหม่ยังไม่มี
 * เป็นแค่การเก็บกวาด: ตอนนี้โปรแกรมใหม่ติดตั้งเสร็จแล้ว พังตรงไหนต้องไม่ทำให้การติดตั้งล้ม (ไม่งั้นแอปไม่ถูกเปิดใหม่)
 * — บันทึก log แล้วไปต่อ
 */
async function removeLegacy(target) {
  try {
    const r = await run('reg', ['query', LEGACY_KEY, '/v', 'InstallLocation']);
    if (!r.ok) return;
    const m = /InstallLocation\s+REG_SZ\s+(.+)/.exec(r.out);
    const old = m ? m[1].trim() : '';
    // ลบเฉพาะโฟลเดอร์ที่หน้าตาเป็นของเราจริง (ชื่อโฟลเดอร์ + มี exe เดิม) ไม่เชื่อค่าใน registry อย่างเดียว
    const isOurs = old && path.basename(old).toLowerCase() === LEGACY_PRODUCT.toLowerCase()
      && path.resolve(old).toLowerCase() !== path.resolve(target).toLowerCase() && fs.existsSync(path.join(old, LEGACY_EXE));
    // ของที่ลบง่ายก่อน: ทางลัดกับรายการใน Apps (ชี้ไปไฟล์เก่าที่กำลังจะหายอยู่แล้ว)
    fs.rmSync(startMenuLink(LEGACY_PRODUCT), { force: true });
    fs.rmSync(desktopLink(LEGACY_PRODUCT), { force: true });
    if (isOurs) {
      log(`remove legacy install ${old}`);
      await stopRunning(old);
      const env = path.join(old, '.env');
      if (fs.existsSync(env) && !fs.existsSync(path.join(target, '.env'))) fs.copyFileSync(env, path.join(target, '.env'));
      try {
        fs.rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch (e) {
        log(`legacy dir not removed now (${e.code || e.message}) - will retry after exit`);
        deleteLater(old);
      }
    }
    await run('reg', ['delete', LEGACY_KEY, '/f']);
  } catch (e) {
    log(`legacy cleanup failed: ${e.message}`);
  }
}

async function doInstall(opts, progress) {
  const target = resolveTarget(opts.dir || (await installedLocation()) || defaultDir());
  log(`install -> ${target}`);
  if (fs.existsSync(target) && fs.readdirSync(target).length && !fs.existsSync(path.join(target, EXE))) {
    throw new Error('That folder is not empty and has no previous installation. Choose another folder.');
  }
  const files = walk(SOURCE);
  const total = files.reduce((n, f) => n + f.size, 0);
  if ((await freeBytes(target)) < total) throw new Error('Not enough free disk space.');

  progress(1, 'Preparing…');
  progress(3, 'Closing the running app…');
  await stopRunning(target);
  progress(6, 'Removing the old version…');
  if (fs.existsSync(target)) { // ติดตั้งทับ: ล้างของเก่า เก็บ .env ไว้
    for (const name of fs.readdirSync(target)) {
      if (name !== '.env') fs.rmSync(path.join(target, name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(target, { recursive: true });

  let done = 0;
  let last = 0;
  for (const f of files) {
    const to = path.join(target, f.rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    await fs.promises.copyFile(path.join(SOURCE, f.rel), to);
    done += f.size;
    if (Date.now() - last > 80) {
      last = Date.now();
      progress(8 + Math.round((done / total) * 82), 'Installing files…');
    }
  }

  progress(92, 'Creating shortcuts…');
  const link = { target: path.join(target, EXE), cwd: target, icon: path.join(target, EXE), iconIndex: 0, description: PRODUCT };
  fs.mkdirSync(path.dirname(startMenuLink()), { recursive: true });
  shell.writeShortcutLink(startMenuLink(), 'create', link);
  shell.writeShortcutLink(desktopLink(), 'create', link);

  progress(96, 'Finishing…');
  const exe = path.join(target, EXE);
  const values = [
    ['DisplayName', 'REG_SZ', PRODUCT], ['DisplayVersion', 'REG_SZ', app.getVersion()], ['Publisher', 'REG_SZ', PRODUCT],
    ['InstallLocation', 'REG_SZ', target], ['DisplayIcon', 'REG_SZ', exe],
    ['UninstallString', 'REG_SZ', `"${exe}" --uninstall`], ['QuietUninstallString', 'REG_SZ', `"${exe}" --uninstall --silent`],
    ['EstimatedSize', 'REG_DWORD', String(Math.round(total / 1024))], ['NoModify', 'REG_DWORD', '1'], ['NoRepair', 'REG_DWORD', '1'],
  ];
  for (const [name, type, data] of values) await run('reg', ['add', UNINSTALL_KEY, '/v', name, '/t', type, '/d', data, '/f']);
  await run('reg', ['delete', OLD_INNO_KEY, '/f']); // เคยติดตั้งด้วยตัวติดตั้งรุ่นเก่า — ใช้รายการใหม่แทน
  await removeLegacy(target);

  progress(100, 'Done');
  log('install done');
  return { target };
}

async function doUninstall(opts, progress) {
  const target = SOURCE;
  log(`uninstall ${target}`);
  progress(10, 'Closing the app…');
  await stopRunning(target);
  progress(50, 'Removing…');
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const dataDir = path.join(process.env.APPDATA, PRODUCT);
  // เราคือไฟล์ที่ต้องลบเอง — ให้สคริปต์แยกรอเราปิดตัวก่อนแล้วลบให้
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Wait-Process -Id ${process.pid} -Timeout 30`,
    `$d = ${q(target)}`,
    'for ($i = 0; $i -lt 40; $i++) {',
    opts.wipeData
      ? '  Remove-Item -LiteralPath $d -Recurse -Force'
      : "  Get-ChildItem -LiteralPath $d -Force | Where-Object { $_.Name -ne '.env' } | Remove-Item -Recurse -Force",
    '  if (-not (Get-ChildItem -LiteralPath $d -Force | Where-Object { $_.Name -ne \'.env\' })) { break }',
    '  Start-Sleep -Seconds 1',
    '}',
    'if (-not (Get-ChildItem -LiteralPath $d -Force)) { Remove-Item -LiteralPath $d -Force }', // โฟลเดอร์ว่าง (ไม่มี .env ของผู้ใช้) — ลบทิ้งด้วย
    `Remove-Item -LiteralPath ${q(startMenuLink())} -Force`,
    `Remove-Item -LiteralPath ${q(desktopLink())} -Force`,
    `reg delete ${q(UNINSTALL_KEY)} /f | Out-Null`,
    opts.wipeData ? `Remove-Item -LiteralPath ${q(dataDir)} -Recurse -Force` : '',
    'Remove-Item -LiteralPath $PSCommandPath -Force',
  ].join('\r\n');
  const file = path.join(os.tmpdir(), `nipa-uninstall-${process.pid}.ps1`);
  fs.writeFileSync(file, script, 'utf8');
  // `cmd /c start /b`: PowerShell ที่ spawn ตรง ๆ (แม้ detached) ตายพร้อมแอปที่ปิดตัว — ผ่าน cmd start ถึงอยู่รอด (ลองกับ Electron แล้ว)
  spawn('cmd.exe', ['/c', 'start', '""', '/b', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', file], { stdio: 'ignore', windowsHide: true }).unref();
  progress(100, 'Done');
  return { target };
}

function launchApp(target) {
  spawn(path.join(target, EXE), [], { detached: true, stdio: 'ignore', cwd: target }).unref();
}

function createWindow(mode, getTarget, update = false) {
  const win = new BrowserWindow({
    width: 800, height: 600, resizable: false, maximizable: false, fullscreenable: false,
    frame: false, transparent: true, show: false, title: `${PRODUCT} ${mode === 'uninstall' ? 'Uninstall' : update ? 'Update' : 'Setup'}`,
    icon: path.join(__dirname, '..', 'public', 'app-icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'installer', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.setMenu(null);
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, 'installer', 'index.html'));

  let busy = false; // กำลังทำงาน — ปิดหน้าต่างไม่ได้
  let finished = false; // ทำเสร็จแล้ว — ปิดได้ แต่เริ่มซ้ำไม่ได้
  const send = (pct, text) => win.webContents.send('setup:progress', { pct, text });

  ipcMain.handle('setup:info', async () => {
    const dir = mode === 'uninstall' ? SOURCE : resolveTarget((await installedLocation()) || defaultDir());
    const required = walk(SOURCE).reduce((n, f) => n + f.size, 0);
    return { mode, update, from: update ? await previousVersion() : '', name: PRODUCT, version: app.getVersion(), dir, required, available: await freeBytes(dir) };
  });
  ipcMain.handle('setup:choose', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose install location' });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = resolveTarget(r.filePaths[0]);
    return { dir, available: await freeBytes(dir) };
  });
  ipcMain.handle('setup:start', async (_e, opts) => {
    if (busy || finished) return { ok: false, error: 'Already running' };
    busy = true;
    try {
      const r = mode === 'uninstall' ? await doUninstall(opts || {}, send) : await doInstall(opts || {}, send);
      getTarget.value = r.target;
      busy = false;
      finished = true;
      return { ok: true };
    } catch (e) {
      log(`error: ${e.message}`);
      busy = false;
      return { ok: false, error: e.message };
    }
  });
  ipcMain.on('setup:launch', () => {
    if (getTarget.value) launchApp(getTarget.value);
    app.quit();
  });
  ipcMain.on('setup:close', () => { if (!busy) app.quit(); });
  return win;
}

/** mode: 'install' | 'uninstall' · args: { silent, launch, dir, log } */
function start(mode, args) {
  logFile = args.log || '';
  app.setPath('userData', path.join(os.tmpdir(), `nipa-setup-${process.pid}`)); // ไม่ปนกับ profile ของแอป
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { try { fs.rmSync(app.getPath('userData'), { recursive: true, force: true }); } catch { /* ignore */ } });
  // โหมดอัปเดต: เปิดจากปุ่มอัปเดตในแอป (--update) หรือแอปรุ่นเก่าที่ส่ง /VERYSILENT พร้อม /launch=1 (เดิมเงียบสนิท ผู้ใช้เห็นแอปหายไปเฉย ๆ)
  // → แสดงหน้าความคืบหน้า เริ่มเองไม่ต้องกด แล้วเปิดแอปใหม่เอง · /VERYSILENT เฉย ๆ (ไม่มี launch) ยังเงียบเหมือนเดิม
  const update = mode === 'install' && Boolean(args.update || (args.silent && args.launch));
  app.whenReady().then(async () => {
    if (!args.silent || update) {
      createWindow(mode, {}, update);
      return;
    }
    try {
      const noop = () => {};
      const r = mode === 'uninstall' ? await doUninstall({}, noop) : await doInstall({ dir: args.dir }, noop);
      if (mode === 'install' && args.launch) launchApp(r.target);
      // ถอน: สคริปต์ลบ (cmd start → PowerShell) ต้องมีเวลาเริ่มก่อนเราปิดตัว ไม่งั้นถูกฆ่าไปด้วย
      if (mode === 'uninstall') await new Promise((resolve) => setTimeout(resolve, 3000));
      app.exit(0);
    } catch (e) {
      log(`error: ${e.message}`);
      app.exit(1);
    }
  });
}

module.exports = { start, _test: { removeLegacy, previousVersion } }; // _test: ใช้ในชุดทดสอบการล้างของเก่า
