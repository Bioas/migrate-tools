/* หน้า VM — รายชื่อเครื่องทั้งหมดใน project + หน้ารายละเอียด/แก้ไขของแต่ละเครื่อง
 * route: #/p/<pid>/vms (รายการ) และ #/p/<pid>/vms/<serverId> (รายละเอียด) — เรียก vmsOpen(pid, id) จาก shell.js
 * ES module — helper / เมนู ⋯ / audit มาจาก core.js (ดู import ด้านล่าง)
 */
import { $, $$, MENU_ICON, ask, callout, closeRowMenu, copyBtn, copyText, currentPage, h, nipa, projectHref, relTime, renderAudit, shell, toast, toggleRowMenu } from './core.js';
import { projectLost } from './shell.js';
import { editGroupRules } from './sg.js';

const vmState = {
  pid: null, id: null,
  list: null, limits: null, listError: null, listWarnings: [], listLoading: false, listAt: 0,
  // volume ของทุกเครื่องโหลดแยกจากรายชื่อ (ดู loadVmVolumes) — volBy: serverId -> disks · null = ยังไม่มา
  volBy: null, volError: null, volLoading: false, volAt: 0, volSplit: true,
  query: '', status: '', sort: 'name', dir: 1, page: 0,
  detail: null, detailError: null,
  pollTimer: null, pollCount: 0,
  tab: 'overview', audit: null,
};

// [ไทย, ชนิด, อังกฤษ] — หน้ารายการใช้ไทย หน้า detail ใช้อังกฤษ (ดู tr)
const VM_STATUS = {
  ACTIVE: ['ทำงาน', 'ok', 'Active'], SHUTOFF: ['ปิดอยู่', 'off', 'Stopped'], BUILD: ['กำลังสร้าง', 'busy', 'Building'],
  REBOOT: ['กำลังรีบูต', 'busy', 'Rebooting'], HARD_REBOOT: ['กำลังรีบูต', 'busy', 'Rebooting'], RESIZE: ['กำลังเปลี่ยน spec', 'busy', 'Resizing'],
  VERIFY_RESIZE: ['รอยืนยัน spec', 'warn', 'Confirm resize'], REVERT_RESIZE: ['กำลังย้อน spec', 'busy', 'Reverting resize'], MIGRATING: ['กำลังย้ายเครื่อง', 'busy', 'Migrating'],
  SHELVED: ['พักเครื่อง', 'off', 'Shelved'], SHELVED_OFFLOADED: ['พักเครื่อง', 'off', 'Shelved'], PAUSED: ['หยุดชั่วคราว', 'off', 'Paused'],
  SUSPENDED: ['ระงับ', 'off', 'Suspended'], RESCUE: ['rescue', 'warn', 'Rescue'], ERROR: ['ผิดพลาด', 'fail', 'Error'], DELETED: ['ถูกลบ', 'off', 'Deleted'], UNKNOWN: ['ไม่ทราบ', 'off', 'Unknown'],
};
// หน้า VM detail เป็นภาษาอังกฤษ หน้ารายการเป็นภาษาไทย — ข้อความที่ใช้ร่วมกัน (สถานะ, เมนู ⋯, dialog ยืนยัน, toast) เลือกตามหน้าที่เปิดอยู่
const tr = (th, en) => (vmState.id ? en : th);
const BUSY_STATUS = ['BUILD', 'REBOOT', 'HARD_REBOOT', 'RESIZE', 'REVERT_RESIZE', 'MIGRATING'];
const isBusy = (v) => Boolean(v.taskState) || BUSY_STATUS.includes(v.status);
const VM_PAGE_SIZE = 20;
const diskTotal = (v) => (v.disks || []).reduce((n, x) => n + (x.size || 0), 0);

const VM_ICON = {
  power: '<svg viewBox="0 0 24 24"><path d="M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0"/></svg>',
  reboot: '<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg>',
  console: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="m7 9 3 2.5L7 14M12 14h5M8 21h8"/></svg>',
  open: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
  shelve: '<svg viewBox="0 0 24 24"><path d="M4 7h16v4H4zM6 11v8h12v-8M10 15h4"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  resize: '<svg viewBox="0 0 24 24"><path d="M4 14v6h6M20 10V4h-6M4 20l7-7M20 4l-7 7"/></svg>',
};

const gb = (mb) => (mb == null ? '—' : mb >= 1024 ? `${+(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB` : `${mb} MB`);
const specText = (f) => (f ? `${f.vcpus ?? '?'} vCPU · ${gb(f.ram)}${f.disk ? ` · ${f.disk} GB disk` : ''}` : '—');
const vmUrl = (pid, id) => `#/p/${encodeURIComponent(pid)}/vms${id ? `/${encodeURIComponent(id)}` : ''}`;
const statusOf = (v) => { const x = VM_STATUS[v.status]; return x ? [tr(x[0], x[2]), x[1]] : [v.status || '—', 'off']; };
const ago = (iso) => (iso ? relTime(Date.parse(iso)) : '—');
const SYSTEM_META = /^(nc:|hw_|image_|authen_|os_|min_)|^(size|release|disk_format|availability_zone)$/;

function vmStatusPill(v) {
  const [label, kind] = statusOf(v);
  const busy = isBusy(v);
  return h('span', { class: `vx-st ${busy ? 'busy' : kind}`, title: [v.status, v.taskState].filter(Boolean).join(' · ') },
    busy ? h('span', { class: 'spin' }) : h('i', {}),
    busy && v.taskState ? `${label} · ${v.taskState.replace(/_/g, ' ')}` : label);
}

// คำสั่งที่ทำได้ตามสถานะเครื่อง (Nova จะปฏิเสธคำสั่งที่ไม่เข้ากับสถานะอยู่แล้ว — ตรงนี้ซ่อน/ปิดปุ่มให้ก่อน)
function allowed(v) {
  const s = v.status;
  const busy = isBusy(v);
  const locked = tr('เครื่องถูกล็อก — ปลดล็อกก่อน', 'Instance is locked — unlock it first');
  const why = busy ? tr('เครื่องกำลังทำงานอื่นอยู่ — รอสักครู่', 'Another task is in progress — please wait') : v.locked ? locked : null;
  const can = (ok) => (why ? why : ok ? null : tr('ทำไม่ได้ในสถานะนี้', 'Not available in the current state'));
  return {
    start: can(s === 'SHUTOFF'),
    stop: can(s === 'ACTIVE'),
    reboot: can(s === 'ACTIVE'),
    hardReboot: can(s === 'ACTIVE' || s === 'ERROR'),
    shelve: can(s === 'ACTIVE' || s === 'SHUTOFF'),
    unshelve: can(s === 'SHELVED' || s === 'SHELVED_OFFLOADED'),
    resize: can(s === 'ACTIVE' || s === 'SHUTOFF'),
    verify: can(s === 'VERIFY_RESIZE'),
    console: s === 'ACTIVE' ? null : tr('เปิด console ได้เฉพาะเครื่องที่ทำงานอยู่', 'Console is available only while the instance is active'),
    edit: busy ? why : null,
    lock: busy ? why : null,
    delete: v.locked ? locked : null,
  };
}

// ------------------------------------------------------------ เปิดหน้า
export function vmsOpen(pid, id) {
  const changedProject = vmState.pid !== pid;
  if (changedProject) {
    Object.assign(vmState, { pid, list: null, limits: null, listError: null, listWarnings: [], listAt: 0, volBy: null, volError: null, volAt: 0, query: '', status: '', page: 0 });
    memo.clear();
    sgPick.clear();
    $('#vmSearch').value = '';
  }
  stopPoll();
  closeRowMenu();
  const changedId = vmState.id !== (id || null);
  vmState.id = id || null;
  $('#vxList').hidden = Boolean(id);
  $('#vxDetail').hidden = !id;
  if (changedId) window.scrollTo(0, 0);
  if (id) {
    // มีข้อมูลของเครื่องนี้อยู่แล้ว (เคยเปิด / แถวในรายการ) — แสดงก่อนเลย ไม่ต้องรอ server (ดู firstPaint)
    if (changedId || changedProject) { Object.assign(vmState, { detail: firstPaint(pid, id), detailError: null, tab: 'overview', audit: null }); sgPick.clear(); }
    loadVmDetail();
  } else {
    loadVmList();
  }
}

function stopPoll() { clearTimeout(vmState.pollTimer); vmState.pollTimer = null; }
function schedulePoll(fn, ms, opts = {}) {
  stopPoll();
  if (vmState.pollCount > 120) return; // ไม่เกิน ~6-10 นาที
  vmState.pollCount++;
  vmState.pollTimer = setTimeout(() => { if (currentPage() === 'vms') fn({ quiet: true, ...opts }); }, ms);
}

// ------------------------------------------------------------ รายการเครื่อง
// รายชื่อเครื่อง (Nova + Neutron) กับ volume (Cinder — ตอบช้ากว่ามาก) ขอแยกกัน 2 คำขอพร้อมกัน:
// รายชื่อมาก่อนก็แสดงเลย ขนาดดิสก์เติมตามมา
const VOLUMES_EVERY_MS = 60 * 1000; // server เก็บ volume ไว้เท่านี้ — poll ถี่กว่านี้ก็ได้ของเดิม
const listUrl = (pid, quiet) => `/${encodeURIComponent(pid)}/vms?volumes=0${quiet ? '' : '&refresh=1'}`;
// server รุ่นก่อน (ยังไม่ได้เปิดโปรแกรมใหม่) ไม่รู้จัก volumes=0 ส่ง disks มากับรายชื่ออยู่แล้ว — ใช้ค่านั้น
const withDisks = (vms) => (vmState.volBy ? vms.map((v) => ({ ...v, disks: vmState.volBy[v.id] || [] })) : vms);
function applyVmList(d) {
  Object.assign(vmState, { list: withDisks(d.vms), limits: d.limits, listError: null, listWarnings: d.warnings || [], listAt: Date.now() });
}
// ปุ่มโหลดใหม่หมุนจนกว่าคำขอของหน้ารายการจะเสร็จทุกตัว
let listInFlight = 0;
function spinList(n) {
  listInFlight = Math.max(0, listInFlight + n);
  $('#vmRefresh').classList.toggle('spinning', listInFlight > 0);
}

async function loadVmList({ quiet = false } = {}) {
  const pid = vmState.pid;
  if (!pid) return;
  if (!quiet) { vmState.listLoading = true; vmState.pollCount = 0; }
  // เปิดหน้า / กดโหลดใหม่ ดึง volume ใหม่ — poll เอง (quiet) ใช้ของที่มีอยู่ จนกว่าจะเก่าเกิน VOLUMES_EVERY_MS
  if (vmState.volSplit && (!quiet || (!vmState.volLoading && Date.now() - vmState.volAt > VOLUMES_EVERY_MS))) loadVmVolumes(pid, !quiet);
  spinList(1);
  if (!quiet) renderVmsTable();
  try {
    const d = await nipa('GET', listUrl(pid, quiet));
    if (pid !== vmState.pid) return;
    applyVmList(d);
  } catch (e) {
    if (pid !== vmState.pid) return;
    if (e.status === 401) { projectLost(pid, e.message); return; }
    vmState.listError = e.message;
  } finally {
    spinList(-1);
    if (pid === vmState.pid) {
      vmState.listLoading = false;
      renderVmsTable();
      // มีเครื่องกำลังเปลี่ยนสถานะ — อัปเดตเองเรื่อย ๆ
      if (!vmState.id && vmState.list && vmState.list.some(isBusy)) schedulePoll(loadVmList, 6000);
    }
  }
}

let volSeq = 0;
async function loadVmVolumes(pid, fresh) {
  const seq = ++volSeq;
  vmState.volLoading = true;
  spinList(1);
  let by = null;
  let error = null;
  try {
    by = (await nipa('GET', `/${encodeURIComponent(pid)}/vms/volumes${fresh ? '?refresh=1' : ''}`)).byServer || {};
  } catch (e) {
    // server รุ่นก่อนไม่มี endpoint นี้ ตอบ 404 — รุ่นนั้นส่ง volume มากับรายชื่อเครื่องอยู่แล้ว ไม่ต้องถามอีก
    if (e.status === 404 || e.status === 400) vmState.volSplit = false;
    else if (e.status !== 401) error = e.message; // 401 = project หลุด — คำขอรายชื่อเครื่องแจ้งเอง
  } finally {
    spinList(-1);
  }
  if (seq !== volSeq) return; // มีคำขอที่ใหม่กว่า — ให้ตัวนั้นสรุปผล
  vmState.volLoading = false;
  if (pid !== vmState.pid) return;
  const noteChanged = vmState.volError !== error;
  Object.assign(vmState, { volError: error, volAt: Date.now(), ...(by ? { volBy: by } : {}) });
  if (!vmState.list) return; // รายชื่อเครื่องยังไม่มา — applyVmList เติมขนาดดิสก์ให้ตอนมาถึง
  if (by) vmState.list = withDisks(vmState.list);
  if (!vmState.id) paintDisks(noteChanged);
}

// volume มาถึงทีหลัง — เติมเฉพาะช่อง Volumes ของแถวที่แสดงอยู่ ไม่วาดตารางใหม่ (เมนู ⋯ ที่เปิดอยู่ไม่ถูกปิด)
// เว้นแต่ลำดับ / ตัวกรอง / แถบแจ้งเตือนขึ้นกับ volume ด้วย
function paintDisks(full) {
  if (full || vmState.sort === 'disk' || vmState.query) { renderVmsTable(); return; }
  const by = new Map(vmState.list.map((v) => [v.id, v]));
  for (const row of $$('#vmBody tr[data-id]')) {
    const v = by.get(row.dataset.id);
    const cell = $('.vx-disk', row);
    if (v && cell) cell.replaceWith(diskCell(v));
  }
}

function renderQuota() {
  const box = $('#vmQuota');
  const l = vmState.limits;
  if (!l) { box.hidden = true; return; }
  box.hidden = false;
  const bar = (label, [used, max], fmt = (x) => x) => {
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    return h('div', { class: `vx-q ${pct >= 90 ? 'hot' : pct >= 75 ? 'warm' : ''}`.trim() },
      h('div', { class: 'vx-q-top' }, h('span', {}, label), h('b', {}, `${fmt(used)} / ${max > 0 ? fmt(max) : '∞'}`)),
      h('div', { class: 'vx-q-bar' }, h('i', { style: `width:${pct}%` })));
  };
  box.replaceChildren(bar('เครื่อง', l.instances), bar('vCPU', l.cores), bar('RAM', l.ram, gb));
}

function vmMatches(v, q) {
  if (vmState.status && (vmState.status === 'BUSY' ? !isBusy(v) : v.status !== vmState.status)) return false;
  if (!q.length) return true;
  const hay = [v.name, v.id, v.image, v.flavor && v.flavor.name, v.description, ...(v.privateIps || []), ...(v.publicIps || []),
    ...((v.securityGroups || []).map((g) => g.name)), ...((v.disks || []).flatMap((x) => [x.name, x.type]))].join(' ').toLowerCase();
  return q.every((t) => hay.includes(t));
}

const SORTERS = {
  name: (a, b) => a.name.localeCompare(b.name),
  status: (a, b) => statusOf(a)[0].localeCompare(statusOf(b)[0]) || a.name.localeCompare(b.name),
  spec: (a, b) => ((a.flavor && a.flavor.vcpus) || 0) - ((b.flavor && b.flavor.vcpus) || 0) || ((a.flavor && a.flavor.ram) || 0) - ((b.flavor && b.flavor.ram) || 0),
  disk: (a, b) => diskTotal(a) - diskTotal(b) || a.name.localeCompare(b.name),
  created: (a, b) => String(a.created).localeCompare(String(b.created)),
};

function renderVmsTable() {
  const list = vmState.list;
  const body = $('#vmBody');
  const note = $('#vmNote');
  const p = shell.projects.find((x) => x.id === vmState.pid);
  closeRowMenu();
  renderQuota();

  const warnings = [...vmState.listWarnings, ...(vmState.volError ? [`volume: ${vmState.volError}`] : [])];
  note.hidden = !vmState.listError && !warnings.length;
  note.className = `mem-note ${vmState.listError ? 'fail' : ''}`.trim();
  if (vmState.listError) note.textContent = `โหลดรายชื่อเครื่องไม่ได้: ${vmState.listError}`;
  else if (warnings.length) note.textContent = `โหลดข้อมูลบางส่วนไม่ได้: ${warnings.join(' · ')}`;

  // ตัวกรองสถานะ + จำนวน
  const sel = $('#vmStatus');
  const counts = new Map();
  for (const v of list || []) counts.set(v.status, (counts.get(v.status) || 0) + 1);
  const busyN = (list || []).filter(isBusy).length;
  sel.replaceChildren(
    h('option', { value: '' }, `ทุกสถานะ${list ? ` (${list.length})` : ''}`),
    ...[...counts].sort((a, b) => b[1] - a[1]).map(([s, n]) => h('option', { value: s }, `${(VM_STATUS[s] || [s])[0]} (${n})`)),
    busyN ? h('option', { value: 'BUSY' }, `กำลังเปลี่ยนสถานะ (${busyN})`) : null,
  );
  if (vmState.status && vmState.status !== 'BUSY' && !counts.has(vmState.status)) vmState.status = '';
  sel.value = vmState.status;
  sel.disabled = !list;

  $$('#vmHead [data-sort]').forEach((th) => {
    th.classList.toggle('on', th.dataset.sort === vmState.sort);
    th.setAttribute('aria-sort', th.dataset.sort === vmState.sort ? (vmState.dir > 0 ? 'ascending' : 'descending') : 'none');
  });

  if (!list) {
    body.replaceChildren(h('tr', {}, h('td', { colspan: 8, class: 'no-match' }, vmState.listLoading ? 'กำลังโหลดรายชื่อเครื่อง...' : '—')));
    $('#vmMeta').textContent = p ? p.name : '';
    $('#vmPager').hidden = true;
    return;
  }
  const q = vmState.query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = list.filter((v) => vmMatches(v, q)).sort((a, b) => SORTERS[vmState.sort](a, b) * vmState.dir);
  // แบ่งหน้า ละ VM_PAGE_SIZE เครื่อง
  const pages = Math.max(1, Math.ceil(rows.length / VM_PAGE_SIZE));
  vmState.page = Math.min(Math.max(vmState.page, 0), pages - 1);
  const start = vmState.page * VM_PAGE_SIZE;
  const shown = rows.slice(start, start + VM_PAGE_SIZE);
  body.replaceChildren(...(shown.length ? shown.map(vmRow) : [h('tr', {}, h('td', { colspan: 8, class: 'no-match' }, q.length || vmState.status ? 'ไม่พบเครื่องที่ตรงกับตัวกรอง' : 'project นี้ยังไม่มีเครื่อง'))]));
  renderVmPager(rows.length, pages, start, shown.length);
  const active = list.filter((v) => v.status === 'ACTIVE').length;
  $('#vmMeta').textContent = `${p ? `${p.name} · ` : ''}${list.length} เครื่อง · ทำงาน ${active}${rows.length !== list.length ? ` · ตรงตัวกรอง ${rows.length}` : ''}`;
}

function renderVmPager(total, pages, start, count) {
  const el = $('#vmPager');
  el.hidden = total <= VM_PAGE_SIZE;
  if (el.hidden) return;
  const go = (n) => { vmState.page = n; renderVmsTable(); $('#vxList').scrollIntoView({ block: 'start', behavior: 'smooth' }); };
  // ปุ่มเลขหน้า: หน้าแรก / ก่อน-หลังหน้าปัจจุบัน / หน้าสุดท้าย
  const nums = [];
  for (let i = 0; i < pages; i++) {
    if (i === 0 || i === pages - 1 || Math.abs(i - vmState.page) <= 1) nums.push(i);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  el.replaceChildren(
    h('span', { class: 'pager-info' }, `แสดง ${start + 1}–${start + count} จาก ${total} เครื่อง`),
    h('div', { class: 'pager-btns' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: vmState.page === 0, onclick: () => go(vmState.page - 1) }, '‹ ก่อนหน้า'),
      ...nums.map((n) => (n === '…' ? h('span', { class: 'pager-gap' }, '…')
        : h('button', { type: 'button', class: `btn btn-sm pager-num${n === vmState.page ? ' on' : ''}`, 'aria-current': n === vmState.page ? 'page' : null, onclick: () => go(n) }, String(n + 1)))),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: vmState.page >= pages - 1, onclick: () => go(vmState.page + 1) }, 'ถัดไป ›')));
}

// ช่อง Volumes: ขนาดรวม + จำนวน / ประเภท (ชี้เพื่อดูทีละ volume)
function diskCell(v) {
  if (!v.disks) {
    // ยังรอ volume (โหลดแยกจากรายชื่อเครื่อง) หรือโหลดไม่ได้ — แสดงจำนวนจาก Nova ไปก่อน
    const wait = vmState.volLoading;
    return h('td', { class: `vx-disk${wait ? ' wait' : ''}`, title: wait ? 'กำลังโหลดขนาดดิสก์...' : null }, v.volumes ? `${v.volumes} volume` : h('span', { class: 'muted' }, '—'));
  }
  if (!v.disks.length) return h('td', { class: 'vx-disk' }, h('span', { class: 'muted' }, v.flavor && v.flavor.disk ? `ดิสก์ในเครื่อง ${v.flavor.disk} GB` : '—'));
  const types = [...new Set(v.disks.map((x) => x.type).filter(Boolean))];
  const title = v.disks.map((x) => `${x.name || x.id.slice(0, 8)} · ${x.size} GB${x.type ? ` · ${x.type}` : ''}${x.bootable ? ' · boot' : ''}${x.device ? ` · ${x.device}` : ''}`).join('\n');
  return h('td', { class: 'vx-disk', title },
    h('b', {}, `${diskTotal(v).toLocaleString()} GB`),
    h('small', {}, `${v.disks.length} volume${types.length ? ` · ${types.join(', ')}` : ''}`));
}

function vmRow(v) {
  const a = allowed(v);
  const groups = v.securityGroups || v.novaGroups.map((name) => ({ name }));
  const entries = [
    { icon: VM_ICON.open, label: 'ดูรายละเอียด / แก้ไข', run: () => { location.hash = vmUrl(vmState.pid, v.id); } },
    '-',
    v.status === 'SHUTOFF'
      ? { icon: VM_ICON.power, label: 'เปิดเครื่อง', disabled: a.start, run: () => vmAction(v, 'start') }
      : { icon: VM_ICON.power, label: 'ปิดเครื่อง', disabled: a.stop, run: () => vmAction(v, 'stop') },
    { icon: VM_ICON.reboot, label: 'รีบูต', disabled: a.reboot, run: () => vmAction(v, 'reboot') },
    { icon: VM_ICON.console, label: 'เปิด console', disabled: a.console, run: () => vmConsole(v) },
    '-',
    { icon: MENU_ICON.copy, label: 'คัดลอก IP', disabled: (v.publicIps[0] || v.privateIps[0]) ? null : 'ไม่มี IP', run: () => copyText(v.publicIps[0] || v.privateIps[0]) },
    { icon: MENU_ICON.copy, label: 'คัดลอก server ID', run: () => copyText(v.id) },
    '-',
    { icon: MENU_ICON.remove, label: 'ลบเครื่อง', danger: true, disabled: a.delete, run: () => vmDelete(v) },
  ];
  const go = (e) => { if (!e.target.closest('button, a')) location.hash = vmUrl(vmState.pid, v.id); };
  return h('tr', { class: 'vx-row', 'data-id': v.id, onclick: go },
    h('td', { class: 'vx-name' },
      h('a', { href: vmUrl(vmState.pid, v.id) }, v.name),
      v.locked ? h('span', { class: 'vx-lock', title: 'ล็อกอยู่', html: VM_ICON.lock }) : null,
      h('small', {}, v.image || '—')),
    h('td', {}, vmStatusPill(v)),
    h('td', { class: 'vx-spec' }, v.flavor ? [h('b', {}, `${v.flavor.vcpus ?? '?'} vCPU · ${gb(v.flavor.ram)}`), h('small', {}, v.flavor.name)] : '—'),
    diskCell(v),
    h('td', { class: 'vx-ip' },
      // 1 IP ต่อบรรทัด — ไม่ตัดกลางเลข IP
      v.privateIps.length ? v.privateIps.map((ip) => h('span', { class: 'vx-ip-priv' }, ip)) : h('span', { class: 'vx-ip-priv muted' }, '—'),
      v.publicIps.map((ip) => h('span', { class: 'vx-ip-pub', title: 'public / floating IP' }, ip))),
    h('td', {}, h('span', { class: 'vx-sgs' }, groups.slice(0, 3).map((g) => h('span', { class: 'vx-sg' }, g.name)), groups.length > 3 ? h('span', { class: 'vx-sg more', title: groups.slice(3).map((g) => g.name).join(', ') }, `+${groups.length - 3}`) : null)),
    h('td', { class: 'vx-created', title: v.created || '' }, ago(v.created)),
    h('td', { class: 'mem-act' }, h('button', {
      type: 'button', class: 'mem-more', title: 'เพิ่มเติม', 'aria-label': `เมนูของ ${v.name}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
      html: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
      onclick: (e) => { e.stopPropagation(); toggleRowMenu(e.currentTarget, entries); },
    })));
}

// ------------------------------------------------------------ รายละเอียดเครื่อง
// รายละเอียดที่เคยเปิด — เปิดเครื่องเดิมอีกครั้งแสดงของเดิมทันที แล้วโหลดใหม่ตามหลัง (ระหว่างนั้นขึ้น Updating…)
const DETAIL_KEEP = 30;
const DETAIL_KEEP_MS = 10 * 60 * 1000;
const detailKept = new Map(); // `${pid}:${id}` -> { at, d }
function keepDetail(pid, id, d) {
  const key = `${pid}:${id}`;
  detailKept.delete(key);
  detailKept.set(key, { at: Date.now(), d });
  if (detailKept.size > DETAIL_KEEP) detailKept.delete(detailKept.keys().next().value);
}
// สิ่งที่แสดงได้ทันทีตอนเปิดหน้าเครื่อง ก่อนคำตอบจาก server มา
//   stale   = ของที่เคยเปิดไว้ (ครบทุกแท็บ แต่อาจเก่า)
//   partial = โครงจากแถวในรายการ (ชื่อ / สถานะ / spec / IP) — เนื้อหาในแท็บรอโหลด
//   null    = ไม่มีอะไรเลย (เปิดจากลิงก์ตรง) → Loading instance...
function firstPaint(pid, id) {
  const row = (vmState.list || []).find((x) => x.id === id);
  const kept = detailKept.get(`${pid}:${id}`);
  if (kept && Date.now() - kept.at < DETAIL_KEEP_MS) {
    // แถวในรายการใหม่กว่า (เช่น เพิ่งสั่งปิดเครื่องจากหน้ารายการ) — ใช้ชื่อ / สถานะจากแถวนั้น
    const live = row && vmState.listAt > kept.at
      ? { name: row.name, description: row.description, status: row.status, vmState: row.vmState, taskState: row.taskState, powerState: row.powerState, locked: row.locked, flavor: row.flavor, updated: row.updated }
      : null;
    return { ...kept.d, vm: { ...kept.d.vm, ...live }, stale: true };
  }
  return row ? { partial: true, vm: { ...row, metadata: {}, tags: [] }, ports: [], groups: [], volumes: null, actions: null, warnings: [] } : null;
}
const isComplete = (d) => Boolean(d && !d.partial && !d.stale);

// light = เฉพาะตัวเครื่อง (สถานะ / task / metadata) server เรียก Nova ครั้งเดียว — ใช้ตอน poll ระหว่างเครื่องกำลังเปลี่ยนสถานะ
// port / volume / rule ไม่ได้เปลี่ยนทุก 3 วินาที: โหลดเต็มอีกครั้งเมื่อเปลี่ยนสถานะเสร็จ
let detailSeq = 0;
let detailFullSeq = 0; // คำขอแบบเต็มล่าสุดที่แสดงแล้ว — คำตอบของคำขอที่เก่ากว่ามาถึงทีหลังไม่เอามาทับ
async function loadVmDetail({ quiet = false, light = false } = {}) {
  const { pid, id } = vmState;
  if (!pid || !id) return;
  // ประวัติจาก console นี้ไม่ขึ้นกับรายละเอียดเครื่อง — โหลดไปพร้อมกัน
  if (!quiet) { vmState.pollCount = 0; renderVmDetail(); loadVmAudit(); }
  const before = isComplete(vmState.detail) ? vmState.detail.vm : null;
  const useLight = light && Boolean(before);
  const seq = ++detailSeq;
  let gotLight = false;
  try {
    const d = await nipa('GET', `/${encodeURIComponent(pid)}/vms/${encodeURIComponent(id)}${useLight ? '?light=1' : ''}`);
    if (pid !== vmState.pid || id !== vmState.id) return;
    if (!d.light) {
      // (server รุ่นก่อนไม่รู้จัก light=1 ตอบแบบเต็มเสมอ — ใช้ได้เหมือนกัน)
      if (seq < detailFullSeq) return;
      detailFullSeq = seq;
      vmState.detail = d;
    } else {
      if (seq < detailFullSeq || !isComplete(vmState.detail)) return;
      gotLight = true;
      vmState.detail = { ...vmState.detail, vm: d.vm, loadedAt: d.loadedAt };
    }
    keepDetail(pid, id, vmState.detail);
    vmState.detailError = null;
  } catch (e) {
    if (pid !== vmState.pid || id !== vmState.id) return;
    if (e.status === 401) { projectLost(pid, e.message); return; }
    if (e.status === 404) detailKept.delete(`${pid}:${id}`);
    vmState.detailError = e.status === 404 ? 'Instance not found (it may have been deleted)' : e.message;
  }
  renderVmDetail();
  const now = isComplete(vmState.detail) ? vmState.detail.vm : null;
  if (now && isBusy(now)) {
    // ทุกรอบที่ 5 โหลดเต็ม — เครื่องที่สร้าง / resize นาน ๆ จะเห็น port / volume ที่เพิ่งมา
    schedulePoll(loadVmDetail, 3000, { light: vmState.pollCount % 5 !== 4 });
  } else if (gotLight && before && (isBusy(before) || before.status !== now.status)) {
    loadVmDetail({ quiet: true }); // เปลี่ยนสถานะเสร็จแล้ว — IP / volume / ประวัติอาจเปลี่ยนตาม
    return;
  }
  if (quiet && !gotLight && vmState.tab === 'history') loadVmAudit(); // poll ไม่ต้องโหลดประวัติซ้ำ ถ้าไม่ได้เปิดแท็บนั้น
  // หน้าต่าง Resize ใช้รายการ flavor (Nova ตอบช้า) — โหลดรอไว้ตั้งแต่เปิดหน้า
  if (!quiet && now && !allowed(now).resize) loadFlavors().catch(() => { /* กด Resize แล้วค่อยแจ้ง error */ });
}

async function loadVmAudit() {
  const { id } = vmState;
  if (!id) return;
  let d;
  try { d = await nipa('GET', '/audit?limit=200'); } catch { return; }
  if (id !== vmState.id) return;
  // เก็บไว้ให้แท็บ "ประวัติ" (อาจยังไม่ได้เปิดแท็บนั้นตอนโหลดเสร็จ)
  vmState.audit = d.entries.filter((e) => e.serverId === id).slice(0, 15);
  renderVmAuditList();
}

const card = (title, actions, ...body) => h('section', { class: 'card-plain vx-card' },
  h('div', { class: 'vx-card-head' }, h('h3', {}, title), actions ? h('div', { class: 'vx-card-tools' }, actions) : null), ...body);
// h() คลาย array ให้ชั้นเดียว — ใช้ flatMap ให้ได้ dt, dd เรียงกัน
const kv = (rows) => h('dl', { class: 'vx-kv' }, rows.filter(Boolean).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v == null || v === '' ? h('span', { class: 'muted' }, '—') : v)]));
const btn = (label, onclick, { kind = 'ghost', disabled = null, icon: ic = null, title = null } = {}) => h('button', {
  type: 'button', class: `btn btn-${kind} btn-sm`, disabled: Boolean(disabled), title: disabled || title, onclick,
}, ic ? h('span', { html: ic, class: 'vx-btn-ic' }) : null, label);

// ---------- ตัวช่วยแสดงผลหน้ารายละเอียด
const VM_TABS = [['overview', 'Overview'], ['network', 'Network & Security Groups'], ['disks', 'Disks'], ['meta', 'Metadata'], ['history', 'History']];
// เวลาจาก Nova บางตัวไม่มี timezone (เป็น UTC) — เติม Z ให้
const novaMs = (iso) => (iso ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`) : NaN);
const fullTime = (iso) => { const t = novaMs(iso); return Number.isNaN(t) ? null : new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }); };
function since(iso) {
  const t = novaMs(iso);
  if (Number.isNaN(t)) return null;
  const m = Math.max(0, Math.floor((Date.now() - t) / 60000));
  const dd = Math.floor(m / 1440);
  const hh = Math.floor((m % 1440) / 60);
  return dd ? `${dd}d${hh ? ` ${hh}h` : ''}` : hh ? `${hh}h ${m % 60}m` : `${m}m`;
}
const whenCell = (iso) => { const t = fullTime(iso); return t ? h('span', { class: 'vx-when' }, t, h('small', {}, `${since(iso)} ago`)) : null; };
const copyable = (text, label) => h('span', { class: 'vx-copyable' }, h('span', { class: 'mono' }, text), copyBtn(text, label || text));
const portText = (r) => {
  if (r.protocol === 'any') return 'Any protocol';
  if (!['tcp', 'udp', 'sctp', 'dccp', 'udplite'].includes(r.protocol)) return r.protocol.toUpperCase();
  return `${r.protocol.toUpperCase()} ${r.portMin == null ? 'all ports' : r.portMin === r.portMax ? r.portMin : `${r.portMin}–${r.portMax}`}`;
};
// bandwidth จาก quota:vif_*_average (KB/s) -> Mbps / Gbps
function bandwidth(kBps) {
  if (!kBps) return null;
  const mbps = (kBps * 8) / 1000;
  return mbps >= 1000 ? `${+(mbps / 1000).toFixed(1)} Gbps` : `${+mbps.toFixed(0)} Mbps`;
}
const vxAnyRemote = (r) => !r.remoteGroupId && (!r.remote || r.remote === '0.0.0.0/0' || r.remote === '::/0');
const coversPort = (r, port) => r.protocol === 'any' || (r.protocol === 'tcp' && (r.portMin == null || (port >= r.portMin && port <= r.portMax)));
function guessUser(v) {
  const s = `${v.image || ''} ${v.os || ''}`.toLowerCase();
  return /ubuntu/.test(s) ? 'ubuntu' : /rocky/.test(s) ? 'rocky' : /alma/.test(s) ? 'almalinux' : /debian/.test(s) ? 'debian' : /centos/.test(s) ? 'centos' : 'root';
}

function renderVmDetail() {
  const box = $('#vxDetail');
  const back = h('a', { class: 'vx-back', href: vmUrl(vmState.pid) }, h('span', { html: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>' }), 'All instances');
  if (vmState.detailError) {
    box.replaceChildren(back, h('section', { class: 'card-plain' }, callout('fail', vmState.detailError)));
    return;
  }
  const d = vmState.detail;
  if (!d) { box.replaceChildren(back, h('section', { class: 'card-plain vx-loading' }, h('span', { class: 'spin' }), ' Loading instance...')); return; }
  const v = d.vm;
  // partial = มีแค่ข้อมูลจากแถวในรายการ (ดู firstPaint) — ส่วนหัวแสดงได้เลย เนื้อหาในแท็บรอรายละเอียด
  const partial = Boolean(d.partial);
  const a = allowed(v);
  const p = shell.projects.find((x) => x.id === vmState.pid);
  document.title = `${v.name} · VM${p ? ` · ${p.name}` : ''} · Migration tools`;

  // ข้อมูลที่ใช้หลายแท็บ
  const privIps = partial ? v.privateIps || [] : d.ports.flatMap((pt) => pt.ips);
  const pubIps = partial ? v.publicIps || [] : d.ports.flatMap((pt) => pt.floating.map((f) => f.ip));
  const vols = (partial ? v.disks : d.volumes) || [];
  const diskGb = vols.reduce((n, x) => n + (x.size || 0), 0) || (v.flavor && v.flavor.disk) || 0;
  const groupList = d.groups || [];
  const allRules = groupList.flatMap((g) => (g.rules || []).map((r) => ({ ...r, group: g.name })));
  const exposed = allRules.filter((r) => r.direction === 'ingress' && vxAnyRemote(r));
  const riskCount = exposed.filter((r) => r.warnings.length).length;
  const meta = Object.entries(v.metadata || {});
  const userMetaN = meta.filter(([k]) => !SYSTEM_META.test(k)).length;
  if (!VM_TABS.some(([k]) => k === vmState.tab)) vmState.tab = 'overview';

  // ---------- ส่วนหัว
  const more = [
    { icon: VM_ICON.reboot, label: 'Hard reboot', disabled: a.hardReboot, run: () => vmAction(v, 'reboot', { type: 'HARD' }) },
    v.status === 'SHELVED' || v.status === 'SHELVED_OFFLOADED'
      ? { icon: VM_ICON.shelve, label: 'Unshelve', disabled: a.unshelve, run: () => vmAction(v, 'unshelve') }
      : { icon: VM_ICON.shelve, label: 'Shelve', disabled: a.shelve, run: () => vmAction(v, 'shelve') },
    { icon: VM_ICON.resize, label: 'Resize', disabled: a.resize, run: () => vmResize(v) },
    { icon: MENU_ICON.edit, label: 'Rename / edit description', disabled: a.edit, run: () => vmRename(v) },
    { icon: VM_ICON.lock, label: v.locked ? 'Unlock' : 'Lock (prevent changes / deletion)', disabled: a.lock, run: () => vmAction(v, v.locked ? 'unlock' : 'lock') },
    '-',
    { icon: MENU_ICON.copy, label: 'Copy server ID', run: () => copyText(v.id) },
    '-',
    { icon: MENU_ICON.remove, label: 'Delete instance', danger: true, disabled: a.delete, run: () => vmDelete(v) },
  ];
  const head = h('section', { class: 'card-plain vx-hero' },
    h('div', { class: 'vx-hero-top' },
      h('div', { class: 'vx-hero-main' },
        h('div', { class: 'vx-title' }, h('h1', {}, v.name), vmStatusPill(v), v.locked ? h('span', { class: 'pill warn' }, 'Locked') : null),
        v.description ? h('p', { class: 'vx-desc' }, v.description) : null,
        h('div', { class: 'vx-sub' }, h('code', {}, v.id), copyBtn(v.id, 'server id'), v.az ? h('span', {}, `· ${v.az}`) : null)),
      h('div', { class: 'vx-hero-actions' },
        v.status === 'SHUTOFF'
          ? btn('Start', () => vmAction(v, 'start'), { kind: 'primary', icon: VM_ICON.power, disabled: a.start })
          : btn('Stop', () => vmAction(v, 'stop'), { icon: VM_ICON.power, disabled: a.stop }),
        btn('Reboot', () => vmAction(v, 'reboot'), { icon: VM_ICON.reboot, disabled: a.reboot }),
        btn('Console', () => vmConsole(v), { icon: VM_ICON.console, disabled: a.console }),
        h('button', {
          type: 'button', class: 'mem-more vx-more', title: 'More actions', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
          html: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
          onclick: (e) => toggleRowMenu(e.currentTarget, more),
        }))),
    // แถบสรุป — อ่านจบในแถวเดียว
    h('div', { class: 'vx-facts' },
      fact('Status', vmStatusPill(v), v.status === 'ACTIVE' && since(v.launchedAt) ? `Up ${since(v.launchedAt)}` : v.vmState ? `vm: ${v.vmState}` : null),
      fact('Spec', v.flavor ? `${v.flavor.vcpus ?? '?'} vCPU · ${gb(v.flavor.ram)}` : '—', v.flavor ? v.flavor.name : null),
      partial && !v.disks
        ? fact('Disk', v.volumes ? `${v.volumes} volume${v.volumes > 1 ? 's' : ''}` : '—', null)
        : fact('Disk', diskGb ? `${diskGb.toLocaleString()} GB` : '—', vols.length ? `${vols.length} volume${vols.length > 1 ? 's' : ''} · ${[...new Set(vols.map((x) => x.type).filter(Boolean))].join(', ') || '—'}` : 'No volume'),
      fact('Private IP', privIps.length ? copyable(privIps[0]) : '—', privIps.length > 1 ? `+${privIps.length - 1} IP · ${d.ports[0] ? d.ports[0].network : ''}` : d.ports[0] ? d.ports[0].network : null),
      fact('Public IP', pubIps.length ? copyable(pubIps[0]) : h('span', { class: 'muted' }, 'None'), pubIps.length > 1 ? `+${pubIps.length - 1} IP` : exposed.length ? `${exposed.length} rule${exposed.length > 1 ? 's' : ''} open to internet` : null),
      fact('OS / Image', v.os || '—', v.image || null)));

  const banners = [
    v.status === 'VERIFY_RESIZE' ? h('div', { class: 'vx-banner warn' },
      h('span', {}, h('b', {}, 'Resize finished — confirmation needed.'), ` The instance is running on ${v.flavor ? v.flavor.name : 'the new flavor'}. Confirm if it works as expected, otherwise revert (it is confirmed automatically later if you do nothing).`),
      h('span', { class: 'vx-banner-actions' },
        btn('Revert', () => vmAction(v, 'revert-resize')),
        btn('Confirm resize', () => vmAction(v, 'confirm-resize'), { kind: 'primary' }))) : null,
    isBusy(v) ? h('div', { class: 'vx-banner busy' }, h('span', { class: 'spin' }), h('span', {}, `${statusOf(v)[0]}${v.taskState ? ` (${v.taskState.replace(/_/g, ' ')})` : ''} — this page refreshes every 3 seconds`)) : null,
    v.fault ? h('div', { class: 'vx-banner fail' }, h('span', {}, h('b', {}, 'Last error: '), v.fault)) : null,
    v.locked ? h('div', { class: 'vx-banner warn' }, h('span', {}, 'This instance is locked — it cannot be edited, stopped / started or deleted until it is unlocked', v.lockedReason ? ` (${v.lockedReason})` : ''),
      h('span', { class: 'vx-banner-actions' }, btn('Unlock', () => vmAction(v, 'unlock')))) : null,
    ...(d.warnings || []).map((w) => h('div', { class: 'vx-banner warn' }, `Some data could not be loaded: ${w}`)),
  ].filter(Boolean);

  // ---------- แท็บ
  const counts = partial ? {} : {
    network: d.ports.length, disks: vols.length, meta: userMetaN,
    history: (d.actions || []).length,
  };
  const tabs = h('div', { class: 'vx-tabs', role: 'tablist', 'aria-label': 'VM detail sections' },
    VM_TABS.map(([k, label]) => h('button', {
      type: 'button', role: 'tab', class: `vx-tab ${vmState.tab === k ? 'on' : ''}`.trim(), 'aria-selected': vmState.tab === k ? 'true' : 'false',
      onclick: () => { vmState.tab = k; renderVmDetail(); if (k === 'history') loadVmAudit(); },
    }, label,
    counts[k] != null ? h('span', { class: 'vx-tab-n' }, counts[k]) : null,
    k === 'network' && riskCount ? h('span', { class: 'vx-tab-warn', title: `${riskCount} risky rule${riskCount > 1 ? 's' : ''} open to any IP` }, '!') : null)));

  const panel = partial ? h('section', { class: 'card-plain vx-loading' }, h('span', { class: 'spin' }), ' Loading details...') : {
    overview: () => overviewTab(d, v, a, { pubIps, exposed, vols, diskGb }),
    network: () => networkTab(d, v, a),
    disks: () => disksTab(vols, v),
    meta: () => metaTab(v, a),
    history: () => historyTab(d, v),
  }[vmState.tab]();

  // stale = กำลังแสดงของที่เคยเปิดไว้ ระหว่างรอคำตอบใหม่
  const top = h('div', { class: 'vx-topline' }, back, d.stale ? h('span', { class: 'vx-updating', role: 'status' }, h('span', { class: 'spin' }), 'Updating…') : null);
  box.replaceChildren(top, head, ...banners, tabs, h('div', { class: 'vx-panel', role: 'tabpanel' }, panel));
  if (vmState.tab === 'history') renderVmAuditList();
}

function fact(label, value, sub) {
  return h('div', { class: 'vx-fact' }, h('span', { class: 'vx-fact-k' }, label), h('div', { class: 'vx-fact-v' }, value), sub ? h('small', { class: 'vx-fact-s', title: typeof sub === 'string' ? sub : null }, sub) : null);
}

// ---------- แท็บ: ภาพรวม
function overviewTab(d, v, a, { pubIps, exposed, vols, diskGb }) {
  const info = card('Instance', btn('Edit', () => vmRename(v), { disabled: a.edit, icon: MENU_ICON.edit }),
    kv([
      ['Name', v.name],
      ['Description', v.description],
      ['Server ID', copyable(v.id, 'server id')],
      ['Image', v.image ? h('span', {}, v.image, v.imageId ? h('small', { class: 'vx-dim' }, ` · ${v.imageId.slice(0, 8)}`) : null) : null],
      ['OS', v.os],
      ['Key pair', v.keyName],
      ['Availability zone', v.az],
      ['Config drive', v.configDrive ? 'Enabled' : 'Disabled'],
      v.tags && v.tags.length ? ['Tags', h('span', { class: 'vx-chipline' }, v.tags.map((t) => h('span', { class: 'vx-sg' }, t)))] : null,
    ]));
  const times = card('Timeline', null, kv([
    ['Created', whenCell(v.created)],
    ['Launched', whenCell(v.launchedAt)],
    ['Last updated', whenCell(v.updated)],
    v.status === 'ACTIVE' && since(v.launchedAt) ? ['Uptime', `about ${since(v.launchedAt)}`] : null,
  ]));
  const f = v.flavor || {};
  // Machine Type — ค่าจาก extra_specs ของ flavor (เหมือนหน้า Nipa Cloud portal)
  const ms = f.specs || {};
  const cap = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : null);
  const spec = card('Machine Type', btn('Resize', () => vmResize(v), { disabled: a.resize, icon: VM_ICON.resize }),
    kv([
      ['Purpose', ms.purpose ? ms.purpose.replace(/-/g, ' ') : null],
      ['Name', f.name],
    ]),
    h('div', { class: 'vx-mt-grid' },
      kv([
        ['CPU Allocation', cap(ms.cpuPolicy)],
        ['vCPUs', f.vcpus],
        ['RAM', f.ram != null ? gb(f.ram) : null],
        ['Physical Processor', ms.processor],
        f.ephemeral ? ['Ephemeral', `${f.ephemeral} GB`] : null,
        f.swap ? ['Swap', gb(f.swap)] : null,
      ]),
      kv([
        ['Inbound Bandwidth', bandwidth(ms.inboundKBps)],
        ['Outbound Bandwidth', bandwidth(ms.outboundKBps)],
        ['Processor Architecture', ms.arch],
        // ปัดลงเป็นจำนวนเต็มแบบเดียวกับ Nipa portal (2.3 -> 2 GHz) — ค่าจริงดูได้จาก tooltip
        ['Clock Speed', ms.clockGhz != null ? h('span', { title: `${ms.clockGhz} GHz (nc:clock_speed)` }, `${Math.floor(ms.clockGhz)} GHz`) : null],
      ])));

  // การเข้าถึงจากภายนอก: public IP + rule ขาเข้าที่เปิดให้ทุก IP + คำสั่งเชื่อมต่อ
  const ip = pubIps[0];
  const ssh = exposed.some((r) => coversPort(r, 22));
  const rdp = exposed.some((r) => coversPort(r, 3389));
  const hints = ip ? [
    ssh ? h('div', { class: 'vx-hint-cmd' }, h('span', {}, 'SSH'), copyable(`ssh ${guessUser(v)}@${ip}`, 'ssh command')) : null,
    rdp ? h('div', { class: 'vx-hint-cmd' }, h('span', {}, 'RDP'), copyable(`mstsc /v:${ip}`, 'RDP command')) : null,
  ].filter(Boolean) : [];
  const access = card('External Access', h('button', { type: 'button', class: 'text-btn', onclick: () => { vmState.tab = 'network'; renderVmDetail(); } }, 'View ports & rules →'),
    pubIps.length
      ? h('div', { class: 'vx-chipline' }, pubIps.map((x) => h('span', { class: 'vx-ipchip pub' }, x, copyBtn(x, x))))
      : h('p', { class: 'muted vx-note' }, 'No public IP — reachable from the private network only'),
    exposed.length
      ? h('div', { class: 'vx-exposed' },
        h('span', { class: 'vx-subhead' }, `Open to any IP (${exposed.length})`),
        h('div', { class: 'vx-chipline' }, exposed.map((r) => h('span', {
          class: `vx-port ${r.warnings.length ? 'risk' : ''}`.trim(), title: [`group ${r.group}`, ...r.warnings].join('\n'),
        }, portText(r)))))
      : h('p', { class: 'muted vx-note' }, 'No inbound rule open to any IP'),
    hints.length ? h('div', { class: 'vx-hints' }, hints, h('small', { class: 'vx-dim' }, ssh ? `SSH user is guessed from the image (${guessUser(v)}) and may differ` : '')) : null);

  return h('div', { class: 'vx-grid' },
    h('div', { class: 'vx-col' }, info, times),
    h('div', { class: 'vx-col' }, spec, access));
}

// ---------- แท็บ: เครือข่าย & Security groups (รวมกัน — security group ผูกกับ port จึงจัดการราย port)
// ตาราง rule ของ group (ใช้ในการ์ดที่กางออก) — rule เสี่ยงเป็นแถวสีส้ม + ⚠ (ชี้เพื่อดูคำเตือน)
// pick = { groupId, disabled } → มีช่องติ๊กเลือก rule ที่จะลบ
function ruleTableEl(rules, inbound, pick = null) {
  return h('table', { class: 'vx-mini vx-rules' },
    h('thead', {}, h('tr', {}, pick ? h('th', { class: 'vx-pick' }) : null, h('th', {}, 'Protocol / Port'), h('th', {}, inbound ? 'Source' : 'Destination'))),
    h('tbody', {}, rules.map((r) => h('tr', { class: `${r.warnings.length ? 'risk' : ''}${sgPick.has(r.id) ? ' picked' : ''}`.trim(), title: r.warnings.join('\n') || null },
      pick ? h('td', { class: 'vx-pick' }, h('input', {
        type: 'checkbox', 'aria-label': 'Select this rule to remove', checked: sgPick.has(r.id) || null, disabled: pick.disabled ? true : null,
        onchange: (e) => { if (e.target.checked) sgPick.set(r.id, pick.groupId); else sgPick.delete(r.id); renderVmDetail(); },
      })) : null,
      h('td', { class: 'mono' }, portText(r), r.warnings.length ? h('span', { class: 'vx-risk-ic', 'aria-label': r.warnings.join(' ') }, ' ⚠') : null),
      h('td', {}, r.remoteGroupId ? h('span', {}, 'group ', h('b', {}, r.remoteGroupName)) : vxAnyRemote(r) ? h('span', { class: 'vx-any' }, `Any IP (${r.ethertype})`) : h('span', { class: 'mono' }, r.remote))))));
}

const short = (id) => (id ? `${id.slice(0, 8)}…` : '—');
// แสดง ID แบบย่อ แต่ปุ่มคัดลอกได้ค่าเต็ม
const copyShort = (id, label, text = short(id)) => h('span', { class: 'vx-copyable', title: id }, h('span', { class: 'mono vx-link' }, text), copyBtn(id, label));
// สถานะ "กาง" ของแต่ละ port / การ์ด group — เก็บไว้ข้ามการ render (poll)
const netUi = { open: new Set(), rules: new Set(), forId: null };

// ---------- แก้ rule ของ security group จากหน้านี้ (หน้าต่างเดียวกับหน้า Security Groups — ตรวจ plan ก่อนยืนยัน)
const sgPick = new Map(); // ruleId -> groupId ที่ติ๊กไว้จะลบ
let shareLoading = false;

/** เครื่องอื่นใน project ที่ใช้ group นี้ด้วย · null = กำลังโหลดรายชื่อเครื่อง */
function vmsUsingGroup(groupId, selfId) {
  const list = vmState.list;
  if (!list) {
    if (!shareLoading && vmState.pid) {
      shareLoading = true;
      const pid = vmState.pid;
      // ใช้แค่ว่าเครื่องไหนผูก group ไหน — ไม่ต้องรอ volume · เก็บเป็นรายชื่อเครื่องไปเลย กลับหน้า All instances จะขึ้นทันที
      nipa('GET', listUrl(pid, true))
        .then((d) => { if (pid === vmState.pid && !vmState.list) { applyVmList(d); if (vmState.id) renderVmDetail(); } }, () => { /* ไม่รู้ก็แสดงคำเตือนแบบทั่วไป */ })
        .finally(() => { shareLoading = false; });
    }
    return null;
  }
  return list.filter((x) => x.id !== selfId && (x.securityGroups || []).some((g) => g.id === groupId));
}

function vmEditRules(mode, ids, g, others) {
  const hint = { [g.id]: { name: g.name, servers: others ? others.length + 1 : 0 } };
  editGroupRules(vmState.pid, mode, ids, (applied) => {
    if (!applied) return;
    sgPick.clear();
    loadVmDetail({ quiet: true });
  }, hint);
}

// ข้อมูลประกอบของหน้าต่างแก้ไข (ชื่อ security group / flavor / floating IP ว่าง) — ใช้ซ้ำได้ช่วงสั้น ๆ เก็บต่อ project
// คำขอที่ยังไม่เสร็จใช้ร่วมกัน: โหลดรอไว้ล่วงหน้าแล้วกดปุ่มตามทีหลัง ไม่ยิงซ้ำ
const memo = new Map(); // key -> { pid, at, value, promise }
function remember(key, ttl, load) {
  const pid = vmState.pid;
  const e = memo.get(key);
  if (e && e.pid === pid) {
    if (e.promise) return e.promise;
    if (Date.now() - e.at < ttl) return Promise.resolve(e.value);
  }
  const n = { pid, at: 0, value: null, promise: null };
  n.promise = load(pid).then(
    (value) => { if (memo.get(key) === n) Object.assign(n, { at: Date.now(), value, promise: null }); return value; },
    (err) => { if (memo.get(key) === n) memo.delete(key); throw err; });
  memo.set(key, n);
  return n.promise;
}
const forget = (key) => memo.delete(key);
const optionsUrl = (pid, only) => `/${encodeURIComponent(pid)}/vms/options${only ? `?only=${only}` : ''}`;

// ชื่อ security group ทั้ง project (หน้าต่าง Attach) — endpoint เบา เรียก Neutron ครั้งเดียว · เก็บไว้ 2 นาที
const loadSgNames = () => remember('sg', 2 * 60 * 1000, (pid) => nipa('GET', `/${encodeURIComponent(pid)}/vms/security-groups`).then((d) => d.securityGroups, (e) => {
  // server รุ่นก่อน (ยังไม่ได้เปิดโปรแกรมใหม่) ไม่มี endpoint นี้ — ใช้ตัวเลือกชุดใหญ่แทน (ช้ากว่าแต่ได้ข้อมูลเดียวกัน)
  if (e.status === 400 || e.status === 404) return nipa('GET', optionsUrl(pid)).then((o) => o.securityGroups);
  throw e;
}));
// flavor ที่ resize ไปได้ (หน้าต่าง Resize) — เปลี่ยนน้อยมาก เก็บไว้ 5 นาที
const loadFlavors = () => remember('flavors', 5 * 60 * 1000, (pid) => nipa('GET', optionsUrl(pid, 'flavors')).then((o) => o.flavors || []));
// floating IP ว่าง + pool ที่ขอ IP ใหม่ได้ (หน้าต่าง Attach Public IP) — เปลี่ยนบ่อย เก็บแค่ 20 วินาที (server ตรวจซ้ำตอนผูกอยู่แล้ว)
const loadFipOptions = () => remember('fip', 20 * 1000, (pid) => nipa('GET', optionsUrl(pid, 'fip'))
  .then((o) => ({ freeFloatingIps: o.freeFloatingIps || [], externalNetworks: o.externalNetworks || [] })));
// เมาส์ชี้ / โฟกัสที่ปุ่ม Attach Public IP = น่าจะกด — โหลดรอไว้ หน้าต่างจะเปิดได้ทันที
const warmFip = () => { loadFipOptions().catch(() => { /* กดปุ่มแล้วค่อยแจ้ง error */ }); };

// ข้อมูลที่หน้าต่างต้องมีก่อนเปิด — ปกติมีอยู่แล้วจากการโหลดล่วงหน้า · ยังไม่มาใน 150ms แจ้งว่ากำลังโหลด (ไม่ให้ดูเหมือนปุ่มไม่ทำงาน)
// กดซ้ำระหว่างรอไม่เปิดหน้าต่างซ้อน · คืน null = โหลดไม่ได้ (แจ้งแล้ว) หรือกำลังรออยู่
let dialogWait = false;
async function dialogData(label, load) {
  if (dialogWait) return null;
  dialogWait = true;
  const timer = setTimeout(() => toast(`Loading ${label}...`), 150);
  try {
    return await load();
  } catch (e) {
    toast(`Could not load ${label}: ${e.message}`);
    return null;
  } finally {
    clearTimeout(timer);
    dialogWait = false;
  }
}

function sharedNote(others) {
  if (others === null) return h('p', { class: 'vx-share muted' }, 'Checking which other instances use this group…');
  if (!others.length) return h('p', { class: 'vx-share muted' }, 'Only this instance uses this group — rule changes affect this instance only.');
  const names = others.slice(0, 5).map((o) => o.name).join(', ') + (others.length > 5 ? ` +${others.length - 5} more` : '');
  return callout('warn', `Shared group — also attached to ${others.length} other instance${others.length > 1 ? 's' : ''} (${names}). Adding or removing a rule here changes it for all of them.`);
}

function networkTab(d, v, a) {
  if (!d.ports.length) return card('Instance Port(s)', null, h('p', { class: 'muted' }, 'No port found for this instance'));
  if (netUi.forId !== v.id) {
    // เปิดหน้าเครื่องใหม่: กางทุก port ถ้ามีไม่เกิน 2
    Object.assign(netUi, { forId: v.id, open: new Set(d.ports.length <= 2 ? d.ports.map((p) => p.id) : []), rules: new Set() });
  }
  const groupsById = new Map((d.groups || []).map((g) => [g.id, g]));
  const rerender = () => renderVmDetail();
  loadSgNames().catch(() => { /* กดปุ่ม Attach แล้วค่อยแจ้ง error */ });
  const stack = (items, fn) => (items.length ? h('span', { class: 'vx-stackcell' }, items.map(fn)) : h('span', { class: 'muted' }, '—'));

  const rows = d.ports.flatMap((pt) => {
    const open = netUi.open.has(pt.id);
    const toggle = () => { if (open) netUi.open.delete(pt.id); else netUi.open.add(pt.id); rerender(); };
    const main = h('tr', { class: `vx-port-row ${open ? 'open' : ''}`.trim(), onclick: (e) => { if (!e.target.closest('button, a')) toggle(); } },
      h('td', {}, copyShort(pt.id, 'port id')),
      h('td', {}, stack(pt.ips, (ip) => copyable(ip))),
      h('td', {}, h('b', {}, pt.network)),
      h('td', {}, stack(pt.floating, (f) => copyShort(f.id, 'public IP id'))),
      h('td', {}, stack(pt.floating, (f) => h('span', { class: 'vx-copyable' }, h('span', { class: 'mono vx-ip-pub' }, f.ip), copyBtn(f.ip, f.ip)))),
      h('td', {}, stack(pt.floating, (f) => h('span', {}, f.network || '—'))),
      h('td', { class: 'mono vx-dim' }, pt.mac || '—'),
      h('td', {}, pt.portSecurity ? h('span', { class: 'pill ok' }, `Enabled · ${pt.securityGroups.length}`) : h('span', { class: 'pill warn' }, 'Disabled')),
      h('td', { class: 'vx-chev-cell' }, h('button', {
        type: 'button', class: 'vx-chev', 'aria-expanded': open ? 'true' : 'false', 'aria-label': open ? 'Hide port details' : 'Show port details', onclick: toggle,
        html: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
      })));
    if (!open) return [main];

    // ---- รายละเอียด port ที่กางออก
    const subnets = pt.fixed.filter((fx) => fx.subnet).map((fx) => `${fx.ip} · ${fx.subnet.cidr}${fx.subnet.gateway ? ` (gw ${fx.subnet.gateway})` : ''}`);
    const attachIp = btn(pt.floating.length ? '+ Attach another Public IP' : '+ Attach Public IP', () => vmFipAttach(v, pt), { disabled: a.edit });
    for (const ev of ['pointerenter', 'focus']) attachIp.addEventListener(ev, warmFip);
    const fipActions = [
      ...pt.floating.map((f) => btn(`Detach Public IP ${f.ip}`, () => vmFipDetach(v, f), { disabled: a.edit })),
      attachIp,
    ];
    const groups = pt.securityGroups.map((g) => groupsById.get(g.id) || { ...g, rules: null });
    const cards = h('div', { class: 'vx-sgcards' },
      h('button', {
        type: 'button', class: `vx-sgcard add${sgAttachPending ? ' loading' : ''}`, disabled: a.edit || !pt.portSecurity || sgAttachPending ? true : null,
        title: !pt.portSecurity ? 'Port security is disabled on this port — security groups cannot be attached' : a.edit || null,
        onclick: () => vmSgAdd(v, pt),
      }, h('span', { class: 'vx-plus' }, '+'), h('span', { class: 'vx-attach-label' }, 'Attach Security Group'), h('span', { class: 'vx-attach-loading' }, h('span', { class: 'spin' }), 'Loading groups…')),
      groups.map((g) => {
        const key = `${pt.id}:${g.id}`;
        const shown = netUi.rules.has(key);
        const inbound = (g.rules || []).filter((r) => r.direction === 'ingress');
        const risk = inbound.filter((r) => r.warnings.length).length;
        return h('div', { class: `vx-sgcard ${shown ? 'on' : ''} ${risk ? 'risk' : ''}`.replace(/\s+/g, ' ').trim() },
          h('button', {
            type: 'button', class: 'vx-sgcard-main', 'aria-expanded': shown ? 'true' : 'false',
            onclick: () => { if (shown) netUi.rules.delete(key); else netUi.rules.add(key); rerender(); },
          },
          h('span', { class: 'vx-sgcard-name' }, g.name),
          h('small', {}, g.rules ? `Inbound: ${inbound.length} rule${inbound.length === 1 ? '' : 's'}${risk ? ` · ⚠ ${risk}` : ''}` : 'Rules unavailable'),
          h('span', { class: 'vx-sgcard-chev', html: '<svg viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>' })),
          h('button', {
            type: 'button', class: 'vx-sgcard-x', title: `Detach ${g.name} from this port`, 'aria-label': `Detach ${g.name} from this port`,
            disabled: Boolean(a.edit), onclick: () => vmSgRemove(v, g, pt),
          }, '×'));
      }));
    // rule ของ group ที่กางไว้ (แสดงใต้แถวการ์ด)
    const ruleBlocks = groups.filter((g) => netUi.rules.has(`${pt.id}:${g.id}`)).map((g) => {
      if (!g.rules) return h('div', { class: 'vx-rulebox' }, h('b', {}, g.name), h('p', { class: 'muted vx-note' }, 'Rules unavailable'));
      const inbound = g.rules.filter((r) => r.direction === 'ingress');
      const outbound = g.rules.filter((r) => r.direction === 'egress');
      const proj = shell.projects.find((x) => x.id === vmState.pid);
      const readOnly = proj && !proj.canWrite ? 'Read-only access to this project' : null;
      const pick = { groupId: g.id, disabled: readOnly };
      const picked = g.rules.filter((r) => sgPick.get(r.id) === g.id);
      const others = vmsUsingGroup(g.id, v.id);
      return h('div', { class: 'vx-rulebox' },
        h('div', { class: 'vx-rulebox-head' },
          h('b', {}, g.name),
          h('div', { class: 'vx-rulebox-actions' },
            picked.length ? btn(`Remove ${picked.length} selected`, () => vmEditRules('remove-ids', picked.map((r) => r.id), g, others), { kind: 'danger', disabled: readOnly }) : null,
            btn('+ Add rule', () => vmEditRules('add', [g.id], g, others), { disabled: readOnly }),
            h('a', { class: 'text-btn', href: projectHref(vmState.pid, 'sg') }, 'Open in Security Groups →'))),
        sharedNote(others),
        // แบ่งครึ่ง: ขาเข้าซ้าย / ขาออกขวา
        h('div', { class: 'vx-rule-cols' },
          h('div', { class: 'vx-rule-col' },
            h('div', { class: 'vx-subhead' }, `Inbound (${inbound.length})`),
            inbound.length ? ruleTableEl(inbound, true, pick) : h('p', { class: 'muted vx-note' }, 'No inbound rules')),
          h('div', { class: 'vx-rule-col' },
            h('div', { class: 'vx-subhead' }, `Outbound (${outbound.length})`),
            outbound.length ? ruleTableEl(outbound, false, pick) : h('p', { class: 'muted vx-note' }, 'No outbound rules — all egress is blocked'))),
        readOnly ? null : h('p', { class: 'vx-share muted' }, 'Tick rules to remove them · every change is reviewed (plan) before it is applied'));
    });

    const detail = h('tr', { class: 'vx-port-detail' }, h('td', { colspan: 9 },
      h('div', { class: 'vx-pd' },
        h('div', { class: 'vx-pd-head' },
          h('div', { class: 'vx-pd-info' },
            h('span', {}, h('span', { class: 'vx-dim' }, 'Port: '), h('b', {}, pt.name || '—')),
            pt.status ? h('span', { class: `pill ${pt.status === 'ACTIVE' ? 'ok' : 'neutral'}` }, pt.status) : null,
            subnets.length ? h('span', { class: 'vx-dim' }, `Subnet: ${subnets.join(' · ')}`) : null),
          h('div', { class: 'vx-pd-actions' }, fipActions)),
        h('div', { class: 'vx-pd-sghead' },
          h('b', {}, `Security groups on this port (${groups.length})`),
          pt.portSecurity ? h('span', { class: 'pill ok' }, 'Port security enabled') : h('span', { class: 'pill warn' }, 'Port security disabled — security groups have no effect'),
          !groups.length && pt.portSecurity ? h('span', { class: 'warn-text' }, 'No security group — all inbound traffic to this port is blocked') : null),
        cards,
        ...ruleBlocks)));
    return [main, detail];
  });

  return card('Instance Port(s)', h('span', { class: 'vx-dim' }, `${d.ports.length} port${d.ports.length > 1 ? 's' : ''} · click a row to view and manage its security groups`),
    h('div', { class: 'vx-table-scroll' }, h('table', { class: 'vx-mini vx-ports-table' },
      h('thead', {}, h('tr', {}, ['Port ID', 'Private IP', 'VPC Network', 'Public IP ID', 'Public IP', 'Public Network', 'MAC Address', 'Security Groups', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, rows))));
}

// ---------- แท็บ: ดิสก์
function disksTab(vols, v) {
  if (vmState.detail.volumes === null) return card('Volumes', null, h('p', { class: 'muted' }, 'Could not load volumes'));
  if (!vols.length) return card('Volumes', null, h('p', { class: 'muted' }, v.flavor && v.flavor.disk ? `No volume attached — uses a ${v.flavor.disk} GB local disk` : 'No volume attached'));
  const total = vols.reduce((n, x) => n + (x.size || 0), 0);
  return card(`Volumes · ${total.toLocaleString()} GB total`, null,
    h('div', { class: 'vx-table-scroll' }, h('table', { class: 'vx-mini vx-vols' },
      h('thead', {}, h('tr', {}, ['Name', 'Size', 'Type', 'Device', 'Status', 'Encrypted', 'Delete on termination', 'Created', 'Volume ID'].map((t) => h('th', {}, t)))),
      h('tbody', {}, vols.map((x) => h('tr', {},
        h('td', {}, h('b', {}, x.name || '—'), x.bootable ? h('span', { class: 'pill neutral' }, 'boot') : null),
        h('td', {}, x.size != null ? `${x.size} GB` : '—'),
        h('td', {}, x.type || '—'),
        h('td', { class: 'mono' }, x.device || '—'),
        h('td', {}, x.status || '—'),
        h('td', {}, x.encrypted == null ? '—' : x.encrypted ? 'Yes' : 'No'),
        h('td', {}, x.deleteOnTermination == null ? '—' : x.deleteOnTermination ? h('span', { class: 'warn-text' }, 'Yes') : 'No'),
        h('td', {}, fullTime(x.created) || '—'),
        h('td', {}, copyShort(x.id, 'volume id'))))))),
    h('p', { class: 'hint' }, 'Volumes with "Delete on termination = Yes" are deleted together with the instance'));
}

// ---------- แท็บ: metadata
function metaTab(v, a) {
  const meta = Object.entries(v.metadata || {}).sort(([x], [y]) => x.localeCompare(y));
  const userMeta = meta.filter(([k]) => !SYSTEM_META.test(k));
  const sysMeta = meta.filter(([k]) => SYSTEM_META.test(k));
  const metaRow = ([k, val], sys) => h('tr', { class: sys ? 'sys' : '' },
    h('td', { class: 'mono' }, k),
    h('td', { class: 'mono vx-meta-v' }, val),
    h('td', { class: 'vx-meta-act' }, sys ? h('span', { class: 'vx-lock', title: 'Nipa Cloud system metadata — read-only here', html: VM_ICON.lock }) : [
      h('button', { type: 'button', class: 'text-btn', disabled: Boolean(a.edit), onclick: () => vmMetaEdit(v, k, val) }, 'Edit'),
      h('button', { type: 'button', class: 'text-btn danger-link', disabled: Boolean(a.edit), onclick: () => vmMetaDelete(v, k) }, 'Delete')]));
  return h('div', { class: 'vx-stack' },
    card(`Custom Metadata (${userMeta.length})`, btn('+ Add', () => vmMetaEdit(v), { disabled: a.edit }),
      userMeta.length ? h('table', { class: 'vx-mini vx-meta' }, h('thead', {}, h('tr', {}, h('th', {}, 'Key'), h('th', {}, 'Value'), h('th', {}))), h('tbody', {}, userMeta.map((m) => metaRow(m, false))))
        : h('p', { class: 'muted vx-note' }, 'None yet — use it for team info such as owner, env or ticket')),
    sysMeta.length ? card(`Nipa Cloud System Metadata (${sysMeta.length}) · read-only`, null,
      h('table', { class: 'vx-mini vx-meta' }, h('tbody', {}, sysMeta.map((m) => metaRow(m, true))))) : null);
}

// ---------- แท็บ: ประวัติ
function historyTab(d, v) {
  const nova = d.actions === null ? h('p', { class: 'muted' }, 'Could not load Nova history')
    : d.actions.length ? h('div', { class: 'vx-table-scroll' }, h('table', { class: 'vx-mini vx-hist' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Action'), h('th', {}, 'User'), h('th', {}, 'Request ID'))),
      h('tbody', {}, d.actions.map((x) => h('tr', { class: x.message ? 'risk' : '' },
        h('td', {}, whenCell(x.start)),
        h('td', {}, h('b', { class: 'vx-act' }, x.action.replace(/_/g, ' ')), x.message ? h('div', { class: 'vx-risk' }, x.message) : null),
        h('td', {}, x.user ? h('span', { class: 'mono', title: x.user }, x.user === v.userId ? 'Instance owner' : x.user.slice(0, 8)) : '—'),
        h('td', {}, x.requestId ? copyShort(x.requestId, 'request id', short(x.requestId.replace(/^req-/, ''))) : '—'))))))
      : h('p', { class: 'muted' }, 'No Nova history');
  return h('div', { class: 'vx-stack' },
    card('Nova Actions (latest 20)', null, nova),
    card('Changes via this console', null, h('ul', { class: 'audit', id: 'vmAudit' }, h('li', { class: 'audit-empty' }, 'Loading...'))));
}

function renderVmAuditList() {
  const ul = $('#vmAudit');
  if (ul && vmState.audit) renderAudit(ul, vmState.audit, { lang: 'en' });
}


// ------------------------------------------------------------ คำสั่ง
// dialog ที่เปิดได้ทั้งจากหน้ารายการ (ไทย) และหน้า detail (อังกฤษ) ใช้ tr() — ที่เปิดได้จาก detail อย่างเดียวเป็นภาษาอังกฤษ
const CONFIRM = {
  stop: (v) => (tr(
    { title: `ปิดเครื่อง ${v.name}?`, body: [h('p', {}, 'บริการทุกอย่างบนเครื่องจะหยุด จนกว่าจะเปิดเครื่องอีกครั้ง')], ok: 'ปิดเครื่อง', danger: true },
    { title: `Stop ${v.name}?`, body: [h('p', {}, 'All services on this instance stop until it is started again.')], ok: 'Stop', danger: true })),
  reboot: (v, x) => (x.type === 'HARD'
    ? { title: `Hard reboot ${v.name}?`, body: [callout('warn', 'Power-cycles the instance immediately — unsaved data may be lost. Use only when it is unresponsive.')], ok: 'Hard reboot', danger: true }
    : tr(
      { title: `รีบูต ${v.name}?`, body: [h('p', {}, 'สั่งให้ระบบปฏิบัติการรีสตาร์ต — บริการจะหยุดชั่วคราว')], ok: 'รีบูต' },
      { title: `Reboot ${v.name}?`, body: [h('p', {}, 'Asks the operating system to restart — services stop briefly.')], ok: 'Reboot' })),
  shelve: (v) => ({ title: `Shelve ${v.name}?`, body: [h('p', {}, 'The instance is stopped and moved off its host (disk data and IPs are kept). Unshelving takes longer than a normal start.'), h('p', { class: 'hint' }, 'Billing while shelved follows Nipa Cloud terms.')], ok: 'Shelve' }),
  lock: (v) => ({ title: `Lock ${v.name}?`, body: [h('p', {}, 'Prevents accidental stop / start, edits or deletion until it is unlocked.')], ok: 'Lock' }),
  'confirm-resize': (v) => ({ title: 'Confirm the new size?', body: [h('p', {}, `${v.name} keeps ${v.flavor ? v.flavor.name : 'the new flavor'} permanently — this cannot be reverted afterwards.`)], ok: 'Confirm' }),
  'revert-resize': (v) => ({ title: 'Revert the resize?', body: [h('p', {}, `${v.name} goes back to its previous flavor and reboots again.`)], ok: 'Revert', danger: true }),
};

async function vmAction(v, op, extra = {}, { confirm = true } = {}) {
  const c = confirm && CONFIRM[op] && CONFIRM[op](v, extra);
  if (c && !(await ask({ cancel: tr('ยกเลิก', 'Cancel'), ...c }))) return null;
  const { pid } = vmState;
  toast(tr('กำลังส่งคำสั่ง...', 'Sending request...'));
  try {
    const r = await nipa('POST', `/${encodeURIComponent(pid)}/vms/${encodeURIComponent(v.id)}/action`, { op, ...extra });
    toast(tr(`ส่งคำสั่งแล้ว: ${r.text}`, `${r.text} — request sent`));
    afterChange();
    return r;
  } catch (e) {
    await ask({ cancel: tr('ยกเลิก', 'Cancel'), title: tr('ทำรายการไม่สำเร็จ', 'Request failed'), body: [callout('fail', e.message)], ok: tr('ปิด', 'Close') });
    afterChange();
    return null;
  }
}

// โหลดข้อมูลใหม่ (Nova เปลี่ยนสถานะช้ากว่าการตอบรับคำสั่งเล็กน้อย — ตรวจซ้ำอีกรอบ: หน้าเครื่องดูแค่สถานะ ถ้าเปลี่ยนค่อยโหลดเต็ม)
function afterChange() {
  vmState.pollCount = 0;
  if (vmState.id) { loadVmDetail({ quiet: true }); schedulePoll(loadVmDetail, 2000, { light: true }); } else { loadVmList({ quiet: true }); schedulePoll(loadVmList, 3000); }
}

export async function vmConsole(v) {
  // เปิดแท็บก่อนรอผล — กันเบราว์เซอร์บล็อก popup
  const w = window.open('about:blank', '_blank');
  const r = await vmAction(v, 'console', {}, { confirm: false });
  if (r && r.url) {
    if (w) { w.opener = null; w.location.href = r.url; } else { toast(tr('เบราว์เซอร์บล็อกหน้าต่างใหม่ — คัดลอกลิงก์แล้ว', 'Pop-up blocked — console link copied')); copyText(r.url); }
  } else if (w) w.close();
}

async function vmRename(v) {
  const name = h('input', { type: 'text', value: v.name, maxlength: 255, spellcheck: 'false', autocomplete: 'off' });
  const desc = h('textarea', { class: 'vx-textarea', rows: 3, maxlength: 255, placeholder: 'e.g. what it is for / who owns it' }, v.description || '');
  const ok = await ask({ cancel: 'Cancel',
    title: `Edit ${v.name}`,
    body: [
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'Instance name'), name),
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'Description ', h('em', {}, 'optional')), desc),
      h('p', { class: 'hint' }, 'Renames the instance in Nipa Cloud only — the hostname inside the machine does not change.'),
    ],
    ok: 'Save',
    focus: name,
  });
  if (!ok) return;
  const n = name.value.trim();
  if (!n) { toast('Name cannot be empty'); return; }
  if (n === v.name && desc.value.trim() === (v.description || '')) { toast('Nothing changed'); return; }
  vmAction(v, 'rename', { name: n, description: desc.value.trim() }, { confirm: false });
}

async function vmResize(v) {
  const flavors = await dialogData('flavors', loadFlavors);
  if (!flavors) return;
  const cur = v.flavor || {};
  let picked = null;
  const search = h('input', { type: 'search', placeholder: 'Search, e.g. 4 vCPU, 16GB or a flavor name', spellcheck: 'false', autocomplete: 'off' });
  const list = h('div', { class: 'vx-flavors', role: 'listbox' });
  const info = h('p', { class: 'hint' });
  const draw = () => {
    const q = search.value.toLowerCase().replace(/\s+/g, ' ').trim();
    const terms = q.split(' ').filter(Boolean);
    const match = (f) => terms.every((t) => {
      const m = t.match(/^(\d+)(vcpu|cpu|c)?$/);
      const g = t.match(/^(\d+)(g|gb)$/);
      if (g) return f.ram === Number(g[1]) * 1024;
      if (m && m[2]) return f.vcpus === Number(m[1]);
      return f.name.toLowerCase().includes(t) || (m && (f.vcpus === Number(m[1]) || f.ram === Number(m[1]) * 1024));
    });
    const all = flavors.filter((f) => f.name !== cur.name && match(f));
    info.textContent = `${all.length} flavor${all.length === 1 ? '' : 's'}${all.length > 80 ? ' — showing the first 80, type to narrow down' : ''}`;
    list.replaceChildren(...all.slice(0, 80).map((f) => h('label', { class: `vx-flavor ${picked === f.id ? 'on' : ''}`.trim() },
      h('input', { type: 'radio', name: 'flavor', value: f.id, checked: picked === f.id, onchange: () => { picked = f.id; draw(); } }),
      h('b', {}, `${f.vcpus} vCPU · ${gb(f.ram)}`),
      h('span', { class: 'vx-flavor-name' }, f.name),
      h('span', { class: 'vx-flavor-disk' }, f.disk ? `${f.disk} GB disk` : 'Volume-backed disk'),
      f.vcpus < (cur.vcpus || 0) || f.ram < (cur.ram || 0) ? h('span', { class: 'pill warn' }, 'Smaller') : null)));
  };
  search.addEventListener('input', draw);
  draw();
  const ok = await ask({ cancel: 'Cancel',
    title: `Resize ${v.name}`,
    body: [
      h('div', { class: 'vx-cur' }, 'Current: ', h('b', {}, specText(cur)), ` (${cur.name || '—'})`),
      search, list, info,
      callout('warn', 'The instance is stopped and started during the resize — afterwards you must Confirm (or Revert) on this page. Billing follows the new flavor.'),
    ],
    ok: 'Next',
    wide: true,
    focus: search,
  });
  if (!ok) return;
  const f = flavors.find((x) => x.id === picked);
  if (!f) { toast('No flavor selected'); return; }
  const go = await ask({ cancel: 'Cancel',
    title: `Resize ${v.name}?`,
    body: [h('dl', { class: 'summary' },
      h('dt', {}, 'From'), h('dd', {}, `${specText(cur)} (${cur.name || '—'})`),
      h('dt', {}, 'To'), h('dd', {}, `${specText(f)} (${f.name})`)),
    f.disk && cur.disk && f.disk < cur.disk ? callout('fail', 'The new flavor has a smaller disk — Nova will reject the resize.') : null,
    callout('warn', 'The instance reboots during the resize.')],
    ok: 'Resize',
    danger: true,
  });
  if (go) vmAction(v, 'resize', { flavorId: f.id }, { confirm: false });
}

// ใส่ security group ให้ port เดียว (เรียกจากการ์ดของ port ในแท็บ Network & Security Groups) — เลือกได้หลาย group
// กำลังรอรายชื่อ group ของปุ่ม Attach — หน้าถูกวาดใหม่ทุก 2 วินาที (poll) ปุ่มที่วาดใหม่ต้องยังแสดงว่ากำลังโหลดและกดซ้ำไม่ได้
let sgAttachPending = false;

async function vmSgAdd(v, port) {
  if (sgAttachPending) return;
  let list;
  sgAttachPending = true;
  renderVmDetail();
  try {
    list = await loadSgNames();
  } catch (e) {
    toast(`Could not load security groups: ${e.message}`);
    return;
  } finally {
    sgAttachPending = false;
    renderVmDetail();
  }
  const attached = new Set(port.securityGroups.map((g) => g.id));
  const free = list.filter((g) => !attached.has(g.id));
  if (!free.length) { toast('This port already has every security group in the project'); return; }

  const chosen = new Set();
  const count = h('span', { class: 'vx-gp-count' }, 'None selected');
  const search = h('input', { type: 'search', placeholder: `Search groups (${free.length})`, spellcheck: 'false', autocomplete: 'off' });
  const rows = free.map((g) => {
    const input = h('input', { type: 'checkbox', value: g.id });
    const row = h('label', { class: 'vx-gp-row' }, input, h('span', { class: 'vx-gp-name' }, g.name));
    input.addEventListener('change', () => {
      if (input.checked) chosen.add(g.id); else chosen.delete(g.id);
      row.classList.toggle('on', input.checked);
      count.textContent = chosen.size ? `${chosen.size} selected` : 'None selected';
    });
    return { g, row };
  });
  const empty = h('p', { class: 'muted vx-note', hidden: true }, 'No group matches your search');
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    let shown = 0;
    for (const r of rows) { const hit = !q || r.g.name.toLowerCase().includes(q); r.row.hidden = !hit; shown += hit; }
    empty.hidden = shown > 0;
  });

  const ok = await ask({
    cancel: 'Cancel',
    title: `Attach security groups to ${port.ips.join(', ') || port.id.slice(0, 8)}`,
    body: [
      h('div', { class: 'field' }, h('span', { class: 'label' }, 'Security groups ', h('em', {}, 'select one or more'), count),
        search, h('div', { class: 'vx-gp-list' }, rows.map((r) => r.row)), empty),
      h('p', { class: 'hint' }, 'Takes effect immediately — existing groups on the port are kept.'),
    ],
    ok: 'Attach',
    focus: search,
  });
  if (!ok) return;
  if (!chosen.size) { toast('No security group selected'); return; }
  vmAction(v, 'sg-add', { groupIds: [...chosen], portIds: [port.id] }, { confirm: false });
}

async function vmSgRemove(v, g, port) {
  const ok = await ask({
    cancel: 'Cancel',
    title: `Detach ${g.name} from ${port.ips.join(', ') || port.id.slice(0, 8)}?`,
    body: [
      h('p', {}, 'Takes effect immediately — traffic this group allowed is blocked unless another group allows it.'),
      // group สุดท้ายของ port — เอาออกแล้ว traffic ขาเข้าของ IP นั้นถูกบล็อกทั้งหมด
      port.securityGroups.length === 1 ? callout('warn', 'This is the last security group on this port — all inbound traffic to it will be blocked.') : null,
    ],
    ok: 'Detach',
    danger: true,
  });
  if (ok) vmAction(v, 'sg-remove', { groupIds: [g.id], portIds: [port.id] }, { confirm: false });
}

// ผูก public IP กับ port ที่กดมา: ใช้ IP ว่างใน project หรือขอใหม่จาก pool
async function vmFipAttach(v, port) {
  const o = await dialogData('public IPs', loadFipOptions);
  if (!o) return;
  let mode = o.freeFloatingIps.length ? 'existing' : 'new';
  const fipSel = h('select', {}, o.freeFloatingIps.map((f) => h('option', { value: f.id }, `${f.ip} · ${f.network}`)));
  const netSel = h('select', {}, o.externalNetworks.map((n) => h('option', { value: n.id }, n.name)));
  const radio = (val, label, disabled) => h('label', { class: 'vx-radio' }, h('input', { type: 'radio', name: 'fipmode', value: val, checked: mode === val, disabled, onchange: () => { mode = val; } }), label);
  const ok = await ask({
    cancel: 'Cancel',
    title: `Attach a public IP to ${port.ips.join(', ') || v.name}`,
    body: [
      radio('existing', `Use an unassigned IP in this project (${o.freeFloatingIps.length})`, !o.freeFloatingIps.length),
      o.freeFloatingIps.length ? fipSel : null,
      radio('new', 'Allocate a new IP from a pool', !o.externalNetworks.length),
      netSel,
      h('p', { class: 'hint' }, 'A new IP is billed separately and stays in the project even after it is detached.'),
    ],
    ok: 'Attach IP',
  });
  if (!ok) return;
  const sent = mode === 'existing'
    ? vmAction(v, 'fip-associate', { floatingIpId: fipSel.value, portId: port.id }, { confirm: false })
    : vmAction(v, 'fip-allocate', { networkId: netSel.value, portId: port.id }, { confirm: false });
  sent.then(() => forget('fip')); // รายการ IP ว่างเปลี่ยนแล้ว — ครั้งหน้าโหลดใหม่
}

async function vmFipDetach(v, f) {
  const ok = await ask({ cancel: 'Cancel',
    title: `Detach ${f.ip} from ${v.name}?`,
    body: [h('p', {}, 'The instance is no longer reachable through this IP. The IP stays in the project (still billed) and can be attached to another instance.')],
    ok: 'Detach IP',
    danger: true,
  });
  if (ok) vmAction(v, 'fip-disassociate', { floatingIpId: f.id }, { confirm: false }).then(() => forget('fip'));
}

async function vmMetaEdit(v, key = '', value = '') {
  const k = h('input', { type: 'text', value: key, maxlength: 255, spellcheck: 'false', autocomplete: 'off', class: 'mono-input', disabled: Boolean(key) });
  const val = h('input', { type: 'text', value, maxlength: 255, spellcheck: 'false', autocomplete: 'off', class: 'mono-input' });
  const ok = await ask({ cancel: 'Cancel',
    title: key ? `Edit metadata ${key}` : 'Add metadata',
    body: [
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'Key'), k),
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'Value'), val),
      h('p', { class: 'hint' }, 'Keys starting with nc: / hw_ / image_ etc. belong to Nipa Cloud and cannot be edited.'),
    ],
    ok: 'Save',
    focus: key ? val : k,
  });
  if (!ok) return;
  const kk = k.value.trim();
  if (!kk) { toast('Key is required'); return; }
  if (SYSTEM_META.test(kk)) { toast(`${kk} is Nipa Cloud system metadata and cannot be edited`); return; }
  vmAction(v, 'meta-set', { key: kk, value: val.value }, { confirm: false });
}

async function vmMetaDelete(v, key) {
  const ok = await ask({ cancel: 'Cancel', title: `Delete metadata ${key}?`, body: [h('p', {}, `From ${v.name}`)], ok: 'Delete', danger: true });
  if (ok) vmAction(v, 'meta-delete', { key }, { confirm: false });
}

// เปิดได้ทั้งจากหน้ารายการและหน้า detail — ข้อความตามหน้าที่เปิดอยู่
async function vmDelete(v, typed = '') {
  const input = h('input', { type: 'text', value: typed, placeholder: v.name, spellcheck: 'false', autocomplete: 'off', class: 'mono-input' });
  const ok = await ask({ cancel: tr('ยกเลิก', 'Cancel'),
    title: tr(`ลบเครื่อง ${v.name}?`, `Delete ${v.name}?`),
    body: [
      callout('fail', tr('ลบถาวร กู้คืนไม่ได้ — ข้อมูลบนดิสก์ของเครื่องจะหายไป', 'Permanent and cannot be undone — data on the instance disk is lost.')),
      h('ul', { class: 'vx-del-notes' },
        h('li', {}, tr('floating IP ที่ผูกอยู่จะถูกปลด แต่ยังอยู่ใน project (ยังมีค่าบริการ)', 'Attached public IPs are released from the instance but stay in the project (still billed).')),
        h('li', {}, tr('volume ที่ไม่ได้ตั้ง "ลบพร้อมเครื่อง" จะยังอยู่ — ตรวจที่ Nipa Cloud portal', 'Volumes without "Delete on termination" are kept — check them in the Nipa Cloud portal.'))),
      h('label', { class: 'field' }, h('span', { class: 'label' }, tr('พิมพ์ชื่อเครื่อง ', 'Type '), h('b', { class: 'mono' }, v.name), tr(' เพื่อยืนยัน', ' to confirm')), input),
    ],
    ok: tr('ลบเครื่อง', 'Delete instance'),
    danger: true,
    focus: input,
  });
  if (!ok) return;
  if (input.value.trim() !== v.name) { toast(tr('ชื่อเครื่องไม่ตรง — ยังไม่ได้ลบ', 'Name does not match — nothing was deleted')); vmDelete(v, input.value); return; }
  const r = await vmAction(v, 'delete', { confirmName: input.value.trim() }, { confirm: false });
  if (r) detailKept.delete(`${vmState.pid}:${v.id}`);
  if (r && vmState.id === v.id) location.hash = vmUrl(vmState.pid);
}

// ------------------------------------------------------------ events
$('#vmSearch').addEventListener('input', (e) => { vmState.query = e.target.value.trim(); vmState.page = 0; renderVmsTable(); });
$('#vmStatus').addEventListener('change', (e) => { vmState.status = e.target.value; vmState.page = 0; renderVmsTable(); });
$('#vmRefresh').addEventListener('click', () => loadVmList());
$$('#vmHead [data-sort]').forEach((th) => th.addEventListener('click', () => {
  const k = th.dataset.sort;
  vmState.dir = vmState.sort === k ? -vmState.dir : 1;
  vmState.sort = k;
  vmState.page = 0;
  renderVmsTable();
}));
