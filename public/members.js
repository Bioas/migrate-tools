/* user ของ project — ดูรายชื่อ + role (Nipa API) และเพิ่ม / แก้ / ถอน role ผ่านเครื่อง admin (openstack CLI)
 * ES module — helper มาจาก core.js (ดู import ด้านล่าง), shell.js เรียก membersOpen(pid)
 */
import { $, $$, MENU_ICON, ask, callout, choose, closeRowMenu, copyBtn, copyText, h, nipa, renderAudit, setBusy, shell, toast, toggleRowMenu } from './core.js';
import { projectLost } from './shell.js';

const mem = { pid: null, data: null, loading: false, error: null, query: '', role: '' };

export function membersOpen(pid) {
  if (mem.pid !== pid) {
    Object.assign(mem, { pid, data: null, error: null, query: '', role: '' });
    $('#memSearch').value = '';
  }
  loadMembers();
}

async function loadMembers() {
  const pid = mem.pid;
  if (!pid) return;
  mem.loading = true;
  $('#memRefresh').classList.add('spinning');
  renderMembers();
  loadMemberAudit();
  try {
    const d = await nipa('GET', `/${encodeURIComponent(pid)}/members`);
    if (pid === mem.pid) { mem.data = d; mem.error = null; }
  } catch (e) {
    if (pid !== mem.pid) return;
    if (e.status === 401) { projectLost(pid, e.message); return; }
    mem.error = e.message;
  } finally {
    if (pid === mem.pid) {
      mem.loading = false;
      $('#memRefresh').classList.remove('spinning');
      renderMembers();
    }
  }
}

async function loadMemberAudit() {
  const pid = mem.pid;
  let d;
  try { d = await nipa('GET', '/audit?limit=200'); } catch { return; }
  if (pid !== mem.pid) return;
  renderAudit($('#memAudit'), d.entries.filter((e) => e.action.startsWith('member.') && e.projectId === pid).slice(0, 20));
}

const roleClass = (r) => (r === 'project_owner' ? 'owner' : /admin/.test(r) ? 'admin' : '');
const rolePill = (r, extra = '') => h('span', { class: `role-pill ${roleClass(r)} ${extra}`.trim() }, r);
const canAdmin = () => Boolean(mem.data && mem.data.adminConfigured);

// เพิ่ม / แก้ / ถอน user = รันคำสั่ง openstack บนเครื่อง admin ผ่าน SSH → ต้องมี host, SSH user, SSH password
function adminMissing() {
  const a = (shell.settings && shell.settings.adminHost) || {};
  const sys = (shell.system && shell.system.adminHost) || {};
  return [!a.host && 'host', !a.user && 'SSH user', !sys.passwordSet && 'SSH password'].filter(Boolean);
}

async function adminNeeded() {
  const missing = adminMissing();
  const go = await ask({
    title: 'ต้องตั้งค่าเครื่อง admin ก่อน',
    body: [
      h('p', {}, 'การเพิ่ม / แก้ / ถอน user ทำผ่านคำสั่ง openstack บนเครื่อง admin (SSH + openrc) — ต่อ VPN อย่างเดียวยังไม่พอ'),
      callout('warn', missing.length ? `ยังขาด: ${missing.join(', ')}` : 'ตั้งค่าครบแล้วแต่ข้อมูลในหน้านี้ยังเก่า — กดโหลดใหม่'),
      h('p', { class: 'hint' }, 'กรอกในหน้าตั้งค่า → "เครื่อง admin" แล้วกด "ทดสอบการเชื่อมต่อ" ก่อนบันทึก'),
    ],
    ok: missing.length ? 'ไปตั้งค่าเครื่อง admin' : 'โหลดใหม่',
  });
  if (!go) return;
  if (missing.length) location.hash = '#/settings/admin';
  else loadMembers();
}

function renderRoleFilter(d) {
  const sel = $('#memRole');
  const all = d ? [...d.users, ...d.groups] : [];
  const count = (r) => all.filter((x) => x.roles.includes(r)).length;
  const roles = d ? [...new Set(all.flatMap((x) => x.roles))].sort() : [];
  if (mem.role && !roles.includes(mem.role)) mem.role = '';
  sel.replaceChildren(h('option', { value: '' }, `ทุก role${d ? ` (${all.length})` : ''}`), ...roles.map((r) => h('option', { value: r }, `${r} (${count(r)})`)));
  sel.value = mem.role;
  sel.disabled = !d;
}

function renderMembers() {
  const d = mem.data;
  const body = $('#memBody');
  const note = $('#memNote');
  const p = shell.projects.find((x) => x.id === mem.pid);

  closeRowMenu(); // ปุ่มเดิมจะถูกสร้างใหม่
  note.hidden = true;
  if (mem.error) { note.hidden = false; note.className = 'mem-note fail'; note.textContent = `โหลดรายชื่อ user ไม่ได้: ${mem.error}`; }
  else if (d && !d.adminConfigured) {
    note.hidden = false;
    note.className = 'mem-note warn';
    note.replaceChildren(
      h('span', {}, h('b', {}, 'ยังเพิ่ม / แก้ / ถอน user ไม่ได้'), ` — ต้องตั้งค่าเครื่อง admin ก่อน (ยังขาด: ${adminMissing().join(', ')}) · ดูรายชื่อได้ตามปกติ`),
      h('a', { class: 'btn btn-ghost btn-sm', href: '#/settings/admin' }, 'ไปตั้งค่าเครื่อง admin'));
  }
  // ไม่ปิดปุ่ม — กดแล้วบอกว่าขาดอะไรและพาไปตั้งค่า (ปุ่มที่กดไม่ได้เฉย ๆ ไม่บอกเหตุผล)
  $('#memAdd').disabled = !d;
  $('#memAddOther').disabled = false;
  $('#memExport').disabled = !d;
  renderRoleFilter(d);

  if (!d) {
    body.replaceChildren(h('tr', {}, h('td', { colspan: 5, class: 'no-match' }, mem.loading ? 'กำลังโหลด...' : '—')));
    $('#memMeta').textContent = p ? p.name : '';
    return;
  }
  const q = mem.query.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (x) => (!mem.role || x.roles.includes(mem.role)) && (!q.length || q.every((t) => [x.name, x.id, x.domain, ...x.roles].join(' ').toLowerCase().includes(t)));
  const owners = d.users.filter((u) => u.roles.includes('project_owner'));
  const rows = [
    ...d.users.filter(match).map((u) => ({ ...u, group: false })),
    ...d.groups.filter(match).map((g) => ({ ...g, group: true })),
  ].map((x) => memberRow(x, d, owners));
  const filtered = q.length || mem.role;
  body.replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 5, class: 'no-match' }, filtered ? 'ไม่พบ user ที่ตรงกับตัวกรอง' : 'ยังไม่มี user'))]));
  const shown = filtered ? ` · แสดง ${rows.length}` : '';
  $('#memMeta').textContent = `${p ? `${p.name} · ` : ''}${d.users.length} user${d.groups.length ? ` · ${d.groups.length} กลุ่ม` : ''} · project_owner ${owners.length} คน${shown}`;
}





function memberRow(x, d, owners) {
  const me = !x.group && x.id === d.me;
  const lastOwner = !x.group && x.roles.includes('project_owner') && owners.length === 1;
  const noAdmin = !canAdmin() ? 'ต้องตั้งค่าเครื่อง admin ก่อน' : null;
  const why = noAdmin || (me ? 'เว็บใช้ user นี้เชื่อมต่อ project' : lastOwner ? 'project_owner คนสุดท้าย' : null);
  const entries = x.group
    ? [{ icon: MENU_ICON.copy, label: 'คัดลอก group ID', run: () => copyText(x.id) }]
    : [
      { icon: MENU_ICON.edit, label: 'แก้ role', disabled: noAdmin, run: () => editMemberRoles(x) },
      { icon: MENU_ICON.copy, label: 'คัดลอก email', run: () => copyText(x.name) },
      { icon: MENU_ICON.copy, label: 'คัดลอก user ID', run: () => copyText(x.id) },
      '-',
      { icon: MENU_ICON.remove, label: 'เอาออกจาก project', danger: true, disabled: why, run: () => removeMember(x) },
    ];
  const actions = h('button', {
    type: 'button', class: 'mem-more', title: 'เพิ่มเติม', 'aria-label': `เมนูของ ${x.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    html: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
    onclick: (e) => toggleRowMenu(e.currentTarget, entries),
  });
  return h('tr', { class: x.group ? 'mem-group' : '' },
    h('td', { class: 'mem-user' },
      h('span', { class: 'mem-name' }, x.name, me ? h('span', { class: 'mem-tag' }, 'เว็บใช้ user นี้') : null),
      x.group ? null : copyBtn(x.name, x.name)),
    h('td', { class: 'mem-id' }, h('code', {}, x.id), copyBtn(x.id, 'user id')),
    h('td', { class: 'mem-dom' }, x.domain || '—'),
    h('td', {}, h('span', { class: 'mem-roles' }, x.roles.map((r) => h('button', {
      type: 'button', class: `role-pill ${roleClass(r)} ${mem.role === r ? 'on' : ''}`.trim(), title: mem.role === r ? 'ยกเลิกกรอง' : `กรองเฉพาะ ${r}`,
      onclick: () => { mem.role = mem.role === r ? '' : r; renderMembers(); },
    }, r)))),
    h('td', { class: 'mem-act' }, actions));
}

// ------------------------------------------------------------ ตัวช่วยฟอร์ม
const EMAIL_OK = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$|^[A-Za-z0-9._-]{1,64}$/;

// รับได้ทั้ง 1 คนต่อบรรทัด, คั่นด้วย , ; และรูปแบบ "ชื่อ <email>" ที่ copy มาจาก Outlook / Teams
function parseEmailText(text) {
  const seen = new Set();
  return String(text).split(/[\n,;]+/).flatMap((part) => {
    const p = part.replace(/[​-‏⁠﻿]/g, '').trim();
    if (!p) return [];
    const m = p.match(/<([^<>]+)>/) || p.match(/[^\s<>"']+@[^\s<>"']+/);
    return m ? [(m[1] || m[0]).trim()] : p.split(/\s+/);
  }).filter((e) => e && !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
}

function roleChecks(roles, checked, { locked = [] } = {}) {
  const box = h('div', { class: 'role-checks' }, roles.map((r) => h('label', { class: `role-check ${roleClass(r)}`, title: locked.includes(r) ? 'ถอน role นี้ไม่ได้' : null },
    h('input', { type: 'checkbox', value: r, checked: checked.includes(r), disabled: locked.includes(r) }),
    h('span', {}, r))));
  box.values = () => $$('input:checked', box).map((i) => i.value);
  return box;
}

const MEM_STATUS = {
  ready: ['จะเพิ่ม', 'info'], already: ['มี role ครบแล้ว', 'muted'], notfound: ['ไม่พบบัญชี', 'warn'], duplicate: ['ซ้ำ (user เดียวกัน)', 'muted'],
  error: ['ตรวจไม่ได้', 'fail'], added: ['เพิ่มแล้ว', 'ok'], partial: ['สำเร็จบางส่วน', 'warn'], failed: ['ล้มเหลว', 'fail'],
};
const statusPill = (s) => h('span', { class: `st-pill ${(MEM_STATUS[s] || [])[1] || ''}` }, (MEM_STATUS[s] || [s])[0]);

function planTable(rows, { result = false } = {}) {
  return h('div', { class: 'mem-plan-wrap' }, h('table', { class: 'mem-plan' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Email / username'), h('th', {}, 'สถานะ'), h('th', {}, result ? 'role หลังรัน' : 'role ปัจจุบัน'), h('th', {}, result ? 'ผล' : 'จะเพิ่ม'))),
    h('tbody', {}, rows.map((r) => {
      const after = result && r.roles ? r.roles : r.currentRoles;
      const detail = result && r.results
        ? r.results.map((x) => h('div', { class: x.ok ? 'ok-line' : 'fail-line' }, `${x.ok ? '✓' : '✗'} ${x.role}`, x.error ? h('em', {}, ` — ${x.error}`) : null))
        : r.status === 'error' || r.verifyError ? h('em', { class: 'fail-line' }, r.error || r.verifyError)
        : r.add.length ? h('span', { class: 'mem-roles' }, r.add.map((x) => rolePill(x, 'new'))) : '—';
      return h('tr', { class: `st-${r.status}` },
        h('td', { class: 'mono' }, r.user && r.user.name.toLowerCase() !== r.email.toLowerCase() ? [r.email, h('small', {}, ` → ${r.user.name}`)] : r.email,
          r.user && !r.user.enabled ? h('small', { class: 'warn-text' }, ' (บัญชีถูกปิด)') : null,
          r.user ? h('small', { class: 'plan-id' }, r.user.id) : null),
        h('td', {}, statusPill(r.status)),
        h('td', {}, after && after.length ? h('span', { class: 'mem-roles' }, after.map((x) => rolePill(x))) : h('span', { class: 'muted' }, r.user ? 'ยังไม่อยู่ใน project' : '—')),
        h('td', {}, detail));
    }))));
}

const cmdBlock = (cmds) => (cmds.length
  ? h('details', { class: 'mem-cmds' }, h('summary', {}, `คำสั่งที่จะรันบนเครื่อง admin (${cmds.length})`), h('pre', { class: 'mem-cmd' }, cmds.join('\n')))
  : null);

// ------------------------------------------------------------ ช่วยพิมพ์ email: แนะนำ user ที่มีในระบบ
// รายชื่อทั้ง domain ดึงจากเครื่อง admin (server cache 10 นาที) — ถ้าดึงไม่ได้ใช้ user ของ project นี้แทน
const USER_DIR_TTL_MS = 10 * 60 * 1000;
const userDir = {}; // domain -> { users, at, error, promise }
function loadUserDir(domain, refresh = false) {
  const e = userDir[domain];
  if (e && !refresh && (e.promise || Date.now() - e.at < (e.error ? 60 * 1000 : USER_DIR_TTL_MS))) return e.promise || Promise.resolve(e);
  const n = { promise: null };
  userDir[domain] = n;
  n.promise = nipa('GET', `/admin/users?domain=${encodeURIComponent(domain)}${refresh ? '&refresh=1' : ''}`)
    .then((r) => Object.assign(n, { users: r.users, at: Date.now(), promise: null }))
    .catch((err) => Object.assign(n, { error: err.message, at: Date.now(), promise: null }));
  return n.promise;
}

let swallowDlgCancel = false; // Esc ปิดรายการแนะนำ — ไม่ต้องปิด dialog ไปด้วย
$('#dlg').addEventListener('cancel', (e) => { if (swallowDlgCancel) { e.preventDefault(); swallowDlgCancel = false; } });

// ช่องเลือก user แบบ chip — 1 คน = 1 chip, พิมพ์บางส่วนของชื่อแล้วเลือกจากรายการแนะนำ
// members = user ของ project ปลายทาง (ติดป้าย "อยู่แล้ว")
// fallback(domain) = { users, label } รายชื่อสำรองเมื่อดึงรายชื่อทั้ง domain จากเครื่อง admin ไม่ได้
//   (Nipa API ด้วย credential ของ project ไม่มีสิทธิ์ list user — มีแต่เครื่อง admin)
function userPicker({ initial = '', domain, members = [], fallback = () => null, max = 30 }) {
  const memberIds = new Set(members.map((u) => u.id));
  const memberNames = new Set(members.map((u) => u.name.toLowerCase()));
  const values = [];              // ที่เพิ่มแล้ว (ตามลำดับ)
  let dir = null;                 // รายชื่อที่ใช้แนะนำ
  let dirFull = false;            // true = รายชื่อทั้ง domain (บอกได้ว่าใคร "ไม่พบ")
  let byName = new Map();         // ชื่อ/email (ตัวเล็ก) -> user
  let loadedFor = null;
  let items = [];
  let idx = 0;
  let lastQ = '';

  const input = h('input', { type: 'text', class: 'upick-input', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'พิมพ์ชื่อหรือ email' });
  const chips = h('span', { class: 'upick-chips' });
  const box = h('div', { class: 'upick', onmousedown: (e) => { if (e.target === box || e.target === chips) { e.preventDefault(); input.focus(); } } }, chips, input);
  const list = h('ul', { class: 'sugg-list', role: 'listbox' });
  const sfoot = h('div', { class: 'sugg-foot' }, h('span', {}, h('kbd', {}, '↑'), h('kbd', {}, '↓'), ' เลือก'), h('span', {}, h('kbd', {}, 'Enter'), ' เพิ่ม'), h('span', {}, h('kbd', {}, 'Esc'), ' ปิด'));
  const pop = h('div', { class: 'sugg', hidden: true }, list, sfoot);
  const count = h('div', { class: 'upick-count' });
  const status = h('div', { class: 'sugg-status' });

  const initials = (name) => name.replace(/@.*/, '').split(/[._-]+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
  const lookup = (v) => byName.get(v.toLowerCase()) || null;
  const kindOf = (v) => {
    if (!EMAIL_OK.test(v)) return 'bad';
    const u = lookup(v);
    if ((u && memberIds.has(u.id)) || memberNames.has(v.toLowerCase())) return 'member';
    if (u && u.enabled === false) return 'off';
    if (!u && dirFull) return 'unknown';
    return u ? 'known' : 'plain';
  };
  const KIND = {
    bad: ['รูปแบบไม่ถูกต้อง', 'รูปแบบ email / username ไม่ถูกต้อง — คลิกเพื่อแก้ไข'],
    member: ['อยู่แล้ว', 'อยู่ใน project แล้ว — จะเพิ่มเฉพาะ role ที่ยังไม่มี'],
    off: ['ถูกปิด', 'บัญชีถูกปิด — เพิ่ม role ได้แต่ยังเข้าใช้ไม่ได้'],
    unknown: ['ไม่พบ', 'ไม่พบในรายชื่อ user ของ domain — คลิกเพื่อแก้ไข'],
  };

  function render() {
    chips.replaceChildren(...values.map((v, i) => {
      const k = kindOf(v);
      const u = lookup(v);
      return h('span', { class: `chip chip-${k}`, title: [u ? `${u.name}\n${u.id}` : v, KIND[k] ? KIND[k][1] : 'คลิกเพื่อแก้ไข'].join('\n'), 'data-v': v.toLowerCase() },
        h('span', { class: 'chip-av', 'aria-hidden': 'true' }, k === 'bad' || k === 'unknown' ? '!' : initials(v)),
        h('span', { class: 'chip-text', onmousedown: (e) => { e.preventDefault(); edit(i); } }, v),
        KIND[k] ? h('span', { class: 'chip-tag' }, KIND[k][0]) : null,
        h('button', { type: 'button', class: 'chip-x', title: 'เอาออก', 'aria-label': `เอา ${v} ออก`, onmousedown: (e) => { e.preventDefault(); values.splice(i, 1); render(); input.focus(); } }, '×'));
    }));
    input.placeholder = values.length ? 'เพิ่มอีก…' : 'พิมพ์ชื่อหรือ email เช่น nan… · วางหลายคนพร้อมกันได้';
    const n = values.length;
    const by = (k) => values.filter((v) => kindOf(v) === k).length;
    count.replaceChildren(h('span', {},
      h('b', { class: n > max ? 'fail-text' : '' }, n ? `${n} คน` : 'ยังไม่ได้เลือก'),
      n > max ? h('span', { class: 'fail-text' }, ` (เกินครั้งละ ${max})`) : null,
      by('member') ? h('span', { class: 'muted' }, ` · อยู่แล้ว ${by('member')}`) : null,
      by('unknown') ? h('span', { class: 'warn-text' }, ` · ไม่พบ ${by('unknown')}`) : null,
      by('bad') ? h('span', { class: 'fail-text' }, ` · ไม่ถูกต้อง ${by('bad')}`) : null),
      // replaceChildren แปลง null เป็นข้อความ "null" — ใส่ปุ่มเฉพาะเมื่อมีคน
      ...(n ? [h('button', { type: 'button', class: 'text-btn upick-clear', onclick: () => { values.length = 0; render(); input.focus(); } }, 'ล้าง')] : []));
  }

  // เพิ่มจากข้อความ (พิมพ์ / วาง) — ตัดตัวซ้ำ, ตัวที่มีอยู่แล้วกระพริบให้เห็น
  function add(text) {
    for (const v of parseEmailText(text)) {
      const i = values.findIndex((x) => x.toLowerCase() === v.toLowerCase());
      if (i < 0) { values.push(v); continue; }
      requestAnimationFrame(() => {
        const el = chips.querySelector(`[data-v="${CSS.escape(v.toLowerCase())}"]`);
        if (!el) return;
        el.classList.remove('flash');
        void el.offsetWidth; // เริ่ม animation ใหม่
        el.classList.add('flash');
        el.addEventListener('animationend', () => el.classList.remove('flash'), { once: true });
      });
    }
    render();
    chips.lastElementChild && box.scrollTo({ top: box.scrollHeight });
  }
  function commitTyped() {
    const t = input.value.trim();
    input.value = '';
    if (t) add(t);
    hide();
  }
  function edit(i) {
    const [v] = values.splice(i, 1);
    commitTyped();
    input.value = v;
    render();
    input.focus();
    update();
  }
  function pick(u) {
    input.value = '';
    add(u.name);
    hide();
    input.focus();
  }

  const refreshBtn = () => h('button', { type: 'button', class: 'sugg-reload', title: 'โหลดรายชื่อใหม่', 'aria-label': 'โหลดรายชื่อใหม่', onclick: () => load(true), html: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg>' });
  const setStatus = (kind, text, title) => {
    status.className = `sugg-status ${kind}`;
    status.title = title || text;
    status.replaceChildren(...[kind === 'loading' ? h('span', { class: 'spin' }) : h('span', { class: 'sugg-dot' }), h('span', { class: 'sugg-status-text' }, text), kind === 'loading' ? null : refreshBtn()].filter(Boolean));
  };
  const setDir = (users, full) => {
    dir = users;
    dirFull = full;
    byName = new Map();
    for (const u of users || []) {
      byName.set(u.name.toLowerCase(), u);
      if (u.email) byName.set(u.email.toLowerCase(), u);
    }
    render();
  };

  function load(refresh = false) {
    const dom = domain();
    if (!dom || (loadedFor === dom && !refresh)) return;
    loadedFor = dom;
    const fb = fallback(dom);
    setDir(fb && fb.users.length ? fb.users : null, false); // ระหว่างรอรายชื่อทั้ง domain ใช้รายชื่อสำรองไปก่อน
    setStatus('loading', `กำลังโหลดรายชื่อ user ใน ${dom}…`);
    loadUserDir(dom, refresh).then((e) => {
      if (loadedFor !== dom) return;
      if (e.error) {
        const net = /เชื่อมต่อเครื่อง admin|ตอบช้าเกินไป|handshake/i.test(e.error);
        setDir(fb ? fb.users : [], false);
        const why = net ? 'ต่อเครื่อง admin ไม่ได้' : 'ดึงรายชื่อทั้ง domain ไม่ได้';
        setStatus('warn', fb ? `${why} — แนะนำจาก${fb.label} (${fb.users.length} คน)` : `${why} — พิมพ์ email เต็มเอง`,
          `ดึงรายชื่อ user ทั้ง domain ${dom} ไม่ได้: ${e.error}${net ? '\nเครื่องที่รันเว็บนี้ต้องเข้าถึงเครื่อง admin ได้ (ต่อ VPN หรือยัง?)' : ''}`);
      } else {
        setDir(e.users, true);
        setStatus('ok', `แนะนำจาก user ${e.users.length.toLocaleString()} คนใน ${dom}`);
      }
      update();
    });
  }

  const mark = (s, q) => {
    const i = s.toLowerCase().indexOf(q);
    return i < 0 ? s : [s.slice(0, i), h('mark', {}, s.slice(i, i + q.length)), s.slice(i + q.length)];
  };

  function update() {
    const raw = input.value.trim();
    const q = raw.toLowerCase();
    if (!dir || !q || document.activeElement !== input) { hide(); return; }
    if (q !== lastQ) { idx = 0; lastQ = q; } // คำค้นใหม่ เริ่มที่แถวแรกเสมอ
    const taken = new Set(values.map((v) => v.toLowerCase()));
    const rank = (u) => {
      const n = u.name.toLowerCase();
      const m = (u.email || '').toLowerCase();
      if (n.startsWith(q) || m.startsWith(q)) return 0;
      if (n.split(/[@._-]/).some((p) => p.startsWith(q))) return 1;
      if (n.includes(q) || m.includes(q)) return 2;
      if (u.id.toLowerCase().startsWith(q)) return 3;
      return -1;
    };
    items = dir.map((u) => ({ u, r: rank(u) }))
      .filter((x) => x.r >= 0 && !taken.has(x.u.name.toLowerCase()))
      .sort((a, b) => a.r - b.r || a.u.name.localeCompare(b.u.name))
      .slice(0, 8)
      .map((x) => x.u);
    idx = Math.min(idx, Math.max(items.length - 1, 0));
    if (!items.length) {
      list.replaceChildren(h('li', { class: 'sugg-empty' },
        `ไม่พบ “${raw}” ในรายชื่อ`, EMAIL_OK.test(raw) ? h('span', {}, ' · กด ', h('kbd', {}, 'Enter'), ' เพื่อเพิ่มตามที่พิมพ์') : null));
    } else {
      list.replaceChildren(...items.map((u, i) => h('li', {
        role: 'option', class: i === idx ? 'on' : '', 'aria-selected': i === idx ? 'true' : 'false',
        onmousedown: (ev) => { ev.preventDefault(); pick(u); },
        onmousemove: () => { if (idx !== i) { idx = i; paint(); } },
      },
      h('span', { class: `sugg-av ${u.enabled === false ? 'off' : ''}`.trim(), 'aria-hidden': 'true' }, initials(u.name)),
      h('span', { class: 'sugg-main' },
        h('span', { class: 'sugg-name' }, mark(u.name, q)),
        h('span', { class: 'sugg-sub' }, u.email && u.email.toLowerCase() !== u.name.toLowerCase() ? mark(u.email, q) : u.id)),
      h('span', { class: 'sugg-tags' },
        memberIds.has(u.id) ? h('span', { class: 'sugg-tag' }, 'อยู่ใน project แล้ว') : null,
        u.enabled === false ? h('span', { class: 'sugg-tag warn' }, 'บัญชีถูกปิด') : null))));
    }
    sfoot.hidden = !items.length;
    if (pop.hidden) {
      // จำกัดความสูงให้พอดีพื้นที่ใน dialog — ไม่ให้ dialog เกิด scroll
      const host = box.closest('dialog') || document.body;
      const room = host.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom - 24;
      pop.style.setProperty('--sugg-max', `${Math.max(150, Math.min(340, room))}px`);
    }
    pop.hidden = false;
  }
  const paint = () => $$('li[role="option"]', list).forEach((li, i) => { li.classList.toggle('on', i === idx); li.setAttribute('aria-selected', i === idx ? 'true' : 'false'); });
  function hide() { pop.hidden = true; items = []; idx = 0; lastQ = ''; }

  input.addEventListener('input', () => {
    // พิมพ์ตัวคั่นต่อท้าย (เช่นวางจากที่อื่นทีละตัว) — แยกเป็น chip ทันที
    if (/[\n,;]/.test(input.value)) { const v = input.value; input.value = ''; add(v); }
    update();
  });
  input.addEventListener('focus', () => { box.classList.add('focus'); load(); update(); });
  input.addEventListener('blur', () => { box.classList.remove('focus'); setTimeout(() => { if (document.activeElement !== input) commitTyped(); }, 120); });
  input.addEventListener('paste', (e) => {
    const t = (e.clipboardData || window.clipboardData).getData('text');
    if (!/[\s,;<]/.test(t.trim())) return; // คนเดียว — ให้พิมพ์ต่อ/เลือกจากรายการได้
    e.preventDefault();
    add(input.value ? `${input.value}\n${t}` : t);
    input.value = '';
    hide();
  });
  input.addEventListener('keydown', (e) => {
    const open = !pop.hidden;
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      swallowDlgCancel = true;
      setTimeout(() => { swallowDlgCancel = false; }, 0);
      hide();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && open && items.length) {
      e.preventDefault();
      idx = (idx + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      paint();
      $$('li[role="option"]', list)[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' || e.key === ',' || e.key === ';' || (e.key === ' ' && input.value.trim()) || (e.key === 'Tab' && input.value.trim())) {
      e.preventDefault(); // Enter ในช่องนี้ไม่ส่งฟอร์ม
      if (open && items.length) pick(items[idx]);
      else commitTyped();
    } else if (e.key === 'Backspace' && !input.value && values.length) {
      e.preventDefault();
      edit(values.length - 1); // ดึงคนล่าสุดกลับมาแก้
    }
  });

  add(initial);
  load();
  return {
    // wrap: ช่องกรอก + dropdown (dropdown วางใต้ช่องกรอก ลอยทับเนื้อหา)
    wrap: h('div', { class: 'sugg-wrap' }, box, pop),
    foot: h('div', { class: 'email-foot' }, count, status),
    input,
    values: () => [...values, ...parseEmailText(input.value)],
    text: () => [...values, ...parseEmailText(input.value)].join('\n'),
    reload: () => load(),
  };
}

// ------------------------------------------------------------ เพิ่ม user (หลายคน หลาย role ในครั้งเดียว)
// other = true: project ใดก็ได้ (ระบุ ID / ชื่อ) — ไม่ต้องเชื่อมต่อ project นั้นในเว็บ
async function openAddMembers({ other = false, prev = {}, from = null } = {}) {
  const d = mem.data;
  if (!other && (!d || !mem.pid)) return;
  let roles = (d && d.roles) || [];
  let maxUsers = (d && d.maxUsers) || 30;
  if (other) {
    try { const r = await nipa('GET', '/admin/roles'); roles = r.roles; maxUsers = r.maxUsers || maxUsers; } catch { /* ใช้รายการของ project ปัจจุบัน */ }
  }
  const project = other ? h('input', { type: 'text', placeholder: 'เช่น 834995e7… หรือ operations_engineer', spellcheck: 'false', autocomplete: 'off', class: 'mono-input', value: prev.project || '' }) : null;
  const projectDomain = other ? h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', class: 'mono-input', value: prev.projectDomain || (d && d.domain) || 'nipacloud' }) : null;
  // role เริ่มต้น: resource_admin (ถ้าไม่มีในรายการ ใช้ member หรือ role แรก)
  const DEFAULT_ROLE = ['resource_admin', 'member'].find((r) => roles.includes(r)) || roles[0];
  const picks = roleChecks(roles, prev.roles || [DEFAULT_ROLE]);

  // รายชื่อสำรอง: user ของ project ที่เปิดอยู่ (เป็น user ใน domain เดียวกัน) — ใช้กับ project อื่นได้ถ้า domain ตรงกัน
  const here = shell.projects.find((x) => x.id === mem.pid);
  const people = userPicker({
    initial: prev.emailText || '',
    max: maxUsers,
    domain: () => (other ? projectDomain.value.trim() : d.domain),
    members: other ? [] : d.users,
    fallback: (dom) => (d && d.users.length && dom.toLowerCase() === String(d.domain).toLowerCase()
      ? { users: d.users, label: other ? `user ของ project ${here ? here.name : 'ที่เปิดอยู่'}` : 'user ของ project นี้' }
      : null),
  });
  if (other) projectDomain.addEventListener('change', people.reload);

  const ok = await ask({
    title: other ? 'เพิ่ม user ให้ project อื่น' : 'เพิ่ม user เข้า project',
    body: [
      other ? h('div', { class: 'grid-2' },
        h('label', { class: 'field' }, h('span', { class: 'label' }, 'Project ID หรือชื่อ project'), project),
        h('label', { class: 'field' }, h('span', { class: 'label' }, 'Domain ', h('em', {}, 'ใช้หา project จากชื่อ และหา user')), projectDomain)) : null,
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'ผู้ใช้ที่จะเพิ่ม ', h('em', {}, `ได้หลายคน${other ? '' : ` · domain ${d.domain}`}`)), people.wrap, people.foot),
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Role ', h('em', {}, 'เลือกได้หลาย role')), picks),
      h('p', { class: 'hint' }, 'user ต้องมีบัญชี Nipa Cloud อยู่แล้ว — ระบบจะตรวจทุกคนที่เครื่อง admin ก่อน แล้วให้ยืนยันอีกครั้ง'),
    ],
    ok: 'ตรวจสอบ',
    wide: true,
    focus: other && !prev.project ? project : people.input,
  });
  if (!ok) return;

  const list = people.values();
  const bad = list.filter((e) => !EMAIL_OK.test(e));
  const state = { project: other ? project.value.trim() : null, projectDomain: other ? projectDomain.value.trim() : null, emailText: people.text(), roles: picks.values() };
  const again = (msg) => { toast(msg); openAddMembers({ other, prev: state, from }); };
  if (other && !state.project) return again('กรอก project ID หรือชื่อ project');
  if (!list.length) return again('ยังไม่ได้เลือกผู้ใช้');
  if (bad.length) return again(`email ไม่ถูกต้อง: ${bad[0]}`);
  if (list.length > maxUsers) return again(`เพิ่มได้ครั้งละไม่เกิน ${maxUsers} คน`);
  if (!state.roles.length) return again('เลือก role อย่างน้อย 1 อัน');

  const payload = { emails: list, roles: state.roles, ...(other ? { project: state.project, projectDomain: state.projectDomain } : {}) };
  const base = other ? '/admin/member' : `/${encodeURIComponent(mem.pid)}/members/`;
  const url = (step) => (other ? `${base}-${step}` : `${base}${step}`);
  const btn = from || (other ? $('#memAddOther') : $('#memAdd'));

  // ตรวจ
  setBusy(btn, true, 'กำลังตรวจ...');
  toast(`กำลังตรวจ ${list.length} คนที่เครื่อง admin...`);
  let plan;
  try { plan = await nipa('POST', url('check'), payload); } catch (e) {
    setBusy(btn, false);
    const v = await choose({ title: 'ตรวจไม่สำเร็จ', body: [callout('fail', e.message)], ok: 'ปิด', alt: 'กลับไปแก้ไข' });
    if (v === 'alt') openAddMembers({ other, prev: state, from });
    return;
  }
  setBusy(btn, false);

  const ready = plan.rows.filter((r) => r.status === 'ready');
  const nRoles = ready.reduce((n, r) => n + r.add.length, 0);
  const count = (s) => plan.rows.filter((r) => r.status === s).length;
  const notFound = plan.rows.filter((r) => r.status === 'notfound' || r.status === 'error');
  const projDl = h('dl', { class: 'summary' }, h('dt', {}, 'Project'), h('dd', {}, plan.project.name), h('dt', {}, 'Project ID'), h('dd', { class: 'mono' }, plan.project.id));
  const body = [
    projDl,
    h('p', { class: 'mem-plan-sum' }, `ตรวจ ${plan.rows.length} คน — `, statusPill('ready'), ` ${ready.length}`,
      count('already') ? [' · ', statusPill('already'), ` ${count('already')}`] : null,
      count('notfound') ? [' · ', statusPill('notfound'), ` ${count('notfound')}`] : null,
      count('error') ? [' · ', statusPill('error'), ` ${count('error')}`] : null,
      count('duplicate') ? [' · ', statusPill('duplicate'), ` ${count('duplicate')}`] : null),
    planTable(plan.rows),
    plan.project.enabled ? null : callout('warn', 'project นี้ถูกปิด (disabled) อยู่'),
    ready.some((r) => !r.user.enabled) ? callout('warn', 'มีบัญชีที่ถูกปิดอยู่ — เพิ่ม role ได้แต่ user จะยังเข้าใช้ไม่ได้') : null,
    ready.some((r) => r.add.includes('project_owner')) ? callout('warn', 'project_owner มีสิทธิ์สูงสุดใน project') : null,
    notFound.length && ready.length ? h('p', { class: 'hint' }, 'คนที่ไม่พบบัญชี / ตรวจไม่ได้จะถูกข้าม — เพิ่มเฉพาะคนที่พร้อม') : null,
    cmdBlock(ready.flatMap((r) => r.commands)),
  ];
  if (!ready.length) {
    const v = await choose({ title: 'ไม่มีอะไรต้องเพิ่ม', body, ok: 'ปิด', alt: 'กลับไปแก้ไข', wide: true });
    if (v === 'alt') openAddMembers({ other, prev: state, from });
    return;
  }
  const go = await choose({ title: `เพิ่ม ${nRoles} role ให้ ${ready.length} คน?`, body, ok: 'ยืนยัน เพิ่ม role', alt: 'กลับไปแก้ไข', wide: true });
  if (go === 'alt') { openAddMembers({ other, prev: state, from }); return; }
  if (go !== 'ok') return;

  // เพิ่ม — ส่งเฉพาะคนที่พร้อม (server ตรวจซ้ำอีกครั้งก่อนรัน)
  setBusy(btn, true, 'กำลังเพิ่ม...');
  toast(`กำลังเพิ่ม role ให้ ${ready.length} คน...`);
  let res;
  try {
    res = await nipa('POST', url('add'), { ...payload, emails: ready.map((r) => r.email) });
  } catch (e) {
    setBusy(btn, false);
    await ask({ title: 'เพิ่ม user ไม่สำเร็จ', body: [callout('fail', e.message), h('p', { class: 'hint' }, 'บางคำสั่งอาจรันไปแล้ว — ดูรายชื่อล่าสุดและประวัติด้านล่าง')], ok: 'ปิด' });
    if (!other || plan.project.id === mem.pid) loadMembers();
    return;
  }
  setBusy(btn, false);
  if (!other || res.project.id === mem.pid) loadMembers();

  const done = res.rows.filter((r) => r.results);
  const failed = done.filter((r) => r.status !== 'added');
  const okCount = done.length - failed.length;
  if (!failed.length && !notFound.length && done.length === ready.length) {
    toast(`เพิ่ม ${okCount} คนใน ${res.project.name} แล้ว`);
    return;
  }
  const retry = [...failed.map((r) => r.email), ...notFound.map((r) => r.email)];
  const v = await choose({
    title: failed.length ? `เพิ่มสำเร็จ ${okCount} จาก ${done.length} คน` : `เพิ่มแล้ว ${okCount} คน`,
    body: [
      failed.length ? callout('fail', 'บาง role เพิ่มไม่สำเร็จ — ดูรายละเอียดในตาราง') : callout('ok', `เพิ่ม role ใน ${res.project.name} แล้ว`),
      planTable(res.rows.filter((r) => r.results || r.status === 'notfound' || r.status === 'error'), { result: true }),
    ],
    ok: 'ปิด',
    alt: retry.length ? `แก้ไขแล้วลองใหม่ (${retry.length} คน)` : null,
    wide: true,
  });
  if (v === 'alt') openAddMembers({ other, from, prev: { ...state, emailText: retry.join('\n') } });
}

// ------------------------------------------------------------ แก้ role / เอาออก
async function runRoleChange(x, add, remove, { title, danger = false }) {
  const pid = mem.pid;
  let pre;
  try {
    pre = await nipa('POST', `/${encodeURIComponent(pid)}/members/roles`, { userId: x.id, add, remove, dryRun: true });
  } catch (e) {
    await ask({ title: 'ทำรายการนี้ไม่ได้', body: [callout('fail', e.message)], ok: 'ปิด' });
    return;
  }
  const after = [...x.roles.filter((r) => !pre.remove.includes(r)), ...pre.add].sort();
  const go = await ask({
    title,
    body: [
      h('dl', { class: 'summary' },
        h('dt', {}, 'User'), h('dd', {}, x.name),
        h('dt', {}, 'role ปัจจุบัน'), h('dd', {}, h('span', { class: 'mem-roles' }, x.roles.map((r) => rolePill(r, pre.remove.includes(r) ? 'gone' : '')))),
        pre.add.length ? [h('dt', {}, 'เพิ่ม'), h('dd', {}, h('span', { class: 'mem-roles' }, pre.add.map((r) => rolePill(r, 'new'))))] : null,
        pre.remove.length ? [h('dt', {}, 'ถอน'), h('dd', {}, pre.remove.join(', '))] : null,
        h('dt', {}, 'หลังเปลี่ยน'), h('dd', {}, after.length ? after.join(', ') : 'ไม่อยู่ใน project แล้ว')),
      pre.leaves ? callout('warn', `${x.name} จะถูกเอาออกจาก project และใช้งาน resource ใน project นี้ไม่ได้อีก`) : null,
      pre.add.includes('project_owner') ? callout('warn', 'project_owner มีสิทธิ์สูงสุดใน project') : null,
      cmdBlock(pre.commands),
    ],
    ok: pre.leaves ? 'ยืนยัน เอาออก' : 'ยืนยัน',
    danger: danger || pre.remove.length > 0,
  });
  if (!go) return;
  toast('กำลังรันที่เครื่อง admin...');
  try {
    const r = await nipa('POST', `/${encodeURIComponent(pid)}/members/roles`, { userId: x.id, add: pre.add, remove: pre.remove });
    const failed = r.results.filter((y) => !y.ok);
    if (failed.length) {
      await ask({ title: 'บางคำสั่งไม่สำเร็จ', body: [callout('fail', failed.map((y) => `${y.op === 'add' ? 'เพิ่ม' : 'ถอน'} ${y.role}: ${y.error}`).join(' · '))], ok: 'ปิด' });
    } else {
      toast(r.roles.length ? `อัปเดต role ของ ${x.name} แล้ว` : `เอา ${x.name} ออกจาก project แล้ว`);
    }
  } catch (e) {
    await ask({ title: 'ทำรายการไม่สำเร็จ', body: [callout('fail', e.message)], ok: 'ปิด' });
  } finally {
    if (pid === mem.pid) loadMembers();
  }
}

async function editMemberRoles(x) {
  const d = mem.data;
  if (!d) return;
  const me = x.id === d.me;
  const roles = [...new Set([...d.roles, ...x.roles])].sort();
  const picks = roleChecks(roles, x.roles, { locked: me ? x.roles : [] });
  const ok = await ask({
    title: `แก้ role ของ ${x.name}`,
    body: [
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Role ใน project นี้ ', h('em', {}, 'ติ๊กเพื่อเพิ่ม เอาออกเพื่อถอน')), picks),
      me ? callout('warn', 'เว็บใช้ user นี้เชื่อมต่อ project — เพิ่ม role ได้แต่ถอนไม่ได้') : null,
      h('p', { class: 'hint' }, 'role ที่ได้ผ่านกลุ่ม (group) ไม่แสดงที่นี่ และแก้จากหน้านี้ไม่ได้'),
    ],
    ok: 'ถัดไป',
  });
  if (!ok) return;
  const want = picks.values();
  const add = want.filter((r) => !x.roles.includes(r));
  const remove = x.roles.filter((r) => !want.includes(r));
  if (!add.length && !remove.length) { toast('ไม่มีอะไรเปลี่ยน'); return; }
  runRoleChange(x, add, remove, { title: remove.length === x.roles.length && !add.length ? `เอา ${x.name} ออกจาก project?` : `เปลี่ยน role ของ ${x.name}?` });
}

function removeMember(x) {
  runRoleChange(x, [], x.roles, { title: `เอา ${x.name} ออกจาก project?`, danger: true });
}

// ------------------------------------------------------------ export
function exportMembers() {
  const d = mem.data;
  if (!d) return;
  const p = shell.projects.find((x) => x.id === mem.pid);
  const esc = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [['type', 'name', 'domain', 'roles', 'id'],
    ...d.users.map((u) => ['user', u.name, u.domain || '', u.roles.join(' '), u.id]),
    ...d.groups.map((g) => ['group', g.name, g.domain || '', g.roles.join(' '), g.id])].map((r) => r.map(esc).join(','));
  // BOM ให้ Excel อ่านภาษาไทยถูก
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `members-${(p && p.name) || mem.pid}-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

$('#memSearch').addEventListener('input', (e) => { mem.query = e.target.value.trim(); renderMembers(); });
$('#memRole').addEventListener('change', (e) => { mem.role = e.target.value; renderMembers(); });
$('#memRefresh').addEventListener('click', loadMembers);
$('#memExport').addEventListener('click', exportMembers);
$('#memAdd').addEventListener('click', () => (canAdmin() ? openAddMembers() : adminNeeded()));
$('#memAddOther').addEventListener('click', () => (canAdmin() ? openAddMembers({ other: true }) : adminNeeded()));
// หน้าแรกยังไม่มีข้อมูลสมาชิก (mem.data) — ดูจากการตั้งค่าเครื่อง admin แทน
$('#memOtherHome').addEventListener('click', (e) => (adminMissing().length ? adminNeeded() : openAddMembers({ other: true, from: e.currentTarget })));
