'use strict';
// หน้าตัวติดตั้ง / ถอนการติดตั้ง (การ์ด) — คุยกับ electron/installer.js ผ่าน preload (window.setup)
const $ = (id) => document.getElementById(id);
const fmt = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1048576))} MB`);
const show = (el, on) => { el.hidden = !on; };

let mode = 'install';
let state = 'ready'; // ready | running | done

function set(next, text) {
  state = next;
  show($('pick'), next === 'ready' && mode === 'install');
  show($('wipeRow'), next === 'ready' && mode === 'uninstall');
  show($('go'), next !== 'running');
  show($('bar'), next === 'running');
  show($('status'), next !== 'ready');
  $('close').disabled = next === 'running';
  if (text != null) $('status').textContent = text;
}

function paint(dir, available) {
  $('path').textContent = `Install to ${dir}`;
  $('path').dataset.dir = dir;
  $('avail').textContent = `Available: ${Number.isFinite(available) ? fmt(available) : '—'}`;
}

(async () => {
  const info = await window.setup.info();
  mode = info.mode;
  document.title = `${info.name} ${mode === 'uninstall' ? 'Uninstall' : 'Setup'}`;
  $('name').textContent = info.name;
  $('ver').textContent = mode === 'uninstall' ? `Uninstall · Version ${info.version}` : `Version ${info.version}`;
  $('req').textContent = `Required: ${fmt(info.required)}`;
  paint(info.dir, info.available);
  $('go').textContent = mode === 'uninstall' ? 'Uninstall' : 'Install';
  set('ready');
})();

$('change').addEventListener('click', async () => {
  const r = await window.setup.choose();
  if (r) paint(r.dir, r.available);
});

window.setup.onProgress(({ pct, text }) => {
  $('fill').style.width = `${pct}%`;
  $('status').textContent = text;
});

$('go').addEventListener('click', async () => {
  if (state === 'done') {
    if (mode === 'uninstall') window.setup.close();
    else window.setup.launch();
    return;
  }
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
  set('done', mode === 'uninstall' ? 'Uninstalled.' : 'Installed successfully.');
  $('go').textContent = mode === 'uninstall' ? 'Close' : 'Launch';
});

$('close').addEventListener('click', () => window.setup.close());
