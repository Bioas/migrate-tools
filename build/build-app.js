#!/usr/bin/env node
'use strict';
/*
 * แพ็กโปรแกรม (Electron) เป็นโฟลเดอร์พร้อมรัน
 *   npm run build:app                                  Windows x64 → dist/app/MigrationTools.exe + resources/app.asar
 *   npm run build:app -- --platform=darwin --arch=arm64   macOS Apple Silicon → dist/app-mac-arm64/Migration tools.app
 *   npm run build:app -- --platform=darwin --arch=x64     macOS Intel         → dist/app-mac-x64/Migration tools.app
 *
 * Windows: โฟลเดอร์นี้คือสิ่งที่ตัวติดตั้ง (build/build-installer.js) บีบเป็น payload ลงไปในเครื่องผู้ใช้
 * macOS:   ต้องรันบน macOS เท่านั้น (Electron.framework ใช้ symlink — แพ็กจาก Windows ได้แอปที่พัง)
 *          แล้วใช้ `npm run build:mac` เซ็น ad-hoc + สร้าง .dmg / .zip (ดู build/build-mac.js, .github/workflows/macos.yml)
 * ต้องรัน `cd node_modules/electron && node install.js` หนึ่งครั้งก่อน ถ้า npm บล็อก install script (ดาวน์โหลด Electron)
 */
const path = require('path');
const fs = require('fs');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const arg = (name, def) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const PLATFORM = arg('platform', 'win32');
const ARCH = arg('arch', 'x64');
const MAC = PLATFORM === 'darwin';
const OUT = path.join(ROOT, 'dist', MAC ? `app-mac-${ARCH}` : 'app');

// path ที่ไม่เอาเข้าโปรแกรม (ขึ้นต้นด้วย / นับจากโฟลเดอร์โปรเจกต์)
const IGNORE = [
  /^\/(dist|data|build|screenshots|\.git|\.github|\.freebuff|\.cloud-attachments)(\/|$)/,
  /^\/\.(env|gitignore|gitattributes)/, /^\/\.tmp-/, /\.log$/,
  /^\/(README\.md|package-lock\.json)$/,
  /^\/scripts\/(check-frontend|frontend-scope)\.js$/,
];

async function main() {
  if (!['win32', 'darwin'].includes(PLATFORM)) throw new Error(`--platform=${PLATFORM} ไม่รองรับ (win32 | darwin)`);
  if (!['x64', 'arm64'].includes(ARCH)) throw new Error(`--arch=${ARCH} ไม่รองรับ (x64 | arm64)`);
  if (MAC && process.platform !== 'darwin') throw new Error('แพ็ก macOS ต้องรันบน macOS (หรือ GitHub Actions: .github/workflows/macos.yml) — แพ็กจาก Windows แล้ว symlink ใน Electron.framework พัง');
  const { packager } = await import('@electron/packager');
  fs.rmSync(OUT, { recursive: true, force: true });
  const [dir] = await packager({
    dir: ROOT,
    out: path.join(ROOT, 'dist', '.pkg'),
    name: 'Migration tools',
    platform: PLATFORM,
    arch: ARCH,
    appVersion: pkg.version,
    asar: true,
    prune: true,
    overwrite: true,
    ignore: IGNORE,
    ...(MAC ? {
      icon: path.join(ROOT, 'public', 'app-icon.icns'),
      appBundleId: 'com.bioas.migration-tools',
      appCategoryType: 'public.app-category.developer-tools',
      darwinDarkModeSupport: true,
    } : {
      executableName: 'MigrationTools',
      icon: path.join(ROOT, 'public', 'app-icon.ico'),
      win32metadata: {
        CompanyName: '',
        FileDescription: 'Migration tools',
        ProductName: 'Migration tools',
        InternalName: 'MigrationTools',
        OriginalFilename: 'MigrationTools.exe',
      },
    }),
  });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.renameSync(dir, OUT);
  fs.rmSync(path.join(ROOT, 'dist', '.pkg'), { recursive: true, force: true });
  const size = (function total(d) {
    return fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? total(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  }(OUT));
  console.log(`เสร็จ: ${path.relative(ROOT, OUT)} (${(size / 1048576).toFixed(0)} MB) — ${pkg.version}${MAC ? ` · ${ARCH}` : ''}`);
}

main().catch((e) => {
  console.error(`[ERROR] ${e.message}`);
  process.exitCode = 1;
});
