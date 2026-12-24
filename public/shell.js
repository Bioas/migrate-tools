/* โครงหน้าเว็บ: Projects -> (VM | Zabbix | Security Groups | User) + ตั้งค่า
 * จุดเริ่มของหน้าเว็บ (<script type="module" src="shell.js">) — import core.js และทุกหน้า
 * แต่ละไฟล์เป็น ES module แยก scope กัน: ใช้ของไฟล์อื่นได้เฉพาะที่ export / import ไว้ (ตรวจด้วย npm run check)
 *
 * route (hash)
 *   #/                              รายการ project + เชื่อมต่อ
 *   #/settings[/<หมวด>]             ตั้งค่า (เช่น #/settings/admin = เปิดหมวดเครื่อง admin)
 *   #/p/<pid>/zabbix[/job/<jobId>]  ติดตั้ง Zabbix บนเครื่องใน project
 *   #/p/<pid>/sg                    Security Groups ของ project
 *   #/p/<pid>/vms[/<serverId>]      รายชื่อเครื่อง / รายละเอียดเครื่อง (vms.js)
 */
import { $, $$, FALLBACK_SETTINGS, api, ask, callout, h, icon, nipa, projectById, projectHref, setBusy, shell, toast } from './core.js';
import { zb, zbOpen } from './app.js';
import { openPresetEditor, renderPresetSettings, sg, sgOpen } from './sg.js';
import { membersOpen } from './members.js';
import { vmsOpen } from './vms.js';
import { vpnPageChanged, vpnRefresh, vpnStart } from './vpn.js';

const LAST_KEY = 'ops-console:last';
const PAGE_TITLE = { home: 'Projects', settings: 'ตั้งค่า', zabbix: 'Zabbix', sg: 'Security Groups', members: 'User', vms: 'VM' };



async function loadShellSettings() {
  try {
    const d = await api('/api/settings');
    shell.settings = d.settings;
    shell.system = d.system;
  } catch (e) {
    shell.settings = shell.settings || FALLBACK_SETTINGS;
    toast(`โหลดการตั้งค่าไม่ได้: ${e.message}`);
  }
}

async function loadProjectList() {
  try {
    if (shell.canRemember === undefined) {
      try { shell.canRemember = Boolean((await nipa('GET', '/config')).canRemember); } catch { shell.canRemember = false; }
    }
    const d = await nipa('GET', '/projects');
    shell.projects = d.projects;
    shell.envErrors = d.envErrors || [];
  } catch (e) {
    shell.projects = [];
    toast(e.message);
  }
  sg.projects = shell.projects;
}


// ------------------------------------------------------------ router
function parseRoute() {
  const hsh = location.hash.replace(/^#/, '');
  let m;
  if ((m = hsh.match(/^\/settings(?:\/([a-z]+))?$/))) return { page: 'settings', sec: m[1] || null };
  if ((m = hsh.match(/^\/p\/([A-Za-z0-9_-]+)\/vms(?:\/([A-Za-z0-9-]+))?$/))) return { page: 'vms', pid: m[1], vmId: m[2] || null };
  if ((m = hsh.match(/^\/p\/([A-Za-z0-9_-]+)\/(zabbix|sg|members)(?:\/job\/([a-f0-9]+))?$/))) return { page: m[2], pid: m[1], jobId: m[3] || null };
  if ((m = hsh.match(/^job=([a-f0-9]+)$/))) return { page: 'legacy-job', jobId: m[1] }; // ลิงก์รูปแบบเก่า
  return { page: 'home' };
}

async function route() {
  const r = parseRoute();
  if (r.page === 'legacy-job') {
    try {
      const d = await api(`/api/jobs/${encodeURIComponent(r.jobId)}`);
      const pid = d.job.meta && d.job.meta.projectId;
      if (pid) { location.replace(`${projectHref(pid)}/job/${r.jobId}`); return; }
    } catch { /* ignore */ }
    location.replace('#/');
    return;
  }
  if (r.pid && !projectById(r.pid)) {
    await loadProjectList(); // อาจเพิ่งเชื่อมต่อจากแท็บอื่น
    if (!projectById(r.pid)) {
      toast('ยังไม่ได้เชื่อมต่อ project นี้ (หรือ server ถูก restart) — เชื่อมต่อใหม่');
      location.replace('#/');
      return;
    }
  }
  const changed = shell.page !== r.page || shell.pid !== (r.pid || null);
  shell.page = r.page;
  shell.pid = r.pid || null;
  $$('main[data-page]').forEach((m) => { m.hidden = m.dataset.page !== r.page; });
  renderTopbar();
  vpnPageChanged();
  const p = projectById(shell.pid);
  document.title = `${PAGE_TITLE[r.page]}${p ? ` · ${p.name}` : ''} · Migration tools`;
  if (r.pid) { try { localStorage.setItem(LAST_KEY, JSON.stringify({ pid: r.pid, tab: r.page })); } catch { /* ignore */ } }
  if (changed) window.scrollTo(0, 0);

  if (r.page === 'home') renderHome();
  else if (r.page === 'settings') {
    renderSettings();
    if (r.sec && $$('.set-card', sf).some((c) => c.dataset.sec === r.sec)) showSettingsTab(r.sec);
  }
  else if (r.page === 'zabbix') zbOpen(r.pid, r.jobId);
  else if (r.page === 'sg') sgOpen(r.pid);
  else if (r.page === 'members') membersOpen(r.pid);
  else if (r.page === 'vms') vmsOpen(r.pid, r.vmId);
}
window.addEventListener('hashchange', route);

function renderTopbar() {
  const inProj = Boolean(shell.pid);
  $('#crumbHome').classList.toggle('on', shell.page === 'home');
  $('#crumbSep').hidden = shell.page === 'home';
  $('#crumbHere').hidden = shell.page !== 'settings';
  $('#crumbHere').textContent = 'ตั้งค่า';
  $('#projSwitchWrap').hidden = !inProj;
  $('#projTabs').hidden = !inProj;
  $('#adminNav').hidden = shell.page !== 'home';
  $('#settingsLink').classList.toggle('on', shell.page === 'settings');
  if (inProj) {
    const sel = $('#projSwitch');
    sel.replaceChildren(...shell.projects.map((p) => h('option', { value: p.id }, `${p.name} · ${p.region}`)));
    sel.value = shell.pid;
    $$('#projTabs [data-tab]').forEach((a) => {
      a.href = projectHref(shell.pid, a.dataset.tab);
      a.classList.toggle('on', a.dataset.tab === shell.page);
    });
  }
}
$('#projSwitch').addEventListener('change', (e) => { location.hash = projectHref(e.target.value, shell.page); });

// ------------------------------------------------------------ projects (หน้าแรก)
function renderHome() {
  if (shell.system) $('#sgAuthUrl').textContent = shell.system.nipaAuthUrl.replace(/^https?:\/\//, '');
  $('#credFormTitle').textContent = shell.projects.length ? 'เพิ่ม project' : 'เชื่อมต่อ project';
  const grid = $('#projGrid');
  // credential ใน .env ที่เชื่อมต่อไม่ได้ — แจ้งไว้เหนือรายการ
  const envErr = (shell.envErrors || []).map((e) => {
    if (!e.saved) return callout('warn', `เชื่อมต่อ ${e.name} จาก .env ไม่ได้: ${e.error}`);
    const box = callout('warn', `เชื่อมต่อ project ที่บันทึกไว้ไม่ได้ (${e.name.replace(/^บันทึกไว้: /, '')}): ${e.error}`);
    box.append(' ', h('button', {
      type: 'button', class: 'text-btn', onclick: async () => {
        try { await nipa('DELETE', `/saved/${encodeURIComponent(e.credId)}`); toast('ลืมรายการที่บันทึกไว้แล้ว — เชื่อมต่อใหม่ได้ด้วย credential ใหม่'); } catch (ex) { toast(ex.message); }
        await loadProjectList();
        renderHome();
      },
    }, 'ลืมรายการนี้'));
    return box;
  });
  $('#projEnvErrors').replaceChildren(...envErr);
  $('#credRememberRow').hidden = !shell.canRemember;
  $('#credNote').textContent = shell.canRemember
    ? `1 Application Credential = 1 project · secret ไม่ถูกส่งกลับมาที่เบราว์เซอร์ · ถ้าติ๊ก “จำไว้” จะเก็บในเครื่องนี้แบบเข้ารหัส${window.appShell && window.appShell.platform === 'darwin' ? 'ด้วยกุญแจที่เก็บในบัญชีผู้ใช้นี้' : 'ด้วย Windows (ถอดรหัสได้เฉพาะบัญชีผู้ใช้นี้)'} ลบได้ด้วยปุ่มตัดการเชื่อมต่อ`
    : '1 Application Credential = 1 project · secret ไม่ถูกส่งกลับมาที่เบราว์เซอร์ · เครื่อง/โหมดนี้เข้ารหัสเก็บไม่ได้ จึงอยู่ใน memory ของโปรแกรมและหายเมื่อปิดโปรแกรม';
  if (!shell.projects.length) {
    grid.replaceChildren(h('li', { class: 'proj-empty' },
      h('div', { class: 'sg-empty-icon', html: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01"/></svg>' }),
      h('h3', {}, 'ยังไม่มี project ที่เชื่อมต่อ'),
      h('p', {}, 'กรอก Application Credential ของ project ที่ต้องการ แล้วกดเชื่อมต่อ — ต่อได้หลาย project และสลับไปมาได้จากแถบด้านบน')));
    return;
  }
  const overrides = (shell.settings && shell.settings.projects) || {};
  grid.replaceChildren(...shell.projects.map((p) => h('li', { class: 'pcard' },
    h('div', { class: 'pcard-head' },
      h('span', { class: 'proj-dot' }),
      h('a', { class: 'pcard-name', href: projectHref(p.id) }, p.name),
      p.fromEnv ? null : h('button', {
        type: 'button', class: 'proj-x', title: 'ตัดการเชื่อมต่อ', 'aria-label': `ตัดการเชื่อมต่อ ${p.name}`,
        onclick: () => disconnectProject(p),
      }, icon('x'))),
    h('div', { class: 'pcard-meta' }, `${p.domain || '—'} · ${p.region} · ${p.user}`),
    h('div', { class: 'proj-tags' },
      p.canWrite ? h('span', { class: 'pill ok' }, 'แก้ไขได้') : h('span', { class: 'pill warn' }, 'อ่านอย่างเดียว'),
      p.appCred ? h('span', { class: 'pill neutral' }, p.appCred.name) : null,
      p.fromEnv ? h('span', { class: 'pill neutral', title: `เชื่อมต่ออัตโนมัติจาก ${p.fromEnv} ใน .env — ไม่ต้องกรอก secret ใหม่หลัง restart` }, '.env') : null,
      overrides[p.id] ? h('span', { class: 'pill neutral', title: 'มีค่าตั้งค่าเฉพาะ project นี้' }, 'ตั้งค่าเฉพาะ') : null),
    h('div', { class: 'pcard-actions' },
      h('a', { class: 'btn btn-ghost btn-sm', href: projectHref(p.id, 'vms') },
        h('span', { html: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/></svg>', style: 'display:contents' }), 'VM'),
      h('a', { class: 'btn btn-primary btn-sm', href: projectHref(p.id, 'zabbix') },
        h('span', { html: '<svg viewBox="0 0 24 24"><path d="M4 17l6-6-6-6M12 19h8"/></svg>', style: 'display:contents' }), 'Zabbix'),
      h('a', { class: 'btn btn-ghost btn-sm', href: projectHref(p.id, 'sg') },
        h('span', { html: '<svg viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3z"/></svg>', style: 'display:contents' }), 'Security Groups')))));
}

$('#credForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const err = $('#credError');
  err.hidden = true;
  const btn = $('#btnConnect');
  setBusy(btn, true, 'กำลังเชื่อมต่อ...');
  try {
    const d = await nipa('POST', '/projects', { credId: f.elements.credId.value.trim(), credSecret: f.elements.credSecret.value, remember: f.elements.remember.checked });
    f.reset();
    toast(`${d.replaced ? `อัปเดต credential ของ ${d.project.name} แล้ว` : `เชื่อมต่อ ${d.project.name} แล้ว`}${d.remembered ? ' · จำไว้ในเครื่องแล้ว' : ''}`);
    await loadProjectList();
    location.hash = projectHref(d.project.id);
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    setBusy(btn, false);
  }
});

$('[data-reveal-cred]').addEventListener('click', (e) => {
  const input = $('#credForm').elements.credSecret;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  e.currentTarget.classList.toggle('on', show);
});

// ------------------------------------------------------------ config ไฟล์ (ส่งออก / นำเข้า)
$('#cfgExport').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  setBusy(btn, true, 'กำลังสร้างไฟล์...');
  try {
    const d = await nipa('POST', '/config/export', {});
    const url = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2) + '\n'], { type: 'application/json' }));
    const a = h('a', { href: url, download: `migration-tools-config-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`ดาวน์โหลด config แล้ว (${d.projects.length} project) — ไฟล์มี secret เก็บให้ดี`);
  } catch (ex) {
    toast(ex.message);
  } finally {
    setBusy(btn, false);
  }
});

$('#cfgImport').addEventListener('click', () => $('#cfgFile').click());
$('#cfgFile').addEventListener('change', async (e) => {
  const input = e.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const err = $('#credError');
  err.hidden = true;
  const btn = $('#cfgImport');
  setBusy(btn, true, 'กำลังนำเข้า...');
  try {
    if (file.size > 60 * 1024) throw new Error('ไฟล์ใหญ่เกินไป — ไม่ใช่ config ของระบบนี้');
    let cfg;
    try { cfg = JSON.parse(await file.text()); } catch { throw new Error('อ่านไฟล์ไม่ได้ — ต้องเป็นไฟล์ .json'); }
    const d = await nipa('POST', '/config/import', cfg);
    shell.settings = d.settings;
    await Promise.all([loadShellSettings(), loadProjectList()]);
    renderHome();
    vpnRefresh(true);
    const bad = d.results.filter((r) => !r.ok);
    const ok = d.results.length - bad.length;
    if (bad.length) {
      err.replaceChildren(`นำเข้าค่าตั้งค่าแล้ว · เชื่อมต่อได้ ${ok}/${d.results.length} project`, ...bad.map((r) => h('div', {}, `${r.name || '(ไม่มีชื่อ)'}: ${r.error}`)));
      err.hidden = false;
    } else {
      toast(`นำเข้า config แล้ว — เชื่อมต่อ ${ok} project`);
    }
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    setBusy(btn, false);
  }
});

function forgetProjectState(pid) {
  if (sg.active === pid) { sg.active = null; sg.groups = []; sg.servers = []; }
  if (zb.pid === pid) { zb.pid = null; zb.servers = []; }
}

export async function disconnectProject(p) {
  const ok = await ask({
    title: `ตัดการเชื่อมต่อ ${p.name}?`,
    body: [h('p', {}, 'ลบ credential ออกจากโปรแกรมนี้ (รวมที่จำไว้ในเครื่อง) และยกเลิก token ที่ใช้อยู่ — ต้องกรอก secret ใหม่ถ้าจะใช้อีก')],
    ok: 'ตัดการเชื่อมต่อ',
  });
  if (!ok) return;
  try { await nipa('DELETE', `/projects/${encodeURIComponent(p.id)}`); } catch (e) { toast(e.message); }
  forgetProjectState(p.id);
  await loadProjectList();
  if (shell.pid === p.id) location.hash = '#/';
  else route();
}

// credential ใช้ไม่ได้แล้ว (หมดอายุ / server restart) — กลับไปหน้า Projects
export async function projectLost(pid, msg) {
  toast(msg || 'credential ของ project นี้ใช้ไม่ได้แล้ว — เชื่อมต่อใหม่');
  forgetProjectState(pid);
  await loadProjectList();
  if (shell.pid === pid) location.hash = '#/';
}

// ------------------------------------------------------------ ตั้งค่า
const sf = $('#settingsForm');

function fillFields(prefix, obj) {
  for (const [k, v] of Object.entries(obj)) {
    const el = sf.elements[`${prefix}.${k}`];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else el.value = v == null ? '' : String(v);
  }
}

// เมนูหมวดด้านซ้าย: แสดงทีละหมวด จำหมวดล่าสุดไว้ · ตัวบอกว่ามีการแก้ที่ยังไม่บันทึก
const SET_TAB_KEY = 'ops-console:settings-tab';
function showSettingsTab(sec) {
  $$('.set-card', sf).forEach((c) => { c.hidden = c.dataset.sec !== sec; });
  $$('#setNav button').forEach((b) => b.classList.toggle('on', b.dataset.sec === sec));
  try { localStorage.setItem(SET_TAB_KEY, sec); } catch { /* ignore */ }
}
function setupSettingsUi() {
  $('#setNav').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sec]');
    if (b) showSettingsTab(b.dataset.sec);
  });
  let last = null;
  try { last = localStorage.getItem(SET_TAB_KEY); } catch { /* ignore */ }
  showSettingsTab($$('.set-card', sf).some((c) => c.dataset.sec === last) ? last : 'zabbix');
  const dirty = () => { $('#setDirty').hidden = false; };
  sf.addEventListener('input', dirty);
  sf.addEventListener('change', dirty);
}
function navDot(sec, on, tip) {
  const d = $(`#navDot-${sec}`);
  d.classList.toggle('on', on);
  d.title = tip;
}

function renderSettings() {
  const s = shell.settings || FALLBACK_SETTINGS;
  renderPresetSettings();
  $('#settingsError').hidden = true;
  $('#setDirty').hidden = true;
  fillFields('zabbix', s.zabbix);
  fillFields('vm', s.vm);
  fillFields('zabbixApi', s.zabbixApi || { url: '' });
  // เครื่อง admin — password ไม่เคยได้ค่ากลับมา รู้แค่ว่าตั้งไว้แล้วหรือยัง
  fillFields('adminHost', s.adminHost || {});
  const adm = (shell.system && shell.system.adminHost) || {};
  $('#admPw').value = '';
  $('#admPw').placeholder = adm.passwordSet ? '•••••••• (ตั้งไว้แล้ว — เว้นว่างเพื่อใช้ค่าเดิม)' : 'SSH password';
  $('#admPwState').textContent = adm.passwordSet ? 'ตั้งไว้แล้ว' : 'ยังไม่ได้ตั้ง';
  $('#admClearWrap').hidden = !adm.passwordSet;
  navDot('admin', Boolean(adm.passwordSet), adm.passwordSet ? 'ตั้ง password ไว้แล้ว' : 'ยังไม่ได้ตั้ง password');
  $('#admClear').checked = false;
  $('#admResult').replaceChildren();
  const fp = s.adminHost && s.adminHost.fingerprint;
  $('#admKey').replaceChildren(fp
    ? h('span', {}, `host key ที่จำไว้: ${fp} `, h('label', { class: 'check-inline' }, h('input', { type: 'checkbox', id: 'admResetKey' }), ' ล้าง (ใช้เมื่อเปลี่ยนเครื่องจริง)'))
    : 'ยังไม่ได้จำ host key — จะจำอัตโนมัติตอนเชื่อมต่อครั้งแรก');
  // token: ไม่เคยได้ค่าจริงกลับมา — รู้แค่ว่าตั้งไว้แล้วหรือยัง
  const tokenSet = Boolean(shell.system && shell.system.zabbixApi && shell.system.zabbixApi.tokenSet);
  $('#zapiToken').value = '';
  $('#zapiToken').placeholder = tokenSet ? '•••••••• (ตั้งไว้แล้ว — เว้นว่างเพื่อใช้ค่าเดิม)' : 'วาง API token';
  $('#zapiTokenState').textContent = tokenSet ? 'ตั้งไว้แล้ว' : 'ยังไม่ได้ตั้ง';
  $('#zapiClearWrap').hidden = !tokenSet;
  navDot('zapi', tokenSet, tokenSet ? 'ตั้ง token ไว้แล้ว' : 'ยังไม่ได้ตั้ง token');
  $('#zapiClear').checked = false;
  $('#zapiResult').replaceChildren();

  // project ที่เชื่อมต่ออยู่ + project ที่เคยตั้งค่าไว้ (แม้ตอนนี้ไม่ได้เชื่อมต่อ)
  const ids = [...new Set([...shell.projects.map((p) => p.id), ...Object.keys(s.projects)])];
  const box = $('#projSettings');
  if (!ids.length) {
    box.replaceChildren(h('p', { class: 'dim' }, 'ยังไม่มี project — เชื่อมต่อ project ก่อนจึงตั้งค่าเฉพาะได้'));
  } else {
    box.replaceChildren(...ids.map((pid) => {
      const p = projectById(pid);
      const o = s.projects[pid] || {};
      const name = p ? p.name : (o.name || pid);
      const fld = (key, label, placeholder) => h('label', { class: 'field' }, h('span', { class: 'label' }, label),
        h('input', { 'data-proj': pid, 'data-key': key, class: 'mono-input', spellcheck: 'false', placeholder, value: o[key] || '' }));
      const ipSel = h('select', { 'data-proj': pid, 'data-key': 'ipPreference' },
        h('option', { value: '' }, `ใช้ค่ากลาง (${s.vm.ipPreference === 'public' ? 'Public' : 'Private'})`),
        h('option', { value: 'private' }, 'Private IP'),
        h('option', { value: 'public' }, 'Public / Floating IP ก่อน'));
      ipSel.value = o.ipPreference || '';
      return h('details', { class: 'pset', 'data-name': name, open: Object.keys(o).some((k) => k !== 'name' && o[k]) || ids.length === 1 ? true : null },
        h('summary', {},
          h('b', {}, name),
          p ? null : h('span', { class: 'pill neutral' }, 'ไม่ได้เชื่อมต่อ'),
          s.projects[pid] ? h('span', { class: 'pill ok' }, 'มีค่าเฉพาะ') : h('span', { class: 'dim' }, 'ใช้ค่ากลาง')),
        h('div', { class: 'set-grid' },
          fld('agentServer', 'Agent: Server', s.zabbix.agentServer || 'ใช้ค่ากลาง'),
          fld('agentServerActive', 'Agent: ServerActive', s.zabbix.agentServerActive || 'ใช้ค่ากลาง'),
          fld('proxyServer', 'Proxy: Zabbix Server', s.zabbix.proxyServer || 'ใช้ค่ากลาง'),
          fld('sshUser', 'SSH user', s.zabbix.sshUser),
          h('label', { class: 'field' }, h('span', { class: 'label' }, 'IP ที่ใช้ SSH'), ipSel)),
        p ? null : h('button', {
          type: 'button', class: 'text-btn', onclick: (e) => {
            e.currentTarget.closest('.pset').querySelectorAll('[data-proj]').forEach((i) => { i.value = ''; });
            toast('ล้างค่าแล้ว — กดบันทึกเพื่อยืนยัน');
          },
        }, 'ล้างค่าของ project นี้'));
    }));
  }

  const sys = shell.system;
  const rows = sys ? [
    ['Nipa API', sys.nipaAuthUrl],
    ['Region', sys.nipaRegion || 'ตาม catalog (ตัวแรก)'],
    ['Zabbix repo', sys.zbxRepo],
    ['Listen', sys.listen],
    ['Login หน้าเว็บ', sys.webAuth ? 'เปิด (WEB_USER / WEB_PASS)' : 'ปิด'],
  ] : [['สถานะ', 'โหลดข้อมูลระบบไม่ได้']];
  $('#sysInfo').replaceChildren(...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
}

function collectSettings() {
  const read = (prefix) => {
    const out = {};
    for (const el of sf.elements) {
      if (!el.name || !el.name.startsWith(`${prefix}.`)) continue;
      const key = el.name.slice(prefix.length + 1);
      out[key] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value.trim();
    }
    return out;
  };
  const projects = {};
  $$('[data-proj]', sf).forEach((el) => {
    const pid = el.dataset.proj;
    if (!projects[pid]) projects[pid] = { name: el.closest('.pset').dataset.name };
    projects[pid][el.dataset.key] = el.value.trim();
  });
  return { zabbix: read('zabbix'), vm: read('vm'), zabbixApi: read('zabbixApi'), adminHost: read('adminHost'), projects };
}

sf.addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#settingsError');
  err.hidden = true;
  const btn = $('#settingsSave');
  setBusy(btn, true, 'กำลังบันทึก...');
  try {
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: collectSettings(),
        secrets: {
          zabbixApiToken: $('#zapiToken').value.trim(),
          clearZabbixApiToken: $('#zapiClear').checked,
          adminSshPassword: $('#admPw').value,
          clearAdminSshPassword: $('#admClear').checked,
          resetAdminHostKey: Boolean($('#admResetKey') && $('#admResetKey').checked),
        },
      }),
    });
    const d = await res.json().catch(() => null);
    if (!res.ok) throw new Error((d && d.error) || `HTTP ${res.status}`);
    shell.settings = d.settings;
    shell.system = d.system;
    zb.pid = null; // ให้หน้า Zabbix เติมฟอร์มด้วยค่าใหม่เมื่อเปิดครั้งถัดไป
    renderSettings();
    vpnRefresh(true); // ปลายทาง (เครื่อง admin / Zabbix API) อาจเปลี่ยน
    toast('บันทึกการตั้งค่าแล้ว');
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    setBusy(btn, false);
  }
});
$('#admReveal').addEventListener('click', (e) => {
  const i = $('#admPw');
  i.type = i.type === 'password' ? 'text' : 'password';
  e.currentTarget.classList.toggle('on', i.type === 'text');
});

// ทดสอบเครื่อง admin ด้วยค่าที่กรอก (ยังไม่บันทึก) — password ว่าง = ใช้ค่าที่บันทึกไว้
$('#admTest').addEventListener('click', async () => {
  const btn = $('#admTest');
  const out = $('#admResult');
  const v = (n) => sf.elements[`adminHost.${n}`].value.trim();
  setBusy(btn, true, 'กำลังทดสอบ...');
  out.replaceChildren();
  try {
    const d = await api('/api/admin-cli/test', { host: v('host'), port: v('port'), user: v('user'), openrc: v('openrc'), password: $('#admPw').value });
    out.className = `zapi-result ${d.ok ? 'ok' : 'fail'}`;
    out.textContent = d.ok ? `เชื่อมต่อได้ · source openrc แล้วใช้ openstack ได้ · host key ${d.fingerprint}` : d.error;
    if (d.ok && d.settings) { shell.settings.adminHost.fingerprint = d.settings.adminHost.fingerprint; }
  } catch (e) {
    out.className = 'zapi-result fail';
    out.textContent = e.message;
  } finally {
    setBusy(btn, false);
  }
});

$('#zapiReveal').addEventListener('click', (e) => {
  const i = $('#zapiToken');
  i.type = i.type === 'password' ? 'text' : 'password';
  e.currentTarget.classList.toggle('on', i.type === 'text');
});

// ทดสอบ Zabbix API ด้วยค่าที่กรอก (ยังไม่บันทึก) — token ว่าง = ใช้ค่าที่บันทึกไว้
$('#zapiTest').addEventListener('click', async () => {
  const btn = $('#zapiTest');
  const out = $('#zapiResult');
  setBusy(btn, true, 'กำลังทดสอบ...');
  out.replaceChildren();
  try {
    const d = await api('/api/zabbix-api/test', { url: sf.elements['zabbixApi.url'].value.trim(), token: $('#zapiToken').value.trim() });
    out.className = `zapi-result ${d.ok ? 'ok' : 'fail'}`;
    out.textContent = d.ok ? `เชื่อมต่อได้ · Zabbix ${d.version} · เห็น ${d.hosts} host` : d.error;
  } catch (e) {
    out.className = 'zapi-result fail';
    out.textContent = e.message;
  } finally {
    setBusy(btn, false);
  }
});

$('#settingsReset').addEventListener('click', () => { renderSettings(); toast('คืนค่าที่บันทึกไว้แล้ว'); });
$('#presetCreate').addEventListener('click', () => openPresetEditor());

// ------------------------------------------------------------ presence
// ต่อค้างไว้ตลอดเพื่อบอก server ว่าหน้าต่างนี้ยังเปิดอยู่ — เปิดผ่าน launcher แล้วปิดครบทุกหน้าต่าง server จะปิดตาม
// EventSource ต่อใหม่เองถ้าหลุด
function keepPresence() {
  const es = new EventSource('/api/presence');
  let lost = false;
  es.onopen = () => {
    if (lost) toast('เชื่อมต่อกับโปรแกรมได้อีกครั้ง');
    lost = false;
  };
  es.onerror = () => {
    if (!lost) toast('การเชื่อมต่อกับโปรแกรมหลุด — ถ้าปิดโปรแกรมไปแล้วให้เปิดใหม่อีกครั้ง');
    lost = true;
  };
}

// ------------------------------------------------------------ หน้าต่างโปรแกรม (Electron — electron/preload.js)
// แถบบนใช้ลากหน้าต่าง (CSS .in-app) · ปุ่มย่อ/ขยาย/ปิดเป็นของหน้าเว็บเอง (#winCtl) · ปุ่มรีเฟรช
function setupAppWindow() {
  if (!window.appShell) return;
  document.documentElement.classList.add('in-app');
  const btn = $('#reloadBtn');
  btn.hidden = false;
  btn.addEventListener('click', () => window.appShell.reload());
  const os = window.appShell.platform || 'win32';
  document.documentElement.classList.add(`os-${os}`);
  if (os === 'darwin') return; // macOS: ปุ่มจราจรของระบบ (ไม่ต้องวาด #winCtl)
  const win = window.appShell.win;
  if (!win) return;
  $('#winMin').addEventListener('click', () => win.minimize());
  $('#winMax').addEventListener('click', () => win.toggleMaximize());
  $('#winClose').addEventListener('click', () => win.close());
  const paint = (max) => {
    document.documentElement.classList.toggle('maximized', max);
    const label = max ? 'คืนขนาดหน้าต่าง' : 'ขยายหน้าต่าง';
    $('#winMax').title = label;
    $('#winMax').setAttribute('aria-label', label);
  };
  win.onMaximized(paint);
  // แสดงปุ่มก็ต่อเมื่อตัวโปรแกรมรองรับ (main.js รุ่นใหม่) — ถ้าตัวโปรแกรมยังเป็นรุ่นเก่าที่มีปุ่มของ Windows อยู่ จะไม่ซ้อนกัน
  win.isMaximized().then((max) => { paint(max); $('#winCtl').hidden = false; }).catch(() => { /* รุ่นเก่า — ใช้ปุ่มของ Windows ต่อไป */ });
}

// ------------------------------------------------------------ แถบบนตรึงตลอด
// ความสูงเปลี่ยนตามความกว้างจอ (จอแคบตัดเป็นหลายแถว) — วัดแล้วใส่ --topbar-h ให้ของที่ sticky อื่น (เมนูตั้งค่า ฯลฯ) เริ่มใต้แถบ
function trackTopbarHeight() {
  const bar = $('.topbar');
  const set = () => document.documentElement.style.setProperty('--topbar-h', `${bar.offsetHeight}px`);
  new ResizeObserver(set).observe(bar);
  set();
}

// ------------------------------------------------------------ อัปเดตโปรแกรม
// ------------------------------------------------------------ ความคืบหน้าการอัปเดต
// ขั้นตอนจริง: ดาวน์โหลด → ตรวจไฟล์ → Setup แตกไฟล์ (~30 วินาที) → ตัวติดตั้งปิดแอปนี้เอง ติดตั้งทับ แล้วเปิดแอปใหม่
// แอปนี้เปิดค้างไว้จนตัวติดตั้งปิดให้ — เห็นความคืบหน้าตลอด (หน้าต่างตัวติดตั้งจะขึ้นมาเองตอนเริ่มติดตั้ง)
const UPD_STEPS = ['ดาวน์โหลดตัวติดตั้ง', 'ตรวจความถูกต้องของไฟล์', 'เตรียมตัวติดตั้ง (แตกไฟล์)', 'ติดตั้ง แล้วเปิดโปรแกรมใหม่'];
const mbText = (n) => `${(n / 1048576).toFixed(1)} MB`;
let updTimer = null;
let updSeen = null; // ขั้นล่าสุดที่เคยเห็น — ใช้ตอน server หายไป (= ตัวติดตั้งปิดแอปแล้ว)

function renderUpdateProgress(p, lost, failed = false) {
  const stageIdx = { downloading: 0, verifying: 1, extracting: 2, installing: 3 };
  const mac = p.platform === 'darwin';
  const idx = lost ? 3 : (stageIdx[p.stage] ?? 0);
  const pct = p.total ? Math.min(100, Math.round((p.received / p.total) * 100)) : 0;
  const secs = p.extractingAt ? Math.max(0, Math.round((p.now - p.extractingAt) / 1000)) : 0;
  const note = [
    p.total ? `${mbText(p.received)} / ${mbText(p.total)} · ${pct}%` : mbText(p.received || 0),
    'ตรวจ sha256 เทียบกับ release',
    mac ? `แตกไฟล์อัปเดต (ผ่านไป ${secs} วินาที)` : `ผ่านไป ${secs} วินาที (ปกติราว 30 วินาที) — หน้าต่างติดตั้งจะขึ้นมาเอง`,
    'โปรแกรมนี้จะปิดตัวเองและเปิดใหม่อัตโนมัติ · ข้อมูลและ project ที่จำไว้ยังอยู่ครบ',
  ];
  $('#updSteps').replaceChildren(...UPD_STEPS.map((label, i) => h('li', { class: `upd-step${i < idx ? ' done' : i === idx ? (failed ? ' fail' : ' active') : ''}` },
    h('i', { class: 'upd-dot' }, i < idx ? icon('check') : i === idx ? (failed ? icon('x') : h('span', { class: 'spin' })) : null),
    h('span', {}, h('b', {}, label), i === idx ? h('small', {}, note[i]) : null))));
  const bar = $('#updBar');
  bar.classList.toggle('indeterminate', idx >= 2);
  $('#updFill').style.width = idx === 0 ? `${pct}%` : idx === 1 ? '100%' : '';
}

function stopUpdatePolling() { clearInterval(updTimer); updTimer = null; }

async function pollUpdateProgress() {
  let p = null;
  try {
    const res = await fetch('/api/update/progress', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    p = await res.json();
  } catch {
    // ตอบไม่ได้ = โปรแกรมกำลังถูกตัวติดตั้งปิด (ถ้าเคยเห็นว่ากำลังแตกไฟล์แล้ว) — บอกผู้ใช้ว่าอยู่ขั้นติดตั้ง
    if (updSeen === 'extracting' || updSeen === 'installing') { renderUpdateProgress({ now: Date.now() }, true); $('#updHint').textContent = 'กำลังติดตั้ง — โปรแกรมกำลังปิดและจะเปิดใหม่เอง ดูความคืบหน้าที่หน้าต่างติดตั้ง'; }
    return;
  }
  const prevStage = updSeen;
  updSeen = p.stage;
  if (p.stage === 'failed') {
    updSeen = prevStage;
    stopUpdatePolling();
    renderUpdateProgress({ ...p, stage: updSeen && updSeen !== 'failed' ? updSeen : 'downloading' }, false, true); // ทำเครื่องหมาย ✕ ที่ขั้นที่ล้ม
    $('#updTitle').textContent = 'อัปเดตไม่สำเร็จ';
    $('#updError').textContent = p.error || 'ไม่ทราบสาเหตุ';
    $('#updError').hidden = false;
    $('#updActions').hidden = false;
    $('#updBar').hidden = true;
    $('#updHint').textContent = 'โปรแกรมเดิมยังใช้งานได้ตามปกติ — ลองอีกครั้ง หรือดาวน์โหลดตัวติดตั้งจากหน้า release ด้วยตัวเอง';
    return;
  }
  renderUpdateProgress(p, false);
  $('#updHint').textContent = p.stage === 'extracting' ? (p.platform === 'darwin' ? 'อย่าปิดโปรแกรมนี้ — กำลังเตรียมไฟล์ใหม่' : 'อย่าปิดโปรแกรมนี้ — ตัวติดตั้งจะปิดให้เองเมื่อพร้อม')
    : p.stage === 'installing' ? 'กำลังสลับเป็นเวอร์ชันใหม่ — โปรแกรมจะปิดและเปิดใหม่เองในไม่กี่วินาที' : '';
}

async function openUpdateProgress(u) {
  const ov = $('#updOverlay');
  $('#updTitle').textContent = 'กำลังอัปเดตโปรแกรม';
  $('#updVer').textContent = `${u.current}  →  ${u.latest}`;
  $('#updError').hidden = true;
  $('#updActions').hidden = true;
  $('#updBar').hidden = false;
  $('#updHint').textContent = '';
  updSeen = null;
  ov.hidden = false;
  renderUpdateProgress({ stage: 'downloading', received: 0, total: 0, now: Date.now() }, false);
  try {
    await api('/api/update/install', {});
  } catch (e) {
    $('#updTitle').textContent = 'อัปเดตไม่สำเร็จ';
    $('#updError').textContent = e.message;
    $('#updError').hidden = false;
    $('#updActions').hidden = false;
    $('#updBar').hidden = true;
    $('#updRetry').onclick = () => openUpdateProgress(u);
    $('#updClose').onclick = () => { ov.hidden = true; };
    return;
  }
  $('#updRetry').onclick = () => { stopUpdatePolling(); openUpdateProgress(u); };
  $('#updClose').onclick = () => { stopUpdatePolling(); ov.hidden = true; };
  stopUpdatePolling();
  updTimer = setInterval(pollUpdateProgress, 500);
  pollUpdateProgress();
}

async function checkUpdate() {
  const chip = $('#updateChip');
  let u;
  try { u = await api('/api/update'); } catch { return; }
  if (!u.available) return;
  chip.textContent = `มีเวอร์ชันใหม่ ${u.latest}`;
  chip.title = `ตอนนี้ใช้ ${u.current}${u.notes ? `\n\n${u.notes}` : ''}`;
  chip.hidden = false;
  chip.onclick = async () => {
    if (!u.canInstall) { window.open(u.page, '_blank', 'noopener'); return; }
    if (!(await ask({ title: `อัปเดตเป็น ${u.latest}?`, body: 'โปรแกรมจะปิดแล้วเปิดใหม่เองหลังติดตั้งเสร็จ — งานติดตั้งที่ค้างอยู่จะถูกยกเลิก', ok: 'อัปเดต' }))) return;
    openUpdateProgress(u);
  };
}

// ------------------------------------------------------------ init
keepPresence();
trackTopbarHeight();
vpnStart();
setupSettingsUi();
setupAppWindow();
checkUpdate();
(async () => {
  await Promise.all([loadShellSettings(), loadProjectList()]);
  // เปิดเว็บใหม่ (ไม่มี hash) → กลับไป project/แท็บล่าสุด ถ้ายังเชื่อมต่ออยู่
  if (!location.hash || location.hash === '#' || location.hash === '#/') {
    let last = null;
    try { last = JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); } catch { /* ignore */ }
    if (!location.hash && last && projectById(last.pid)) { location.replace(projectHref(last.pid, last.tab)); return; }
  }
  route();
})();
