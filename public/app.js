/* หน้า Zabbix — เลือกเครื่อง / ตั้งค่า / ติดตั้ง Zabbix Agent 2 หรือ Proxy ผ่าน SSH และดู log งาน
 * ES module — helper มาจาก core.js (ดู import ด้านล่าง), shell.js เรียก zbOpen
 */
import { $, $$, api, ask, callout, copyBtn, copyText, currentPage, effectiveIpPreference, effectiveSettings, fmtTime, h, icon, nipa, pad2, projectHref, relTime, setBusy, shell, shellSettings, toast } from './core.js';
import { projectLost } from './shell.js';
import { vmConsole } from './vms.js';

// ------------------------------------------------------------ constants
const STATUS = {
  queued: ['รอคิว', 'idle'],
  connecting: ['กำลังเชื่อมต่อ', 'live'],
  running: ['กำลังติดตั้ง', 'live'],
  success: ['สำเร็จ', 'ok'],
  failed: ['ล้มเหลว', 'fail'],
  cancelled: ['ยกเลิกแล้ว', 'warn'],
};
const FINAL = new Set(['success', 'failed', 'cancelled']);
const SERVICE = {
  agent: { label: 'Zabbix Agent 2', short: 'Agent 2', script: 'install-zabbix-agent2.sh' },
  proxy: { label: 'Zabbix Proxy', short: 'Proxy', script: 'install-zabbix-proxy.sh' },
};
const SECRET_ENV = new Set(['DB_PASS', 'DB_ADMIN_PASS']);
const LS_THEME = 'zbx-remote-installer:theme';

// ขั้นตอนการติดตั้ง — ตรวจจากข้อความใน log ของ script (stage จะ "เริ่ม" เมื่อเจอบรรทัดที่ match)
const isSys = (prefix) => (l) => l.k === 'sys' && l.s.startsWith(prefix);
const isOut = (re) => (l) => l.k === 'out' && re.test(l.s);
const COMMON_STAGES = [
  { label: 'เชื่อมต่อ', match: isSys('เชื่อมต่อ SSH') },
  { label: 'ตรวจเครื่อง', match: isSys('เครื่องปลายทาง:') },
  { label: 'Zabbix repo', match: isOut(/^\[INFO\] ดาวน์โหลด .*zabbix-release/) },
];
const STAGES = {
  agent: [
    ...COMMON_STAGES,
    { label: 'ติดตั้ง package', match: isOut(/^\[INFO\] ติดตั้ง zabbix-agent2=/) },
    { label: 'ตั้งค่า', match: isOut(/^\[INFO\] backup config/) },
    { label: 'Firewall + service', match: isOut(/^\[(INFO|WARN| OK )\] .*(ufw:|firewalld:|ufw\/firewalld|FIREWALL=skip|แปลง Server)/) },
  ],
  proxy: [
    ...COMMON_STAGES,
    { label: 'DB server', match: isOut(/^\[INFO\] (ติดตั้ง (mariadb|mysql)-server|(mariadb|mysql)-server ติดตั้งอยู่แล้ว|ไม่พบ mysql client)/) },
    { label: 'Proxy package', match: isOut(/^\[INFO\] ติดตั้ง zabbix-proxy-mysql=/) },
    { label: 'Database', match: isOut(/^\[INFO\] ตั้งค่าฐานข้อมูล/) },
    { label: 'Config + PSK', match: isOut(/^(\[ OK \] สร้าง PSK|\[WARN\] พบไฟล์ PSK|\[INFO\] backup config)/) },
    { label: 'Start service', match: isOut(/^\[ OK \] ตั้งค่า \/etc\/zabbix\/zabbix_proxy\.conf/) },
  ],
};


const form = $('#form');
const logEl = $('#log');
const view = { id: null, es: null, job: null, timer: null, stageIdx: -1, counts: { all: 0, warn: 0, fail: 0 }, probe: null };





function fmtClock(ms) {
  if (ms == null || ms < 0) return '--:--';
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  return hh ? `${hh}:${pad2(Math.floor(s / 60) % 60)}:${pad2(s % 60)}` : `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}
const shq = (v) => (/^[A-Za-z0-9._:,/@%+=-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
const cmpVer = (a, b) => { const [a1, a2] = a.split('.').map(Number); const [b1, b2] = b.split('.').map(Number); return a1 - b1 || a2 - b2; };




// ------------------------------------------------------------ theme
function currentTheme() {
  const t = document.documentElement.dataset.theme;
  if (t) return t;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}
$('#themeToggle').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(LS_THEME, next); } catch { /* ignore */ }
});

// ------------------------------------------------------------ form state
function setActive(el, on) {
  el.hidden = !on;
  $$('input, select, textarea', el).forEach((i) => { i.disabled = !on; });
}

function syncForm() {
  const svc = form.elements.service.value;
  $$('[data-service]').forEach((el) => setActive(el, el.dataset.service === svc));
  $$('[data-when]').forEach((el) => {
    const [name, val] = el.dataset.when.split('=');
    const ctl = form.elements[name];
    const panel = el.closest('[data-service]');
    setActive(el, (!panel || panel.dataset.service === svc) && ctl && ctl.value === val);
  });
  $('#versionHint').textContent = svc === 'agent'
    ? 'Agent ควรเป็น version เดียวกับ Zabbix Server หรือเก่ากว่า — ห้ามใหม่กว่า Server'
    : 'Proxy ต้องเป็น major.minor เดียวกับ Zabbix Server';
  $('#configSub').textContent = SERVICE[svc].label;
  // setActive เปิด input ทั้งกล่องกลับมา — checkbox สร้าง host ใช้ได้เฉพาะเมื่อตั้ง Zabbix API แล้ว
  if (svc === 'agent') $('#zhCreate').disabled = !zbxApiReady();
  scheduleWindowsScript();
  renderPreview();
}

function connValues(report = true) {
  const f = form.elements;
  for (const n of ['username', 'host', 'port', 'password']) {
    if (!f[n].checkValidity()) { if (report) f[n].reportValidity(); return null; }
  }
  return {
    host: f.host.value.trim(),
    port: Number(f.port.value) || 22,
    username: f.username.value.trim(),
    password: f.password.value,
    sudoPassword: f.sudoPassword.value,
  };
}
const connKey = () => { const f = form.elements; return `${f.username.value.trim()}@${f.host.value.trim()}:${f.port.value}`; };

function envValues() {
  const env = {};
  $$('[data-env]', form).forEach((el) => {
    if (el.disabled) return;
    const v = el.type === 'password' ? el.value : el.value.trim();
    if (v !== '') env[el.dataset.env] = v;
  });
  return env;
}

function renderPreview() {
  const f = form.elements;
  const svc = f.service.value;
  const env = envValues();
  const user = f.username.value.trim() || 'user';
  const host = isBatch() ? `<${zb.picked.size} เครื่อง>` : f.host.value.trim() || 'host';
  const port = String(f.port.value || '22');
  const nodes = [h('span', { class: 'c-com' }, `# ssh ${user}@${host}${port !== '22' ? ` -p ${port}` : ''}`), '\n'];
  const indent = user === 'root' ? '' : '     ';
  if (user !== 'root') nodes.push(h('span', { class: 'c-cmd' }, 'sudo '));
  Object.entries(env).forEach(([k, v], i) => {
    if (i) nodes.push(` \\\n${indent}`);
    nodes.push(h('span', { class: 'c-key' }, k), '=', h('span', { class: 'c-val' }, SECRET_ENV.has(k) ? '••••••••' : shq(v)));
  });
  nodes.push(` \\\n${indent}`, h('span', { class: 'c-cmd' }, 'bash'), ` ${SERVICE[svc].script} `, h('span', { class: 'c-flag' }, '-y'));
  $('#cmdPreview').replaceChildren(...nodes);
  const target = f.host.value.trim();
  $('#deployLabel').textContent = isBatch()
    ? `ติดตั้ง ${SERVICE[svc].label} บน ${zb.picked.size} เครื่อง`
    : `ติดตั้ง ${SERVICE[svc].label}${target ? ` บน ${target}` : ''}`;
}

// ------------------------------------------------------------ project + ค่าเริ่มต้นจากหน้าตั้งค่า
const BATCH_MAX = 50;
export const zb = { pid: null, servers: [], zbx: {}, mon: null, picked: new Set(), batchId: null, batchHidden: null, seenSuccess: new Set(), filter: 'all', loading: false, error: null, query: '', serverId: null, loadedAt: 0 };

function setField(name, value) {
  const el = form.elements[name];
  if (!el || value == null) return;
  if (el instanceof RadioNodeList) [...el].forEach((r) => { r.checked = r.value === value; });
  else el.value = value;
}

// เติมฟอร์มด้วยค่าจากหน้าตั้งค่า (project override > ค่ากลาง) — เรียกเมื่อเปลี่ยน project
function applyZabbixDefaults(pid) {
  const z = effectiveSettings(pid);
  form.reset();
  setField('service', z.service);
  setField('ZBX_VERSION', z.version);
  setField('username', z.sshUser);
  setField('port', String(z.sshPort));
  setField('agent_ZBX_SERVER', z.agentServer);
  setField('agent_ZBX_SERVER_ACTIVE', z.agentServerActive);
  setField('agent_FIREWALL', z.firewall);
  setField('proxy_ZBX_SERVER', z.proxyServer);
  setField('proxy_PROXY_MODE', z.proxyMode);
  setField('proxy_ENCRYPTION', z.encryption);
  view.probe = null;
  $('#probeCard').hidden = true;
  applyZabbixHostDefaults();
  syncForm();
  syncVerChips();
}

// ------------------------------------------------------------ สร้าง host ใน Zabbix หลังติดตั้ง agent
// app.js โหลดก่อน shell.js — ตอนเริ่มหน้ายังไม่มี shell ให้ถือว่ายังไม่ได้ตั้งค่า
const zbxApiReady = () => {
  if (typeof shell === 'undefined' || typeof shellSettings !== 'function') return false;
  const s = shellSettings();
  return Boolean(s && s.zabbixApi && s.zabbixApi.url && shell.system && shell.system.zabbixApi && shell.system.zabbixApi.tokenSet);
};
let zhCatalog = null;

// ชื่อ host group ตามรูปแบบในหน้าตั้งค่า ({project} = ชื่อ project ที่เปิดอยู่)
function projectGroupName() {
  const s = shellSettings();
  const pattern = (s && s.zabbixApi && s.zabbixApi.groupPattern) || '{project}';
  const p = shell.projects.find((x) => x.id === zb.pid);
  return pattern.split('{project}').join(p ? p.name : '').trim();
}

// template ตามระบบปฏิบัติการ — ชื่อ template ของแต่ละ OS ตั้งได้ในหน้าตั้งค่า
let zhOs = 'linux';
function osTemplate(os) {
  const z = (shellSettings() || {}).zabbixApi || {};
  if (os === 'windows') return z.windowsTemplate || 'Windows by Zabbix agent';
  return z.linuxTemplate || 'Linux by Zabbix agent';
}
function setZhOs(os) {
  zhOs = os;
  $$('.zh-os [data-os]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.os === os)));
  const input = $('#zhTemplates');
  if (os !== 'custom') input.value = osTemplate(os);
  input.readOnly = os !== 'custom';
  if (os === 'custom') input.focus();
}

// บอกว่า group นี้มีอยู่แล้วใน Zabbix หรือจะสร้างใหม่ (รู้ได้เมื่อโหลดรายชื่อจาก Zabbix แล้ว)
function syncGroupState() {
  const el = $('#zhGroupState');
  const names = $('#zhGroups').value.split(',').map((x) => x.trim()).filter(Boolean);
  if (!zhCatalog || !names.length) { el.textContent = ''; return; }
  const missing = names.filter((n) => !zhCatalog.groups.includes(n));
  el.textContent = missing.length ? `จะสร้างใหม่: ${missing.join(', ')}` : 'มีอยู่แล้ว';
  el.className = missing.length ? 'zh-new' : 'zh-have';
}

function applyZabbixHostDefaults() {
  const s = shellSettings();
  const z = (s && s.zabbixApi) || {};
  const ready = zbxApiReady();
  $('#zhCreate').checked = ready && z.autoCreate !== false;
  $('#zhCreate').disabled = !ready;
  $('#zhGroups').value = projectGroupName();
  setZhOs('linux'); // script ติดตั้งรองรับ Ubuntu / Debian
  $('#zhProxy').value = '';
  syncGroupState();
  $('#zhHint').replaceChildren(ready
    ? 'ตรวจก่อนว่ามี host ชื่อนี้ / IP นี้ใน Zabbix หรือยัง แล้วค่อยสร้างพร้อม template'
    : h('span', {}, 'ต้องตั้ง Zabbix Server API ใน ', h('a', { href: '#/settings' }, 'หน้าตั้งค่า'), ' ก่อน'));
  syncZabbixHost();
  if (ready) loadZbxCatalog();
}

function syncZabbixHost() { $('#zhFields').hidden = !$('#zhCreate').checked; }

async function loadZbxCatalog() {
  if (zhCatalog) return;
  try {
    const d = await api('/api/zabbix-api/catalog');
    if (!d.configured || d.error) return;
    zhCatalog = d;
    syncGroupState();
    const fill = (id, names) => $(id).replaceChildren(...names.map((n) => h('option', { value: n })));
    fill('#zhGroupList', d.groups);
    fill('#zhTplList', d.templates);
    fill('#zhProxyList', d.proxies);
  } catch { /* ไม่มีรายชื่อก็พิมพ์เองได้ */ }
}

// ค่าที่ส่งไปกับงานติดตั้ง (null = ไม่สร้าง)
function zabbixHostOptions() {
  if (form.elements.service.value !== 'agent' || !$('#zhCreate').checked || !zbxApiReady()) return null;
  const list = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
  return { create: true, groups: list($('#zhGroups').value), templates: list($('#zhTemplates').value), proxy: $('#zhProxy').value.trim() };
}
const zabbixHostRow = (zh) => ['สร้าง host ใน Zabbix', zh ? `group: ${zh.groups.join(', ') || '—'} · template: ${zh.templates.join(', ') || '—'}${zh.proxy ? ` · proxy: ${zh.proxy}` : ''}` : 'ไม่สร้าง'];

$('#zhCreate').addEventListener('change', syncZabbixHost);
$('#zhGroups').addEventListener('input', syncGroupState);
$$('.zh-os [data-os]').forEach((b) => b.addEventListener('click', () => setZhOs(b.dataset.os)));

// ------------------------------------------------------------ Windows (ติดตั้งผ่านสคริปต์)
// Windows VM ของ Nipa ไม่ได้เปิด SSH/WinRM — สร้าง PowerShell script ให้คัดลอกไปวางในเครื่อง (Console/RDP)
let winVmId = null;
let winScriptText = '';
let winFileName = '';
let winGenSeq = 0;
let winGenTimer = null;

const winHostDefault = (v) => (String((v && v.name) || '').replace(/[^A-Za-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'WINDOWS-PC');

function scheduleWindowsScript() {
  if (!winMode()) return;
  clearTimeout(winGenTimer);
  winGenTimer = setTimeout(generateWindowsScript, 300);
}

function syncWinButtons() {
  const on = winMode() && form.elements.service.value === 'agent';
  $('#winCopy').disabled = !on || !winScriptText;
  $('#winDownload').disabled = !on || !winScriptText;
}

function renderWindowsBox() {
  const v = selectedVm();
  if (!v) return;
  $('#winSub').textContent = [v.name, v.image].filter(Boolean).join(' · ');
  if (winVmId !== v.id) {
    winVmId = v.id;
    $('#winHost').value = winHostDefault(v);
    $('#winHostHint').textContent = '';
  }
  const agent = form.elements.service.value === 'agent';
  const ready = zbxApiReady();
  const want = $('#zhCreate').checked;
  $('#winNote').replaceChildren(...(agent ? [] : [callout('warn', 'บน Windows หน้านี้ติดตั้งได้เฉพาะ Zabbix Agent 2 — Zabbix Proxy ต้องติดตั้งบน Linux')]));
  $('#winSteps').replaceChildren(
    h('li', {}, h('b', {}, 'เปิด Console (noVNC) หรือ RDP'), ' เข้าเครื่องด้วย user ที่อยู่ในกลุ่ม Administrators'),
    h('li', {}, h('b', {}, 'เปิด PowerShell แบบ Run as Administrator'), ' แล้ววางสคริปต์จากปุ่ม “คัดลอก” (หรือรันไฟล์ .ps1 ที่ดาวน์โหลด)'),
    h('li', {}, h('b', {}, 'กลับมากด “สร้าง host ใน Zabbix”'), ' ด้านล่าง เพื่อให้ host พร้อม template Windows'),
  );
  $('#winLinks').replaceChildren(
    h('button', { type: 'button', class: 'text-btn', onclick: () => vmConsole(v) }, 'เปิด Console'),
    h('a', { class: 'text-btn', href: `${projectHref(zb.pid, 'vms')}/${encodeURIComponent(v.id)}` }, 'รายละเอียดเครื่อง →'),
    h('a', { class: 'text-btn', href: projectHref(zb.pid, 'sg') }, 'Security Groups →'),
  );
  $('#winHostCreate').disabled = !agent || !ready || !want;
  $('#winHostHint').textContent = !agent ? ''
    : !ready ? 'ต้องตั้ง Zabbix Server API ในหน้าตั้งค่า ก่อน'
      : !want ? 'ติ๊ก “สร้าง host ใน Zabbix” ในหัวข้อ ตั้งค่า ก่อน'
        : `group: ${$('#zhGroups').value.trim() || projectGroupName()} · template: ${$('#zhTemplates').value.trim() || osTemplate(zhOs)}`;
  syncWinButtons();
}

function syncWindowsMode() {
  const on = winMode();
  const was = !$('#winBox').hidden;
  $('#winBox').hidden = !on;
  $('.ssh-line').hidden = on;
  $('.block-target > .grid-2').hidden = on;
  $('.probe').hidden = on;
  $('.preview').hidden = on;
  $('.deploy-foot').hidden = on;
  for (const n of ['username', 'port', 'password', 'sudoPassword']) form.elements[n].disabled = on;
  form.elements.host.disabled = on || isBatch();
  if (on) {
    $('#probeCard').hidden = true;
    renderWindowsBox();
  }
  if (on && !was) {
    if (form.elements.service.value === 'agent' && zhOs !== 'custom') setZhOs('windows');
    generateWindowsScript();
  } else if (!on && was && zhOs === 'windows') {
    setZhOs('linux');
  }
}

async function generateWindowsScript() {
  if (!winMode() || form.elements.service.value !== 'agent') return;
  const pre = $('#winScript');
  const hostName = $('#winHost').value.trim();
  const params = envValues();
  const seq = ++winGenSeq;
  if (!params.ZBX_SERVER) {
    winScriptText = '';
    pre.textContent = 'กรอก Server (IP/hostname ของ Zabbix Server) ในหัวข้อ “ตั้งค่า” ก่อน — สคริปต์จะถูกสร้างให้ทันที';
    syncWinButtons();
    return;
  }
  if (!hostName) {
    winScriptText = '';
    pre.textContent = 'ใส่ Host name ก่อน';
    syncWinButtons();
    return;
  }
  try {
    const d = await api('/api/windows/agent-script', { params, hostName });
    if (seq !== winGenSeq || !winMode()) return;
    winScriptText = d.script;
    winFileName = d.fileName;
    pre.textContent = d.script;
  } catch (e) {
    if (seq !== winGenSeq) return;
    winScriptText = '';
    pre.textContent = `⚠ ${e.message}`;
  }
  syncWinButtons();
}

$('#winHost').addEventListener('input', scheduleWindowsScript);
$('#zhCreate').addEventListener('change', renderWindowsBox);
$('#zhGroups').addEventListener('input', renderWindowsBox);
$('#winCopy').addEventListener('click', (e) => { if (winScriptText) copyText(winScriptText, e.currentTarget); });
$('#winDownload').addEventListener('click', () => {
  if (!winScriptText) return;
  const url = URL.createObjectURL(new Blob([winScriptText], { type: 'text/plain;charset=utf-8' }));
  const a = h('a', { href: url, download: winFileName || 'install-zabbix-agent2.ps1' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('#winHostCreate').addEventListener('click', async (e) => {
  const vm = selectedVm();
  if (!vm) return;
  const opts = zabbixHostOptions();
  if (!opts) { toast('ติ๊ก “สร้าง host ใน Zabbix” ในหัวข้อตั้งค่า ก่อน'); return; }
  const hostName = $('#winHost').value.trim();
  const ip = preferredIp(vm);
  if (!hostName) { toast('ใส่ Host name ก่อน'); return; }
  if (!ip) { toast('เครื่องนี้ไม่มี IP สำหรับ interface ของ agent'); return; }
  const rows = [['Host name', hostName], ['Interface', `${ip}:10050`], ['Host group', opts.groups.join(', ') || '—'], ['Template', opts.templates.join(', ') || '—']];
  if (opts.proxy) rows.push(['Proxy', opts.proxy]);
  const ok = await ask({
    title: `สร้าง host "${hostName}" ใน Zabbix?`,
    body: [
      h('dl', { class: 'summary' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      callout('warn', 'สร้าง host ก่อนที่ agent จะติดตั้งก็ได้ — Zabbix จะยังไม่มีข้อมูลจนกว่า agent จะเริ่มส่งมา'),
    ],
    ok: 'สร้าง host',
  });
  if (!ok) return;
  const btn = e.currentTarget;
  setBusy(btn, true, 'กำลังสร้าง...');
  try {
    const d = await api('/api/zabbix-host', { host: hostName, name: vm.name, ip, zabbixHost: opts });
    const z = d.zabbixHost;
    toast(zhLabel(z));
    $('#winHostHint').replaceChildren(h('span', {}, zhLabel(z)),
      z.link ? h('a', { class: 'text-btn', href: z.link, target: '_blank', rel: 'noopener' }, ' เปิดใน Zabbix ↗') : null);
    loadMonitor(true);
    loadZbxHosts().then(renderVms);
  } catch (err) {
    toast(err.message);
  } finally {
    setBusy(btn, false);
  }
});

// เรียกจาก router ใน shell.js
export function zbOpen(pid, jobId) {
  if (zb.pid !== pid) {
    Object.assign(zb, { pid, servers: [], zbx: {}, mon: null, picked: new Set(), batchId: null, batchHidden: null, filter: 'all', error: null, query: '', serverId: null, loadedAt: 0 });
    $('#vmpSearch').value = '';
    applyZabbixDefaults(pid);
    syncBatchMode(); // ล้างโหมดหลายเครื่องจาก project ก่อนหน้า
    closeJob();
    loadVms();
  } else if (!zb.servers.length && !zb.loading) {
    loadVms();
  }
  renderVms();
  if (jobId && jobId !== view.id) openJob(jobId);
  loadJobs();
}

async function loadVms() {
  const pid = zb.pid;
  if (!pid) return;
  zb.loading = true;
  zb.error = null;
  $('#vmpRefresh').classList.add('spinning');
  renderVms();
  try {
    const [d] = await Promise.all([nipa('GET', `/${encodeURIComponent(pid)}/servers`), loadZbxHosts()]);
    if (pid !== zb.pid) return;
    zb.servers = d.servers;
    zb.loadedAt = d.loadedAt;
    loadMonitor(); // ไม่รอ — Zabbix API อาจช้ากว่า
    if (zb.serverId && !zb.servers.some((v) => v.id === zb.serverId)) zb.serverId = null;
    for (const id of [...zb.picked]) if (!zb.servers.some((v) => v.id === id)) zb.picked.delete(id);
  } catch (e) {
    if (pid !== zb.pid) return;
    if (e.status === 401) { projectLost(pid, e.message); return; }
    zb.error = e.message;
  } finally {
    if (pid === zb.pid) {
      zb.loading = false;
      $('#vmpRefresh').classList.remove('spinning');
      renderVms();
    }
  }
}

// เครื่องที่รู้ว่ามี Zabbix แล้ว (บันทึกตอนติดตั้งสำเร็จ / ทดสอบการเชื่อมต่อ)
async function loadZbxHosts() {
  const pid = zb.pid;
  if (!pid) return;
  try {
    const d = await api(`/api/zabbix-hosts?projectId=${encodeURIComponent(pid)}`);
    if (pid === zb.pid) zb.zbx = d.hosts || {};
  } catch { /* ไม่มีข้อมูลก็แสดงรายการเครื่องได้ตามปกติ */ }
}

// ข้อมูลจาก Zabbix Server API (ถ้าตั้งค่าไว้) — server จับคู่เครื่องกับ host/proxy ให้แล้ว
async function loadMonitor(refresh) {
  const pid = zb.pid;
  if (!pid) return;
  try {
    const d = await nipa('GET', `/${encodeURIComponent(pid)}/zabbix-monitor${refresh ? '?refresh=1' : ''}`);
    if (pid === zb.pid) zb.mon = d;
  } catch (e) {
    if (pid === zb.pid) zb.mon = { configured: true, ok: false, error: e.message };
  }
  if (pid === zb.pid) renderVms();
}
const monOf = (v) => (zb.mon && zb.mon.ok && zb.mon.matches[v.id]) || null;

function renderMonNote() {
  const el = $('#vmpMon');
  const m = zb.mon;
  el.hidden = !m;
  if (!m) return;
  if (!m.configured) {
    el.className = 'vmp-mon';
    el.replaceChildren('ยังไม่ได้เชื่อม Zabbix Server API · ', h('a', { href: '#/settings' }, 'ตั้งค่า'));
  } else if (!m.ok) {
    el.className = 'vmp-mon fail';
    el.replaceChildren(`ดึงข้อมูลจาก Zabbix Server ไม่ได้: ${m.error}`);
  } else {
    el.className = 'vmp-mon ok';
    el.replaceChildren(h('i', {}), `Zabbix ${m.server} (${m.version}) · อยู่ใน Zabbix ${Object.keys(m.matches).length} เครื่อง · อัปเดต ${fmtTime(m.checkedAt)}`);
  }
}

// คืน { agent, proxy, source, checkedAt } ของเครื่อง หรือ null ถ้ายังไม่เคยตรวจ
function zbxOf(v) {
  if (zb.zbx[v.id]) return zb.zbx[v.id];
  for (const ip of [...v.privateIps, ...v.publicIps]) if (zb.zbx[`ip:${ip}`]) return zb.zbx[`ip:${ip}`];
  return null;
}

function zbxBadge(v) {
  const z = zbxOf(v);
  const m = monOf(v);
  if (m) {
    const ver = z && (z.agent || z.proxy) ? ` · ${z.agent ? `Agent ${z.agent}` : `Proxy ${z.proxy}`}` : '';
    const how = m.matchedBy === 'ip' ? `จับคู่จาก IP ${m.ip}` : 'จับคู่จากชื่อเครื่อง';
    const tip = `ใน Zabbix: ${m.kind === 'proxy' ? 'proxy' : 'host'} "${m.name}"${m.proxy ? ` + proxy "${m.proxy}"` : ''} · ${how}`;
    if (m.kind === 'proxy') return h('span', { class: 'zbx-badge', title: tip }, 'Zabbix Proxy');
    if (m.status === 'disabled') return h('span', { class: 'zbx-badge none', title: `${tip} · host ถูกปิด (disabled)` }, 'Zabbix · ปิดอยู่');
    if (m.available === 2) return h('span', { class: 'zbx-badge warn', title: `${tip} · agent ไม่ตอบ` }, `Zabbix · agent ไม่ตอบ`);
    return h('span', { class: 'zbx-badge', title: tip }, `Zabbix${m.available === 1 ? ' ✓' : ''}${ver}`);
  }
  // ตั้ง Zabbix API ไว้และไม่พบเครื่องนี้ — ถ้าเว็บนี้ก็ไม่เคยเจอ zabbix ในเครื่อง แปลว่ายังไม่ได้ monitor
  if (zb.mon && zb.mon.ok && !(z && (z.agent || z.proxy))) return h('span', { class: 'zbx-badge none', title: 'ไม่พบเครื่องนี้ใน Zabbix Server (ทั้ง IP และชื่อ)' }, 'ไม่อยู่ใน Zabbix');
  if (!z) return null;
  const when = new Date(z.checkedAt).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' });
  const src = z.source === 'install' ? `ติดตั้งผ่านเว็บนี้ ${when}` : `ตรวจพบตอนทดสอบการเชื่อมต่อ ${when}`;
  const parts = [];
  if (z.agent) parts.push(`Agent ${z.agent}`);
  if (z.proxy) parts.push(`Proxy ${z.proxy}`);
  if (!parts.length) return h('span', { class: 'zbx-badge none', title: `ไม่พบ package zabbix · ${src}` }, 'ไม่มี Zabbix');
  return h('span', { class: 'zbx-badge', title: `${src}${z.zbxHostName ? ` · Host name ${z.zbxHostName}` : ''}` }, parts.join(' · '));
}
const hasZbx = (v) => { const z = zbxOf(v); return Boolean(monOf(v) || (z && (z.agent || z.proxy))); };

const vmIps = (v) => [...v.privateIps.map((ip) => ({ ip, kind: 'private' })), ...v.publicIps.map((ip) => ({ ip, kind: 'public' }))];
function preferredIp(v) {
  const pref = effectiveIpPreference(zb.pid);
  const list = vmIps(v);
  return (list.find((x) => x.kind === pref) || list[0] || {}).ip || '';
}
const selectedVm = () => zb.servers.find((v) => v.id === zb.serverId) || null;
// Windows VM (Nipa metadata os_type) — ติดตั้งผ่านสคริปต์ ไม่ใช้ SSH
const isWindowsVm = (v) => Boolean(v && String(v.os || '').toLowerCase() === 'windows');
const winMode = () => !isBatch() && isWindowsVm(selectedVm());

function renderVms() {
  const list = $('#vmpList');
  const z = shellSettings();
  const hideStopped = z && z.vm.hideStopped;
  const q = zb.query.toLowerCase().split(/\s+/).filter(Boolean);
  const base = zb.servers.filter((v) => !(hideStopped && v.status && v.status !== 'ACTIVE' && v.id !== zb.serverId));
  const nZbx = base.filter(hasZbx).length;
  $('#vmpCntAll').textContent = base.length;
  $('#vmpCntZbx').textContent = nZbx;
  $('#vmpCntNone').textContent = base.length - nZbx;
  $$('#vmpFilter [data-f]').forEach((b) => b.classList.toggle('on', b.dataset.f === zb.filter));
  const vis = base.filter((v) => {
    if (zb.filter === 'zbx' && !hasZbx(v)) return false;
    if (zb.filter === 'none' && hasZbx(v)) return false;
    if (!q.length) return true;
    const hay = [v.name, v.id, v.status || '', ...v.privateIps, ...v.publicIps].join(' ').toLowerCase();
    return q.every((t) => hay.includes(t));
  });
  zb.visible = vis;
  const rows = vis.map((v) => {
    const on = zb.picked.has(v.id);
    const pick = () => selectVm(v.id);
    return h('div', {
      class: `vmp-row${on ? ' on' : ''}${v.status && v.status !== 'ACTIVE' ? ' off' : ''}`, role: 'option', 'aria-selected': String(on), tabindex: '0', title: v.id,
      onclick: pick, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } },
    },
    h('span', { class: 'vmp-check', 'aria-hidden': 'true' }),
    h('span', { class: 'vmp-main' },
      h('span', { class: 'vmp-name' },
        h('i', { class: `vmp-dot${v.status === 'ACTIVE' ? ' on' : ''}`, title: v.status || 'ไม่ทราบสถานะ' }),
        h('b', {}, v.name),
        isWindowsVm(v) ? h('small', { class: 'vmp-win', title: v.image || 'Windows' }, 'Windows') : null,
        v.status && v.status !== 'ACTIVE' ? h('small', { class: 'vmp-status' }, v.status.toLowerCase().replace(/_/g, ' ')) : null),
      h('span', { class: 'vmp-ips' },
        [...v.privateIps, ...v.publicIps.map((ip) => `${ip} (public)`)].join('  ·  ') || 'ไม่มี IP')),
    zbxBadge(v));
  });
  let note = null;
  if (zb.loading && !zb.servers.length) note = h('div', { class: 'vmp-note' }, h('span', { class: 'spin' }), 'กำลังโหลดรายชื่อเครื่อง...');
  else if (zb.error) note = h('div', { class: 'vmp-note err' }, `โหลดรายชื่อเครื่องไม่ได้: ${zb.error}`, h('button', { type: 'button', class: 'text-btn', onclick: loadVms }, 'ลองอีกครั้ง'));
  else if (!zb.servers.length) note = h('div', { class: 'vmp-note' }, 'ไม่พบเครื่องใน project นี้ — กรอก IP เองด้านล่างได้');
  else if (!vis.length && zb.filter !== 'all') note = h('div', { class: 'vmp-note' }, zb.filter === 'zbx' ? 'ยังไม่มีเครื่องที่รู้ว่ามี Zabbix — ข้อมูลมาจากการติดตั้งผ่านเว็บนี้และการกดทดสอบการเชื่อมต่อ' : 'ทุกเครื่องมี Zabbix แล้ว');
  else if (!vis.length) note = h('div', { class: 'vmp-note' }, zb.query ? `ไม่พบเครื่องที่ตรงกับ “${zb.query}”` : 'ไม่มีเครื่องที่เปิดอยู่ (ซ่อนเครื่องที่ปิดไว้ในหน้าตั้งค่า)');
  list.replaceChildren(...rows, ...(note ? [note] : []));
  renderMonNote();
  $('#vmpPickAll').textContent = pickAllClears(vis) ? 'ไม่เลือกที่แสดง' : `เลือกทั้งหมดที่แสดง (${Math.min(vis.length, BATCH_MAX)})`;
  $('#vmpPickAll').disabled = !vis.length;
  const total = zb.servers.length;
  $('#vmpSub').textContent = total ? `${total} เครื่องใน project · หรือกรอก IP เอง` : 'เลือกจาก project หรือกรอก IP เอง';
  renderVmIp();
}

const pickedVms = () => zb.servers.filter((v) => zb.picked.has(v.id));
const isBatch = () => zb.picked.size > 1;

// โหมดหลายเครื่อง: ช่อง IP ใช้ไม่ได้ (แต่ละเครื่องใช้ IP ตามที่ตั้งไว้) และทดสอบการเชื่อมต่อทีละเครื่องเท่านั้น
function syncBatchMode() {
  const batch = isBatch();
  const host = form.elements.host;
  host.disabled = batch;
  host.placeholder = batch ? `${zb.picked.size} เครื่อง` : '10.0.0.21';
  if (batch) host.value = '';
  $('#btnTest').disabled = batch;
  $('#btnTest').title = batch ? 'ทดสอบได้ทีละเครื่อง — ระบบจะตรวจ SSH/sudo ของทุกเครื่องก่อนติดตั้งอยู่แล้ว' : '';
  syncWindowsMode();
  renderPreview();
}

function renderVmIp() {
  const box = $('#vmpIp');
  if (isBatch()) {
    const vs = pickedVms();
    const noIp = vs.filter((v) => !preferredIp(v));
    box.hidden = false;
    box.replaceChildren(...[
      h('span', { class: 'vmp-ip-label' }, `เลือก ${vs.length} เครื่อง · SSH ด้วย ${effectiveIpPreference(zb.pid) === 'public' ? 'public IP (ถ้ามี)' : 'private IP'}`),
      h('div', { class: 'vmp-picked' }, vs.map((v) => h('span', { class: `vmp-pchip${preferredIp(v) ? '' : ' bad'}`, title: preferredIp(v) || 'ไม่มี IP' },
        v.name, h('small', {}, preferredIp(v) || 'ไม่มี IP'),
        h('button', { type: 'button', 'aria-label': `เอา ${v.name} ออก`, onclick: () => selectVm(v.id) }, '×')))),
      noIp.length ? h('span', { class: 'hint err-text' }, `${noIp.length} เครื่องไม่มี IP — จะถูกข้าม`) : null,
      h('button', { type: 'button', class: 'text-btn', onclick: () => { zb.picked.clear(); zb.serverId = null; syncBatchMode(); renderVms(); } }, 'ล้างที่เลือก'),
    ].filter(Boolean));
    return;
  }
  const v = selectedVm();
  if (!v) { box.hidden = true; return; }
  const host = form.elements.host.value.trim();
  const ips = vmIps(v);
  box.hidden = false;
  box.replaceChildren(...[
    h('span', { class: 'vmp-ip-label' }, 'SSH ไปที่'),
    ...ips.map((x) => h('button', {
      type: 'button', class: `chip-btn${x.ip === host ? ' on' : ''}`, 'aria-pressed': String(x.ip === host),
      onclick: () => { setHost(x.ip); },
    }, x.ip, h('small', {}, x.kind === 'public' ? 'public' : 'private'))),
    ips.length ? null : h('span', { class: 'hint' }, 'เครื่องนี้ไม่มี IP'),
    h('button', { type: 'button', class: 'text-btn', onclick: () => { zb.serverId = null; zb.picked.clear(); syncBatchMode(); renderVms(); } }, 'ไม่ใช้เครื่องนี้'),
  ].filter(Boolean)); // replaceChildren จะแปลง null เป็นข้อความ
}

function setHost(ip) {
  const el = form.elements.host;
  el.value = ip;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  renderVmIp();
}

// คลิกแถว = เลือก/ไม่เลือก (เลือกได้หลายเครื่อง) — เหลือ 1 เครื่องจะทำงานแบบเดิม (เติม IP ให้ เลือก IP ได้)
function selectVm(id) {
  if (zb.picked.has(id)) zb.picked.delete(id);
  else if (zb.picked.size >= BATCH_MAX) { toast(`เลือกได้ไม่เกิน ${BATCH_MAX} เครื่องต่อครั้ง`); return; }
  else zb.picked.add(id);
  applyPicked();
}

function applyPicked() {
  const was = form.elements.host.disabled;
  if (zb.picked.size === 1) {
    zb.serverId = [...zb.picked][0];
    syncBatchMode();
    setHost(preferredIp(selectedVm()) || '');
  } else {
    zb.serverId = null;
    syncBatchMode();
    if (!zb.picked.size && was) setHost('');
  }
  renderVms();
  if (zb.picked.size) form.elements.password.focus();
}

// ปุ่มทำหน้าที่ "ล้าง" เมื่อเลือกครบทุกเครื่องที่แสดง หรือเลือกครบเพดาน BATCH_MAX แล้ว
function pickAllClears(vis) {
  if (!vis.length) return false;
  return vis.every((v) => zb.picked.has(v.id)) || (zb.picked.size >= BATCH_MAX && vis.some((v) => zb.picked.has(v.id)));
}

$('#vmpPickAll').addEventListener('click', () => {
  const vis = zb.visible || [];
  if (pickAllClears(vis)) vis.forEach((v) => zb.picked.delete(v.id));
  else {
    for (const v of vis) {
      if (zb.picked.size >= BATCH_MAX) { toast(`เลือกได้ไม่เกิน ${BATCH_MAX} เครื่องต่อครั้ง`); break; }
      zb.picked.add(v.id);
    }
  }
  applyPicked();
});

$$('#vmpFilter [data-f]').forEach((b) => b.addEventListener('click', () => { zb.filter = b.dataset.f; renderVms(); }));
$('#vmpSearch').addEventListener('input', (e) => { zb.query = e.target.value.trim(); renderVms(); });
$('#vmpRefresh').addEventListener('click', () => { loadVms().then(() => loadMonitor(true)); });

form.addEventListener('input', (e) => {
  // พิมพ์ IP เองแล้วไม่ตรงกับเครื่องที่เลือก → ไม่ผูกกับเครื่องนั้นแล้ว
  if (e.target.name === 'host' && e.isTrusted) {
    const v = selectedVm();
    if (v && !vmIps(v).some((x) => x.ip === e.target.value.trim())) { zb.serverId = null; zb.picked.clear(); syncBatchMode(); renderVms(); } else renderVmIp();
  }
  if (['username', 'host', 'port'].includes(e.target.name)) {
    const card = $('#probeCard');
    if (view.probe && view.probe.key !== connKey()) card.classList.add('stale');
    else card.classList.remove('stale');
  }
  if (e.target.name === 'ZBX_VERSION') syncVerChips();
  if (winMode()) scheduleWindowsScript();
  renderPreview();
});
form.addEventListener('change', (e) => {
  if (e.target.name === 'service' || e.target.matches('select')) syncForm();
});

$$('.reveal').forEach((b) => b.addEventListener('click', () => {
  const input = form.elements[b.dataset.reveal];
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  b.classList.toggle('on', show);
}));

$('#copyCmd').addEventListener('click', (e) => { e.preventDefault(); copyText($('#cmdPreview').textContent); }); // อยู่ใน summary — ไม่ให้เปิด/ปิด details

// ------------------------------------------------------------ versions
async function loadVersions() {
  let versions = ['6.0', '6.4', '7.0', '7.2', '7.4'];
  try { const d = await api('/api/versions'); if (d.versions && d.versions.length) versions = d.versions; } catch { /* fallback */ }
  // แสดงเฉพาะ release ที่ stable (minor เลขคู่) ล่าสุด 6 ตัว
  zbVersions = versions.filter((v) => Number(v.split('.')[1]) % 2 === 0).sort(cmpVer).reverse().slice(0, 6);
  renderVerChips();
}
let zbVersions = [];
function renderVerChips() {
  const cur = form.elements.ZBX_VERSION.value.trim();
  // ค่าจากหน้าตั้งค่าที่ไม่อยู่ในรายการ (เช่น 6.0) ก็ยังเลือกได้
  const list = zbVersions.includes(cur) || !/^\d+\.\d+$/.test(cur) ? zbVersions : [...zbVersions, cur].sort(cmpVer).reverse();
  $('#verChips').replaceChildren(...list.map((v) => h('button', {
    type: 'button', class: 'chip-btn', 'data-ver': v, 'aria-pressed': 'false',
    onclick: () => {
      const i = form.elements.ZBX_VERSION;
      i.value = v;
      i.dispatchEvent(new Event('input', { bubbles: true }));
    },
  }, v, v.endsWith('.0') ? h('small', {}, 'LTS') : null)));
  syncVerChips(true);
}
function syncVerChips(rendered) {
  const v = form.elements.ZBX_VERSION.value.trim();
  if (!rendered && zbVersions.length && !$(`#verChips [data-ver="${v}"]`)) { renderVerChips(); return; }
  $$('#verChips [data-ver]').forEach((b) => {
    const on = b.dataset.ver === v;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

// ------------------------------------------------------------ test connection
$('#btnTest').addEventListener('click', async () => {
  const c = connValues();
  if (!c) return;
  const btn = $('#btnTest');
  const card = $('#probeCard');
  const key = connKey();
  setBusy(btn, true, 'กำลังทดสอบ...');
  try {
    const vm = selectedVm();
    const meta = zb.pid ? { projectId: zb.pid, serverId: vm && vm.id, serverName: vm && vm.name } : null;
    const r = await api('/api/test', { conn: c, meta });
    loadZbxHosts().then(renderVms);
    view.probe = { key, ok: r.ok, data: r };
    renderProbe(r);
  } catch (e) {
    view.probe = { key, ok: false, data: { ok: false, error: e.message } };
    renderProbe({ ok: false, error: e.message });
  } finally {
    setBusy(btn, false);
    card.classList.remove('stale');
  }
});

function renderProbe(r) {
  const card = $('#probeCard');
  card.hidden = false;
  if (!r.ok) {
    card.className = 'probe-card fail';
    card.replaceChildren(h('div', { class: 'probe-head' }, h('i', { class: 'dot' }), r.error));
    return;
  }
  const i = r.info;
  const osOk = ['ubuntu', 'debian'].includes(i.id);
  const ready = r.sudo.ok && osOk;
  card.className = `probe-card ${ready ? 'ok' : 'warn'}`;
  const pkgs = i.packages.length
    ? i.packages.map((p) => h('span', { class: 'pill neutral' }, p.replace(/=1:/, ' ').replace(/=/, ' ').replace(/-\d+\+.*$/, '')))
    : [h('span', { style: 'color:var(--muted)' }, 'ไม่มี')];
  card.replaceChildren(
    h('div', { class: 'probe-head' }, h('i', { class: 'dot' }),
      ready ? 'เชื่อมต่อได้ — พร้อมติดตั้ง' : r.sudo.ok ? 'เชื่อมต่อได้ แต่ OS ไม่ใช่ Ubuntu/Debian' : 'SSH ได้ แต่ยังไม่มีสิทธิ์ root',
      h('small', {}, fmtTime(Date.now()))),
    h('dl', { class: 'probe-grid' },
      h('dt', {}, 'OS'), h('dd', {}, i.pretty, osOk ? null : h('span', { class: 'pill warn' }, 'ไม่รองรับ')),
      h('dt', {}, 'hostname'), h('dd', { class: 'mono' }, i.hostname),
      h('dt', {}, 'สิทธิ์'), h('dd', {}, r.sudo.ok ? h('span', { class: 'pill ok' }, r.sudo.label) : h('span', { class: 'pill fail' }, r.sudo.msg)),
      h('dt', {}, 'zabbix เดิม'), h('dd', {}, pkgs),
      h('dt', {}, 'host key'), h('dd', { class: 'fp' }, r.fingerprint)),
  );
  const ph = form.elements.proxy_PROXY_HOSTNAME;
  if (i.hostname) ph.placeholder = `เว้นว่าง = ${i.hostname}`;
}

// ------------------------------------------------------------ submit
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = $('#formError');
  errBox.hidden = true;
  if (winMode()) { toast('Windows: กด “คัดลอก” สคริปต์ด้านขวาไปวางในเครื่อง (หรือดาวน์โหลด .ps1)'); return; }
  if (isBatch()) { submitBatch(); return; }
  if (!form.reportValidity()) return;
  const conn = connValues();
  if (!conn) return;
  const service = form.elements.service.value;
  const params = envValues();

  const vm = selectedVm();
  const proj = shell.projects.find((x) => x.id === zb.pid);
  const meta = zb.pid ? { projectId: zb.pid, projectName: proj && proj.name, serverId: vm && vm.id, serverName: vm && vm.name } : null;
  const rows = [['Project', proj ? proj.name : '—'], ['เครื่อง', `${vm ? `${vm.name} · ` : ''}${conn.username}@${conn.host}:${conn.port}`], ['Service', SERVICE[service].label]];
  for (const [k, v] of Object.entries(params)) rows.push([k, SECRET_ENV.has(k) ? '••••••••' : v]);
  const zabbixHost = zabbixHostOptions();
  if (service === 'agent') rows.push(zabbixHostRow(zabbixHost));
  if (zabbixHost && !zabbixHost.groups.length) { errBox.textContent = 'สร้าง host ใน Zabbix: ใส่ host group อย่างน้อย 1 กลุ่ม'; errBox.hidden = false; return; }
  const notes = [];
  const probe = view.probe && view.probe.key === connKey() ? view.probe : null;
  if (!probe) notes.push(callout('warn', 'ยังไม่ได้ทดสอบการเชื่อมต่อกับเครื่องนี้ — ระบบจะตรวจ SSH/sudo ให้ก่อนเริ่มติดตั้งอยู่แล้ว'));
  else if (!probe.ok) notes.push(callout('fail', `ผลทดสอบล่าสุด: ${probe.data.error}`));
  else {
    const existing = probe.data.info.packages.filter((p) => p.startsWith(service === 'agent' ? 'zabbix-agent2=' : 'zabbix-proxy'));
    if (existing.length) notes.push(callout('warn', `เครื่องนี้มี ${existing.join(', ')} อยู่แล้ว — script จะอัปเดต/ตั้งค่าซ้ำ${service === 'proxy' ? ' (proxy ที่ติดตั้งอยู่แล้วจะถูกยกเลิกโดย script เพื่อความปลอดภัย)' : ''}`));
    if (!probe.data.sudo.ok) notes.push(callout('fail', probe.data.sudo.msg));
  }

  const okGo = await ask({
    title: `ติดตั้ง ${SERVICE[service].label}?`,
    body: [h('dl', { class: 'summary' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])), ...notes],
    ok: 'เริ่มติดตั้ง',
  });
  if (!okGo) return;

  const btn = $('#btnInstall');
  setBusy(btn, true, 'กำลังเริ่มงาน...');
  try {
    const r = await api('/api/jobs', { service, conn, params, meta, zabbixHost });
    openJob(r.id);
    loadJobs();
    // console อยู่ใต้ฟอร์ม — เลื่อนลงไปให้เห็นความคืบหน้าทันที
    $('.console').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    errBox.textContent = err.message;
    errBox.hidden = false;
  } finally {
    setBusy(btn, false);
  }
});

// ------------------------------------------------------------ ติดตั้งหลายเครื่อง
async function submitBatch() {
  const errBox = $('#formError');
  const f = form.elements;
  for (const n of ['username', 'port', 'password']) if (!f[n].checkValidity()) { f[n].reportValidity(); return; }
  if (!form.reportValidity()) return;
  const service = f.service.value;
  const params = envValues();
  // ค่าที่ต้องไม่ซ้ำกันต่อเครื่อง — เว้นว่างให้ใช้ hostname ของแต่ละเครื่อง
  if (service === 'proxy' && (params.PROXY_HOSTNAME || params.PSK_IDENTITY)) {
    errBox.textContent = 'ติดตั้ง proxy หลายเครื่อง: เว้นว่าง Proxy hostname และ PSK Identity (ระบบจะใช้ hostname ของแต่ละเครื่อง)';
    errBox.hidden = false;
    return;
  }
  const proj = shell.projects.find((x) => x.id === zb.pid);
  const vs = pickedVms();
  const targets = vs.filter((v) => preferredIp(v)).map((v) => ({ vm: v, host: preferredIp(v) }));
  const noIp = vs.filter((v) => !preferredIp(v));
  const winVms = targets.filter((t) => isWindowsVm(t.vm));
  const linuxTargets = targets.filter((t) => !isWindowsVm(t.vm));
  const withZbx = linuxTargets.filter((t) => hasZbx(t.vm));
  const stopped = linuxTargets.filter((t) => t.vm.status && t.vm.status !== 'ACTIVE');
  if (!linuxTargets.length) {
    errBox.textContent = winVms.length
      ? `เครื่องที่เลือกเป็น Windows ${winVms.length} เครื่อง — เลือกทีละเครื่องเพื่อคัดลอกสคริปต์ไปติดตั้ง (หน้านี้ติดตั้ง Windows ผ่าน SSH ไม่ได้)`
      : 'เครื่องที่เลือกไม่มี IP ที่ใช้ SSH ได้';
    errBox.hidden = false;
    return;
  }

  const conn0 = { port: Number(f.port.value) || 22, username: f.username.value.trim(), password: f.password.value, sudoPassword: f.sudoPassword.value };
  const rows = [['Project', proj ? proj.name : '—'], ['Service', SERVICE[service].label], ['SSH', `${conn0.username} · port ${conn0.port} · password เดียวกันทุกเครื่อง`]];
  for (const [k, v] of Object.entries(params)) rows.push([k, SECRET_ENV.has(k) ? '••••••••' : v]);
  const zabbixHost = zabbixHostOptions();
  if (service === 'agent') rows.push(zabbixHostRow(zabbixHost));
  if (zabbixHost && !zabbixHost.groups.length) { errBox.textContent = 'สร้าง host ใน Zabbix: ใส่ host group อย่างน้อย 1 กลุ่ม'; errBox.hidden = false; return; }
  const okGo = await ask({
    title: `ติดตั้ง ${SERVICE[service].label} บน ${linuxTargets.length} เครื่อง?`,
    body: [
      h('dl', { class: 'summary' }, rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
      h('ul', { class: 'batch-list' }, linuxTargets.map((t) => h('li', {}, h('b', {}, t.vm.name), h('span', { class: 'mono' }, t.host), hasZbx(t.vm) ? h('span', { class: 'pill warn' }, 'มี Zabbix แล้ว') : null))),
      noIp.length ? callout('warn', `ข้าม ${noIp.length} เครื่องที่ไม่มี IP: ${noIp.map((v) => v.name).join(', ')}`) : null,
      winVms.length ? callout('warn', `ข้าม ${winVms.length} เครื่อง Windows (${winVms.map((t) => t.vm.name).join(', ')}) — ต้องติดตั้งผ่าน Console/RDP ทีละเครื่อง`) : null,
      withZbx.length ? callout('warn', `${withZbx.length} เครื่องมี Zabbix อยู่แล้ว — script จะอัปเดต/ตั้งค่าซ้ำ${service === 'proxy' ? ' (เครื่องที่มี proxy อยู่แล้ว script จะหยุดเพื่อความปลอดภัย)' : ''}`) : null,
      stopped.length ? callout('warn', `${stopped.length} เครื่องไม่ได้เปิดอยู่ (${stopped.map((t) => t.vm.name).join(', ')}) — น่าจะเชื่อมต่อไม่ได้`) : null,
      callout('warn', 'ระบบจะตรวจ SSH / sudo ของแต่ละเครื่องก่อนติดตั้ง เครื่องที่ไม่ผ่านจะล้มเหลวเฉพาะเครื่องนั้น · ติดตั้งพร้อมกันได้ครั้งละ 5 เครื่อง ที่เหลือรอคิว'),
    ],
    ok: `เริ่มติดตั้ง ${linuxTargets.length} เครื่อง`,
  });
  if (!okGo) return;

  const batchId = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const btn = $('#btnInstall');
  setBusy(btn, true, 'กำลังสร้างงาน...');
  const failed = [];
  let first = null;
  for (const t of linuxTargets) {
    try {
      const r = await api('/api/jobs', {
        service, params, zabbixHost,
        conn: { ...conn0, host: t.host },
        meta: { projectId: zb.pid, projectName: proj && proj.name, serverId: t.vm.id, serverName: t.vm.name, batchId },
      });
      if (!first) first = r.id;
    } catch (err) {
      failed.push(`${t.vm.name}: ${err.message}`);
    }
  }
  setBusy(btn, false);
  zb.batchId = batchId;
  zb.batchHidden = null;
  if (failed.length) { errBox.textContent = `สร้างงานไม่ได้ ${failed.length} เครื่อง — ${failed.join(' · ')}`; errBox.hidden = false; }
  if (first) {
    toast(`เริ่มติดตั้ง ${linuxTargets.length - failed.length} เครื่องแล้ว`);
    openJob(first);
    await loadJobs();
    $('#batchPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// แผงสถานะของชุดล่าสุดใน project นี้
function renderBatch(mine) {
  const panel = $('#batchPanel');
  const id = zb.batchId || (mine.find((j) => j.meta && j.meta.batchId) || { meta: {} }).meta.batchId;
  const list = id ? mine.filter((j) => j.meta && j.meta.batchId === id).reverse() : [];
  if (!list.length || zb.batchHidden === id) { panel.hidden = true; return; }
  const n = (s) => list.filter((j) => j.status === s).length;
  const live = list.filter((j) => j.status === 'connecting' || j.status === 'running').length;
  const queued = n('queued');
  panel.hidden = false;
  panel.replaceChildren(
    h('header', { class: 'block-head' },
      h('span', { class: 'kicker' }, 'batch'),
      h('h2', {}, `ติดตั้งหลายเครื่อง (${list.length})`),
      h('span', { class: 'block-sub' },
        `สำเร็จ ${n('success')} · ล้มเหลว ${n('failed')}${n('cancelled') ? ` · ยกเลิก ${n('cancelled')}` : ''}${live ? ` · กำลังทำ ${live}` : ''}${queued ? ` · รอคิว ${queued}` : ''}`),
      queued ? h('button', {
        type: 'button', class: 'btn btn-danger btn-sm', onclick: async () => {
          const ok = await ask({ title: `ยกเลิก ${queued} เครื่องที่ยังรอคิว?`, body: [h('p', {}, 'เครื่องที่กำลังติดตั้งอยู่จะทำต่อจนจบ')], ok: 'ยกเลิกที่รอคิว', danger: true });
          if (!ok) return;
          for (const j of list.filter((x) => x.status === 'queued')) { try { await api(`/api/jobs/${encodeURIComponent(j.id)}/cancel`, {}); } catch { /* จบไปแล้ว */ } }
          loadJobs();
        },
      }, 'ยกเลิกที่รอคิว') : null,
      h('button', { type: 'button', class: 'icon-btn sm', title: 'ซ่อน', 'aria-label': 'ซ่อน', onclick: () => { zb.batchHidden = id; panel.hidden = true; } }, icon('x'))),
    h('div', { class: 'batch-bar' }, ['success', 'failed', 'cancelled', 'running', 'queued'].map((s) => {
      const c = s === 'running' ? live : n(s);
      return c ? h('i', { class: `bb-${s}`, style: `flex:${c}`, title: `${s} ${c}` }) : null;
    })),
    h('ul', { class: 'batch-rows' }, list.map((j) => {
      const [label, cls] = STATUS[j.status] || [j.status, 'idle'];
      return h('li', { class: `batch-row${j.id === view.id ? ' active' : ''}`, tabindex: '0', role: 'button', onclick: () => openJob(j.id), onkeydown: (e) => { if (e.key === 'Enter') openJob(j.id); } },
        h('i', { class: `dot ${cls}` }),
        h('b', {}, j.meta.serverName || j.host),
        h('span', { class: 'mono' }, j.host),
        h('span', { class: `run-status ${cls}` }, label),
        h('span', { class: 'batch-err' }, j.status === 'failed' ? (j.error || '') : j.zabbixHost ? zhLabel(j.zabbixHost) : j.result && (j.result.hostName || j.result.proxyName) ? `Host name: ${j.result.hostName || j.result.proxyName}` : ''));
    })));
}

// ------------------------------------------------------------ console
function lineClass(l) {
  if (l.k === 'sys') return /^─+$/.test(l.s) ? 'l-rule' : 'l-sys';
  if (l.k === 'err') return 'l-fail';
  if (l.k === 'warn') return 'l-warn';
  const s = l.s;
  if (s.startsWith('[FAIL]')) return 'l-fail';
  if (s.startsWith('[WARN]')) return 'l-warn';
  if (s.startsWith('[ OK ]')) return 'l-ok';
  if (s.startsWith('[INFO]')) return 'l-info';
  if (/^=+ .+ =+$/.test(s.trim())) return 'l-head';
  return '';
}

function appendLines(lines) {
  if (!lines.length) return;
  const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
  const frag = document.createDocumentFragment();
  let stageChanged = false;
  for (const l of lines) {
    const cls = lineClass(l);
    view.counts.all++;
    if (cls === 'l-warn') view.counts.warn++;
    if (cls === 'l-fail') view.counts.fail++;
    if (view.job && feedStage(l)) stageChanged = true;
    const prefix = l.k === 'sys' && cls !== 'l-rule' ? '▸ ' : l.k === 'warn' ? '⚠ ' : l.k === 'err' ? '✗ ' : '';
    frag.append(h('div', { class: `ln ${cls}` }, h('time', {}, fmtTime(l.t)), h('span', {}, prefix + l.s)));
  }
  logEl.append(frag);
  $('#cntAll').textContent = view.counts.all;
  $('#cntWarn').textContent = view.counts.warn;
  $('#cntFail').textContent = view.counts.fail;
  if (stageChanged) renderStages();
  if ($('#autoscroll').checked || nearBottom) logEl.scrollTop = logEl.scrollHeight;
}

function feedStage(l) {
  const st = STAGES[view.job.service];
  for (let i = st.length - 1; i > view.stageIdx; i--) {
    if (st[i].match(l)) { view.stageIdx = i; return true; }
  }
  return false;
}

function renderStages() {
  const job = view.job;
  const ol = $('#stages');
  if (!job) { ol.hidden = true; return; }
  const all = [...STAGES[job.service], { label: 'เสร็จ' }];
  const cur = job.status === 'success' ? all.length : Math.max(view.stageIdx, 0);
  ol.hidden = false;
  ol.replaceChildren(...all.map((s, i) => {
    let state = 'pending';
    if (i < cur) state = 'done';
    else if (i === cur) state = job.status === 'failed' ? 'failed' : job.status === 'cancelled' ? 'stopped' : 'active';
    const mark = state === 'done' ? '✓' : state === 'failed' ? '✕' : state === 'stopped' ? '–' : String(i + 1);
    return h('li', { class: `stage ${state}`, 'aria-current': state === 'active' ? 'step' : null },
      h('span', { class: 'node' }, mark), h('span', {}, s.label));
  }));
  const active = $('.stage.active, .stage.failed, .stage.stopped', ol);
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'center' });
}

// console แสดงเฉพาะตอนเปิดงาน — ตอนว่างด้านขวาจะเหลือแค่ประวัติ
function showConsole(on) {
  $('.console').hidden = !on;
  logEl.hidden = !on;
  $('#logBar').hidden = !on;
}

function openJob(id) {
  if (view.es) view.es.close();
  Object.assign(view, { id, job: null, stageIdx: -1, counts: { all: 0, warn: 0, fail: 0 } });
  logEl.replaceChildren();
  $('#result').hidden = true;
  $('#stages').hidden = true;
  showConsole(true);
  setFilter('all');
  markActiveRow();
  if (zb.pid) { try { history.replaceState(null, '', `#/p/${encodeURIComponent(zb.pid)}/zabbix/job/${encodeURIComponent(id)}`); } catch { /* ignore */ } }

  const es = new EventSource(`/api/jobs/${encodeURIComponent(id)}/stream`);
  view.es = es;
  es.addEventListener('snapshot', (ev) => {
    const d = JSON.parse(ev.data);
    Object.assign(view, { job: d.job, stageIdx: -1, counts: { all: 0, warn: 0, fail: 0 } });
    logEl.replaceChildren();
    if (d.job.lineCount > d.lines.length) {
      logEl.append(h('div', { class: 'log-note' }, `… ซ่อน ${d.job.lineCount - d.lines.length} บรรทัดแรก (ดาวน์โหลด log เพื่อดูทั้งหมด)`));
    }
    appendLines(d.lines);
    renderJob(d.job);
  });
  es.addEventListener('line', (ev) => appendLines([JSON.parse(ev.data)]));
  es.addEventListener('status', (ev) => {
    const job = JSON.parse(ev.data);
    renderJob(job);
    loadJobs();
    if (job.status === 'success') loadZbxHosts().then(renderVms);
  });
  es.addEventListener('done', () => { es.close(); if (view.es === es) view.es = null; });
  es.onerror = () => {
    if (es.readyState !== EventSource.CLOSED || view.id !== id) return;
    if (!view.job) {
      // ไม่พบงาน (เช่น server ถูก restart) — กลับไปหน้าว่าง
      closeJob();
      toast('ไม่พบงานนี้ — server อาจถูก restart');
    } else {
      toast('การเชื่อมต่อกับ server หลุด — กดงานในประวัติเพื่อโหลดใหม่');
    }
  };
}

// ปิดงานที่เปิดอยู่ใน console (เช่น ตอนเปลี่ยน project)
function closeJob() {
  if (view.es) view.es.close();
  clearInterval(view.timer);
  Object.assign(view, { id: null, es: null, job: null, stageIdx: -1, counts: { all: 0, warn: 0, fail: 0 } });
  logEl.replaceChildren();
  $('#result').hidden = true;
  $('#stages').hidden = true;
  $('#jobBadge').hidden = true;
  $('#btnCancel').hidden = true;
  $('#btnDownload').hidden = true;
  $('#jobKicker').textContent = 'การติดตั้ง';
  $('#jobTitle').textContent = 'ยังไม่มีงาน';
  $('#jobMeta').replaceChildren();
  showConsole(false);
  markActiveRow();
  if (zb.pid && /\/job\//.test(location.hash)) { try { history.replaceState(null, '', `#/p/${encodeURIComponent(zb.pid)}/zabbix`); } catch { /* ignore */ } }
}

function renderJob(job) {
  view.job = job;
  const [label, cls] = STATUS[job.status] || [job.status, 'idle'];
  $('#jobKicker').textContent = `${SERVICE[job.service].short} · job ${job.id}`;
  $('#jobTitle').textContent = job.meta && job.meta.serverName ? `${job.meta.serverName} · ${job.username}@${job.host}` : `${job.username}@${job.host}`;
  const badge = $('#jobBadge');
  badge.hidden = false;
  badge.className = `status ${cls}`;
  badge.textContent = label;
  $('#btnCancel').hidden = FINAL.has(job.status);
  const dl = $('#btnDownload');
  dl.hidden = false;
  dl.href = `/api/jobs/${encodeURIComponent(job.id)}/log`;
  updateMeta();
  clearInterval(view.timer);
  if (!FINAL.has(job.status)) view.timer = setInterval(updateMeta, 1000);
  renderStages();
  renderResult(job);
}

function updateMeta() {
  const job = view.job;
  if (!job) return;
  const start = job.startedAt || job.createdAt;
  const chips = [h('span', { class: 'clock' }, `⏱ ${fmtClock((job.endedAt || Date.now()) - start)}`)];
  if (job.params && job.params.ZBX_VERSION) chips.push(h('span', {}, `zabbix ${job.params.ZBX_VERSION}`));
  if (job.hostInfo) chips.push(h('span', {}, job.hostInfo.hostname), h('span', {}, job.hostInfo.pretty));
  if (job.port !== 22) chips.push(h('span', {}, `port ${job.port}`));
  $('#jobMeta').replaceChildren(...chips);
}

function slipRow(label, value, { emph = false, copy = true } = {}) {
  return h('div', { class: `slip-row${emph ? ' emph' : ''}` },
    h('span', { class: 'slip-k' }, label), h('code', { class: 'slip-v' }, value), copy ? copyBtn(value, label) : h('span'));
}

const ZH_TEXT = {
  created: (z) => `สร้าง host "${z.host}" ใน Zabbix แล้ว`,
  exists: (z) => `มี host "${z.host}" ใน Zabbix อยู่แล้ว — ไม่ได้สร้างซ้ำ`,
  'ip-in-use': (z) => `ไม่ได้สร้าง — IP นี้ถูก host "${z.host}" ใช้อยู่แล้ว`,
  failed: (z) => `สร้าง host ไม่สำเร็จ: ${z.error}`,
};
const zhLabel = (z) => (ZH_TEXT[z.status] || (() => z.status))(z);

// หลังติดตั้ง agent สำเร็จ: ผลการสร้าง host หรือปุ่มให้สร้างทีหลัง
function zabbixHostPanel(job) {
  const z = job.zabbixHost;
  const box = h('div', { class: `zh-result ${z ? (z.status === 'created' || z.status === 'exists' ? 'ok' : 'warn') : ''}` });
  const create = async (btn) => {
    const opts = zabbixHostOptions() || { create: true, groups: [], templates: [], proxy: '' };
    if (!opts.groups.length) {
      const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
      opts.groups = list($('#zhGroups').value || projectGroupName());
      opts.templates = list($('#zhTemplates').value || osTemplate(zhOs));
      opts.proxy = $('#zhProxy').value.trim();
    }
    setBusy(btn, true, 'กำลังสร้าง...');
    try {
      const d = await api(`/api/jobs/${encodeURIComponent(job.id)}/zabbix-host`, opts);
      renderJob(d.job);
      loadMonitor(true);
      loadJobs();
    } catch (e) {
      toast(e.message);
      setBusy(btn, false);
    }
  };
  if (z) {
    box.append(...[h('span', { class: 'zh-icon' }, icon(z.status === 'created' || z.status === 'exists' ? 'check' : 'warn')),
      h('span', { class: 'zh-text' }, zhLabel(z)),
      z.link ? h('a', { class: 'text-btn', href: z.link, target: '_blank', rel: 'noopener' }, 'เปิดใน Zabbix ↗') : null,
      z.status === 'failed' ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: (e) => create(e.currentTarget) }, 'ลองอีกครั้ง') : null,
    ].filter(Boolean)); // append จะแปลง null เป็นข้อความ
  } else if (zbxApiReady() && job.result && job.result.hostName) {
    box.append(h('span', { class: 'zh-text' }, 'ยังไม่ได้สร้าง host ใน Zabbix'),
      h('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: (e) => create(e.currentTarget) }, 'สร้าง host ใน Zabbix'));
  } else {
    return null;
  }
  return box;
}

function renderResult(job) {
  const box = $('#result');
  if (!FINAL.has(job.status)) { box.hidden = true; return; }
  const r = job.result;
  const parts = [];

  if (job.status === 'success') {
    box.className = 'result ok';
    const rows = [];
    let next = '';
    if (job.service === 'proxy' && r) {
      next = 'นำค่าด้านล่างไปสร้าง proxy ที่ Administration → Proxies → Create proxy';
      if (r.proxyName) rows.push(['Proxy name', r.proxyName]);
      if (r.mode) rows.push(['Mode', r.mode, { copy: false }]);
      if (r.pskIdentity) rows.push(['PSK identity', r.pskIdentity]);
      if (r.psk) rows.push(['PSK', r.psk, { emph: true }]);
      if (r.publicIp) rows.push(['Proxy address', r.publicIp]);
    } else if (r) {
      next = 'สร้าง host ที่ Data collection → Hosts → Create host — Host name ต้องตรงทุกตัวอักษร';
      if (r.hostName) rows.push(['Host name', r.hostName, { emph: true }]);
      rows.push(['Interface', `Agent · ${job.host} · 10050`, { copy: false }]);
    }
    if (r && r.version) rows.push(['Version', r.version, { copy: false }]);
    const allText = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    parts.push(h('div', { class: 'result-head' },
      h('span', { class: 'result-icon' }, icon('check')),
      h('div', {}, h('h3', {}, `ติดตั้ง ${SERVICE[job.service].label} สำเร็จ`), next ? h('p', {}, next) : null),
      rows.length ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => copyText(allText) }, icon('copy'), 'คัดลอกทั้งหมด') : null));
    if (rows.length) parts.push(h('div', { class: 'slip' }, rows.map(([k, v, o]) => slipRow(k, v, o))));
    const zp = job.service === 'agent' ? zabbixHostPanel(job) : null;
    if (zp) parts.push(zp); // replaceChildren จะแปลง null เป็นข้อความ
  } else if (job.status === 'cancelled') {
    box.className = 'result warn';
    parts.push(h('div', { class: 'result-head' },
      h('span', { class: 'result-icon' }, icon('pause')),
      h('div', {}, h('h3', {}, 'ยกเลิกแล้ว'),
        h('p', {}, 'ถ้ายกเลิกตอน apt กำลังติดตั้ง ควรตรวจเครื่องปลายทาง (ps / systemctl / dpkg --audit) ก่อนรันใหม่'))));
  } else {
    box.className = 'result fail';
    parts.push(h('div', { class: 'result-head' },
      h('span', { class: 'result-icon' }, icon('x')),
      h('div', {}, h('h3', {}, 'ติดตั้งไม่สำเร็จ'), h('p', {}, job.error || 'ดูรายละเอียดจากบรรทัดสีแดงใน log')),
      view.counts.fail ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => setFilter('fail') }, 'ดูเฉพาะข้อผิดพลาด') : null));
  }

  if (r && r.summary) parts.push(h('details', {}, h('summary', {}, 'สรุปจาก script'), h('pre', {}, r.summary)));
  box.replaceChildren(...parts);
  box.hidden = false;
}

function setFilter(f) {
  logEl.dataset.filter = f;
  $$('.filter').forEach((b) => b.classList.toggle('on', b.dataset.filter === f));
  if (f === 'all' && $('#autoscroll').checked) logEl.scrollTop = logEl.scrollHeight;
}
$$('.filter').forEach((b) => b.addEventListener('click', () => setFilter(b.dataset.filter)));
// จำงานที่ผู้ใช้ปิดเอง จะได้ไม่ถูกเปิดกลับอัตโนมัติตอนดึงประวัติรอบถัดไป
$('#btnCloseJob').addEventListener('click', () => { view.dismissed = view.id; closeJob(); });

$('#btnCancel').addEventListener('click', async () => {
  if (!view.id) return;
  const ok = await ask({
    title: 'ยกเลิกงานนี้?',
    body: [h('p', {}, `หยุดการติดตั้งบน ${view.job ? `${view.job.username}@${view.job.host}` : 'เครื่องนี้'}`),
      callout('warn', 'ถ้ากำลังติดตั้ง package อยู่ เครื่องปลายทางอาจค้างสถานะครึ่ง ๆ กลาง ๆ')],
    ok: 'ยกเลิกงาน',
    danger: true,
  });
  if (!ok) return;
  try { await api(`/api/jobs/${encodeURIComponent(view.id)}/cancel`, {}); } catch (e) { toast(e.message); }
});

// ------------------------------------------------------------ history
function markActiveRow() {
  $$('#jobs .run').forEach((li) => li.classList.toggle('active', li.dataset.id === view.id));
}

async function loadJobs() {
  let data;
  try { data = await api('/api/jobs'); } catch { return; }
  const running = data.jobs.filter((j) => !FINAL.has(j.status));
  const chip = $('#activeChip');
  chip.hidden = !running.length;
  $('#activeText').textContent = `กำลังติดตั้ง ${running.length} งาน`;

  const ul = $('#jobs');
  const mine = data.jobs.filter((j) => j.meta && j.meta.projectId === zb.pid);
  renderBatch(mine);
  const newOk = mine.filter((j) => j.status === 'success' && !zb.seenSuccess.has(j.id));
  newOk.forEach((j) => zb.seenSuccess.add(j.id));
  if (newOk.length && zb.seenSuccess.size > newOk.length) loadZbxHosts().then(renderVms);
  if (!mine.length) {
    ul.replaceChildren(h('li', { class: 'runs-empty' }, 'ยังไม่มีประวัติใน project นี้ — เลือกเครื่อง กรอก password แล้วกด ติดตั้ง ความคืบหน้าและ log สดจะแสดงด้านบนนี้'));
    return;
  }
  ul.replaceChildren(...mine.map((j) => {
    const [label, cls] = STATUS[j.status] || [j.status, 'idle'];
    const start = j.startedAt || j.createdAt;
    return h('li', {
      class: 'run', 'data-id': j.id, tabindex: '0', role: 'button',
      onclick: () => openJob(j.id),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openJob(j.id); } },
    },
    h('i', { class: `dot ${cls}` }),
    h('span', { class: 'run-svc' }, SERVICE[j.service].short),
    h('span', { class: 'run-target' }, j.meta && j.meta.serverName ? j.meta.serverName : `${j.username}@${j.host}`, h('small', {}, j.meta && j.meta.serverName ? j.host : j.hostInfo ? j.hostInfo.hostname : '')),
    h('span', { class: 'run-ver' }, (j.params && j.params.ZBX_VERSION) || ''),
    h('span', { class: `run-status ${cls}` }, label),
    h('span', { class: 'run-dur' }, fmtClock((j.endedAt || Date.now()) - start)),
    h('span', { class: 'run-time' }, relTime(j.createdAt)),
    h('a', { class: 'run-log', href: `/api/jobs/${encodeURIComponent(j.id)}/log`, title: 'ดาวน์โหลด log', 'aria-label': 'ดาวน์โหลด log', onclick: (e) => e.stopPropagation() }, icon('file')));
  }));
  markActiveRow();

  // refresh หน้าแล้วยังมีงานรันอยู่ → เปิดงานนั้นให้อัตโนมัติ
  const myRunning = running.filter((j) => j.meta && j.meta.projectId === zb.pid);
  if (!view.id && myRunning.length && myRunning[0].id !== view.dismissed && currentPage() === 'zabbix') openJob(myRunning[0].id);
}

// ------------------------------------------------------------ init
syncForm();
syncVerChips();
showConsole(false);
loadVersions();
setInterval(() => { if (!document.hidden) loadJobs(); }, 5000);
