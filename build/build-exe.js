#!/usr/bin/env node
'use strict';
/*
 * สร้าง dist/NipaOpsConsole.exe — ไฟล์เดียว รันได้โดยไม่ต้องติดตั้ง Node.js (Node Single Executable Application)
 *
 *   npm run build:exe -- --node <node.exe>   node.exe ที่จะเป็น runtime ใน .exe (Node 25.5+ Windows x64)
 *   npm run build:exe                        ใช้ node ตัวที่รันคำสั่งนี้ (ต้องเป็น 25.5+ เหมือนกัน)
 *
 *   1. esbuild รวม launcher.js + server.js + lib/ + node_modules (express, ssh2 ...) เป็นไฟล์เดียว
 *      (native addon ของ ssh2 เป็น optional — ไม่รวม, ssh2 ใช้ crypto แบบ JS แทน)
 *   2. node --build-sea: สร้าง .exe จาก node.exe + โค้ด + public/ scripts/ ฟอนต์ (assets — อ่านผ่าน lib/runtime.js)
 *   3. resedit: icon + version info, ลบ signature เดิมของ node.exe (ใช้ไม่ได้แล้วหลังแก้ไฟล์),
 *      ตั้ง subsystem เป็น GUI (ดับเบิลคลิกแล้วไม่มีหน้าต่าง console)
 */
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'NipaOpsConsole.exe');
const WORK = path.join(ROOT, 'dist', '.build');
const argv = process.argv.slice(2);
const NODE_EXE = path.resolve(argv.includes('--node') ? argv[argv.indexOf('--node') + 1] : process.execPath);

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

/** ไฟล์ที่ server อ่านตอนรัน — ชื่อ asset = path ในโปรเจกต์ */
function assetFiles() {
  return [
    ...walk(path.join(ROOT, 'public')),
    ...walk(path.join(ROOT, 'scripts')).filter((f) => /\.(sh|ps1)$/.test(f)),
    ...walk(path.join(ROOT, 'node_modules/@fontsource-variable/anuphan')).filter((f) => /\.(css|woff2)$|LICENSE$/.test(f)),
  ].map(rel);
}

async function brand(file) {
  const ResEdit = await import('resedit');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const icon = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(ROOT, 'public/app-icon.ico')));
  const [group] = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, icon.icons.map((i) => i.data));

  const [vi] = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  const [a, b, c] = pkg.version.split('.').map(Number);
  vi.setFileVersion(a, b, c, 0);
  vi.setProductVersion(a, b, c, 0);
  for (const lang of vi.getAllLanguagesForStringValues()) {
    vi.setStringValues(lang, {
      ProductName: 'Nipa Ops Console',
      FileDescription: 'Nipa Ops Console',
      CompanyName: '',
      InternalName: 'NipaOpsConsole',
      OriginalFilename: path.basename(OUT),
      FileVersion: pkg.version,
      ProductVersion: pkg.version,
      LegalCopyright: '',
    });
  }
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  exe.newHeader.optionalHeader.subsystem = 2; // IMAGE_SUBSYSTEM_WINDOWS_GUI
  return Buffer.from(exe.generate());
}

async function main() {
  const version = execFileSync(NODE_EXE, ['-p', 'process.version'], { encoding: 'utf8' }).trim();
  const [major, minor] = version.slice(1).split('.').map(Number);
  if (major < 25 || (major === 25 && minor < 5)) {
    throw new Error(`${NODE_EXE} เป็น ${version} — ต้องใช้ Node 25.5 ขึ้นไป (node --build-sea) ระบุด้วย --node <node.exe>`);
  }
  console.log(`build ${rel(OUT)} — runtime ${version} (${NODE_EXE})`);
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });

  const bundle = path.join(WORK, 'app.js');
  await require('esbuild').build({
    entryPoints: [path.join(ROOT, 'launcher.js')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    target: `node${major}`,
    external: ['*.node', 'cpu-features'],
    logLevel: 'error',
  });

  const assets = Object.fromEntries(assetFiles().map((f) => [f, path.join(ROOT, f)]));
  const config = path.join(WORK, 'sea-config.json');
  const raw = path.join(WORK, 'raw.exe');
  fs.writeFileSync(config, JSON.stringify({ main: bundle, output: raw, disableExperimentalSEAWarning: true, assets }));
  execFileSync(NODE_EXE, ['--build-sea', config], { stdio: 'inherit' });

  try {
    fs.writeFileSync(OUT, await brand(raw));
  } catch (e) {
    if (e.code === 'EBUSY' || e.code === 'EPERM') throw new Error(`เขียนทับ ${OUT} ไม่ได้ — ปิดโปรแกรมทุกหน้าต่างก่อนแล้ว build ใหม่`);
    throw e;
  }
  fs.rmSync(WORK, { recursive: true, force: true });
  console.log(`เสร็จ: ${OUT} (${(fs.statSync(OUT).size / 1048576).toFixed(1)} MB, ${Object.keys(assets).length} ไฟล์ฝังใน .exe)`);
}

main().catch((e) => {
  console.error(`[ERROR] ${e.message}`);
  process.exitCode = 1;
});
