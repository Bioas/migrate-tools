'use strict';
// หน้าตัวติดตั้ง / ถอนการติดตั้ง / อัปเดต (การ์ด) — คุยกับ electron/installer.js ผ่าน preload (window.setup)
const $ = (id) => document.getElementById(id);
const fmt = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1048576))} MB`);
const show = (el, on) => { el.hidden = !on; };

let info = null;
let mode = 'install';
let isUpdate = false; // อัปเดตจากในแอป: เริ่มเอง ไม่มีปุ่มให้กด เปิดแอปใหม่เองตอนจบ
let state = 'ready'; // ready | running | done

function set(next, text) {
  state = next;
  show($('pick'), next === 'ready' && mode === 'install' && !isUpdate);
  show($('wipeRow'), next === 'ready' && mode === 'uninstall');
  show($('go'), next === 'ready' || (next === 'done' && !isUpdate));
  show($('bar'), next === 'running');
  show($('pct'), next === 'running' && isUpdate);
  show($('status'), next !== 'ready');
  $('close').disabled = next === 'running';
  if (text != null) $('status').textContent = text;
}

function paint(dir, available) {
  $('path').textContent = `Install to ${dir}`;
  $('path').dataset.dir = dir;
  $('avail').textContent = `Available: ${Number.isFinite(available) ? fmt(available) : '—'}`;
}

async function startInstall() {
  show($('err'), false);
  set('running', 'Preparing…');
  const r = await window.setup.start({ dir: $('path').dataset.dir, wipeData: $('wipe').checked });
  if (!r.ok) {
    set('ready');
    $('err').textContent = r.error;
    show($('err'), true);
    $('go').textContent = 'Retry';
    return;
  }
  if (mode === 'uninstall') {
    set('done', 'Uninstalled.');
    $('go').textContent = 'Close';
  } else if (isUpdate) {
    $('fill').style.width = '100%';
    $('pct').textContent = '100%';
    set('done', `Updated to ${info.version} — starting ${info.name}…`);
    setTimeout(() => window.setup.launch(), 1500);
  } else {
    set('done', 'Installed successfully.');
    $('go').textContent = 'Launch';
  }
}

(async () => {
  info = await window.setup.info();
  mode = info.mode;
  isUpdate = Boolean(info.update);
  document.title = `${info.name} ${mode === 'uninstall' ? 'Uninstall' : isUpdate ? 'Update' : 'Setup'}`;
  $('name').textContent = isUpdate ? `Updating ${info.name}` : info.name;
  $('ver').textContent = mode === 'uninstall' ? `Uninstall · Version ${info.version}`
    : isUpdate ? (info.from ? `${info.from}  →  ${info.version}` : `Version ${info.version}`)
      : `Version ${info.version}`;
  $('req').textContent = `Required: ${fmt(info.required)}`;
  paint(info.dir, info.available);
  $('go').textContent = mode === 'uninstall' ? 'Uninstall' : 'Install';
  if (isUpdate) {
    startInstall(); // อัปเดตเริ่มเอง
    return;
  }
  set('ready');
})();

$('change').addEventListener('click', async () => {
  const r = await window.setup.choose();
  if (r) paint(r.dir, r.available);
});

window.setup.onProgress(({ pct, text }) => {
  $('fill').style.width = `${pct}%`;
  $('status').textContent = text;
  $('pct').textContent = `${Math.round(pct)}%`;
});

$('go').addEventListener('click', () => {
  if (state === 'done') {
    if (mode === 'uninstall') window.setup.close();
    else window.setup.launch();
    return;
  }
  startInstall();
});

$('close').addEventListener('click', () => window.setup.close());
