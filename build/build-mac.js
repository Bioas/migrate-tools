#!/usr/bin/env node
'use strict';
/*
 * macOS: เซ็นแอปแบบ ad-hoc + สร้างไฟล์แจก (ต้องรันบน macOS — ใช้ codesign / ditto / hdiutil ของระบบ)
 *   npm run build:app -- --platform=darwin --arch=arm64
 *   npm run build:mac -- --arch=arm64
 *   → dist/MigrationTools-<version>-mac-arm64.dmg   (ติดตั้งครั้งแรก: ลาก .app ไปไว้ใน Applications)
 *     dist/MigrationTools-<version>-mac-arm64.zip   (ตัวอัปเดตในแอปใช้ไฟล์นี้ — lib/updater.js)
 *
 * เซ็นแค่ ad-hoc (ไม่มี Apple Developer ID / notarization): Apple Silicon ต้องมีลายเซ็นอย่างน้อย ad-hoc ถึงจะรัน
 * แต่ Gatekeeper จะบล็อกไฟล์ที่โหลดผ่านเบราว์เซอร์ครั้งแรก (ดู README: คลิกขวา → Open หรือ xattr -dr com.apple.quarantine)
 * ตัวอัปเดตในแอปโหลดด้วย Node (ไม่ติด quarantine) จึงไม่เจอการบล็อกนี้
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const arg = (name, def) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const ARCH = arg('arch', process.arch === 'arm64' ? 'arm64' : 'x64');
const APP_NAME = 'Migration tools';
const SRC = path.join(ROOT, 'dist', `app-mac-${ARCH}`, `${APP_NAME}.app`);
const BASE = `MigrationTools-${pkg.version}-mac-${ARCH}`;
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

if (process.platform !== 'darwin') {
  console.error('[ERROR] build:mac ต้องรันบน macOS (ใช้ codesign / ditto / hdiutil) — บน Windows ให้ใช้ GitHub Actions: .github/workflows/macos.yml');
  process.exit(1);
}
if (!fs.existsSync(SRC)) {
  console.error(`[ERROR] ไม่พบ ${path.relative(ROOT, SRC)} — รัน: npm run build:app -- --platform=darwin --arch=${ARCH}`);
  process.exit(1);
}

console.log(`> codesign (ad-hoc) ${APP_NAME}.app`);
run('codesign', ['--force', '--deep', '--sign', '-', SRC]);
run('codesign', ['--verify', '--deep', '--strict', SRC]);

const dist = path.join(ROOT, 'dist');
const zip = path.join(dist, `${BASE}.zip`);
const dmg = path.join(dist, `${BASE}.dmg`);
fs.rmSync(zip, { force: true });
fs.rmSync(dmg, { force: true });

console.log(`> ${path.basename(zip)}`);
run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', SRC, zip]);

console.log(`> ${path.basename(dmg)}`);
const stage = fs.mkdtempSync(path.join(dist, '.dmg-stage-'));
try {
  run('ditto', [SRC, path.join(stage, `${APP_NAME}.app`)]);
  fs.symlinkSync('/Applications', path.join(stage, 'Applications'));
  run('hdiutil', ['create', '-volname', APP_NAME, '-srcfolder', stage, '-ov', '-format', 'UDZO', dmg]);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}

for (const f of [dmg, zip]) console.log(`${(fs.statSync(f).size / 1048576).toFixed(1)} MB  sha256 ${sha256(f)}  ${path.basename(f)}`);
