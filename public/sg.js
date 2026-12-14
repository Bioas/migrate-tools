/* Security Groups — Nipa Cloud API
 * ES module — helper มาจาก core.js (ดู import ด้านล่าง), shell.js เรียก sgOpen
 */
import { $, $$, ask, callout, choose, copyBtn, fmtTime, h, icon, nipa, renderAudit, setBusy, shell, toast } from './core.js';
import { disconnectProject, projectLost } from './shell.js';

// ------------------------------------------------------------ state + api
export const sg = {
  projects: [],
  active: null,
  groups: [],
  byId: new Map(),
  servers: [], // [{ id, name, status, ports:[{ id, ips, securityGroups, portSecurity }] }]
  usageKnown: true,
  loadedAt: 0,
  loading: false,
  selected: new Set(),
  expanded: new Set(),
  pickedRules: new Map(), // ruleId -> groupId (สำหรับลบตาม rule ที่ติ๊ก)
  query: '',
  page: 0,
};
const SG_PAGE_SIZE = 20;


const activeProject = () => sg.projects.find((p) => p.id === sg.active) || null;

// ------------------------------------------------------------ rule helpers (ฝั่งแสดงผล)
const isAnyRemote = (r) => !r.remoteGroupId && (!r.remote || r.remote === '0.0.0.0/0' || r.remote === '::/0');
function ruleParts(r) {
  const proto = r.protocol === 'any' ? 'ALL' : r.protocol.toUpperCase();
  const hasPorts = r.protocol === 'tcp' || r.protocol === 'udp';
  const ports = hasPorts ? (r.portMin == null ? 'All' : r.portMin === r.portMax ? String(r.portMin) : `${r.portMin}-${r.portMax}`) : '';
  let remote;
  if (r.remoteGroupId) remote = `group: ${(sg.byId.get(r.remoteGroupId) || {}).name || r.remoteGroupId.slice(0, 8)}`;
  else remote = isAnyRemote(r) ? (r.ethertype === 'IPv6' ? '::/0' : '0.0.0.0/0') : r.remote;
  return { proto, ports, remote };
}
// เปิด port จริงให้ทุก IP (ไม่นับ ICMP)
const isExposed = (r) => r.direction === 'ingress' && isAnyRemote(r) && r.protocol !== 'icmp' && r.protocol !== 'ipv6-icmp';

function groupMatches(g, q) {
  if (!q) return true;
  const hay = [g.name, g.description, g.id,
    ...g.rules.map((r) => { const p = ruleParts(r); return `${p.proto} ${p.ports} ${p.remote} ${r.description}`; }),
    ...g.usage.servers.map((s) => s.name)].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every((t) => hay.includes(t));
}

// ------------------------------------------------------------ project (เลือกจาก shell.js)
export function sgOpen(pid) {
  sg.projects = shell.projects;
  if (sg.active !== pid) {
    sg.active = pid;
    sg.selected.clear();
    sg.expanded.clear();
    sg.pickedRules.clear();
    sg.groups = [];
    sg.servers = [];
    sg.query = '';
    sg.page = 0;
    $('#sgSearch').value = '';
    loadGroups();
  } else if (!sg.groups.length && !sg.loading) {
    loadGroups();
  } else {
    renderHead();
  }
  renderSgProject();
  loadAudit();
}

function renderSgProject() {
  const p = activeProject();
  const card = $('#sgProjCard');
  if (!p) { card.replaceChildren(); return; }
  card.replaceChildren(
    h('div', { class: 'proj-mini' },
      h('b', {}, p.name),
      h('small', { title: `user ${p.user}${p.appCred ? ` · credential ${p.appCred.name}` : ''}` }, `${p.domain || '—'} · ${p.region}`),
      p.canWrite ? h('span', { class: 'pill ok' }, 'แก้ไขได้') : h('span', { class: 'pill warn' }, 'อ่านอย่างเดียว')),
    h('div', { class: 'proj-card-actions' },
      p.fromEnv ? null : h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => disconnectProject(p) }, 'ตัดการเชื่อมต่อ')));
}

// ------------------------------------------------------------ groups
async function loadGroups() {
  const pid = sg.active;
  if (!pid) return;
  sg.loading = true;
  $('#sgRefresh').classList.add('spinning');
  renderHead();
  if (!sg.groups.length) renderGroupsLoading();
  try {
    const d = await nipa('GET', `/${encodeURIComponent(pid)}/security-groups`);
    if (pid !== sg.active) return;
    sg.groups = d.groups;
    sg.byId = new Map(d.groups.map((g) => [g.id, g]));
    sg.servers = d.servers || [];
    sg.usageKnown = d.usageKnown;
    sg.loadedAt = d.loadedAt;
    for (const id of [...sg.selected]) if (!sg.byId.has(id)) sg.selected.delete(id);
    for (const id of [...sg.expanded]) if (!sg.byId.has(id)) sg.expanded.delete(id);
    const allRuleIds = new Set(d.groups.flatMap((g) => g.rules.map((r) => r.id)));
    for (const id of [...sg.pickedRules.keys()]) if (!allRuleIds.has(id)) sg.pickedRules.delete(id);
    renderGroups();
  } catch (e) {
    if (e.status === 401) { projectLost(pid, e.message); return; }
    renderGroupsError(e.message);
  } finally {
    sg.loading = false;
    $('#sgRefresh').classList.remove('spinning');
    renderHead();
  }
}

function renderHead() {
  const p = activeProject();
  $('#sgProjectName').textContent = p ? p.name : 'ยังไม่ได้เชื่อมต่อ project';
  $('#sgKicker').textContent = p ? `security groups · ${p.region}` : 'security groups';
  $('#sgSearch').disabled = !p;
  $('#sgRefresh').disabled = !p || sg.loading;
  $('#sgCreate').disabled = !p || !p.canWrite;
  const meta = [];
  if (p && sg.groups.length) {
    const servers = new Set(sg.groups.flatMap((g) => g.usage.servers.map((s) => s.id)));
    const exposed = sg.groups.filter((g) => g.rules.some(isExposed)).length;
    meta.push(h('span', {}, `${sg.groups.length} groups`));
    meta.push(h('span', {}, `${sg.groups.reduce((n, g) => n + g.rules.length, 0)} rules`));
    if (sg.usageKnown) meta.push(h('span', {}, `${servers.size} เครื่องที่ผูกอยู่`));
    if (exposed) meta.push(h('span', { class: 'meta-warn', title: 'group ที่มี rule เปิด port ให้ทุก IP (ไม่นับ ICMP)' }, `⚠ ${exposed} group เปิดสาธารณะ`));
    meta.push(h('span', { class: 'meta-muted' }, `โหลดเมื่อ ${fmtTime(sg.loadedAt)}`));
  }
  if (p && !p.canWrite) meta.push(h('span', { class: 'meta-warn' }, 'credential นี้อ่านอย่างเดียว'));
  $('#sgMeta').replaceChildren(...meta);
}

function showTable(on) {
  $('#sgTable').hidden = !on;
  $('#sgEmpty').hidden = on;
}

function renderGroupsEmpty() {
  showTable(false);
  $('#sgEmpty').replaceChildren(
    h('div', { class: 'sg-empty-icon', html: '<svg viewBox="0 0 24 24"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6l-8-3z"/><path d="m9 12 2 2 4-4"/></svg>' }),
    h('h3', {}, 'เชื่อมต่อ project เพื่อเริ่ม'),
    h('p', {}, 'กรอก Application Credential ทางซ้าย — ดู rule และเครื่องที่ใช้แต่ละ group, เพิ่ม/ลบ rule ทีละหลาย group พร้อมดูสิ่งที่จะเปลี่ยนก่อนยืนยันทุกครั้ง'));
  renderHead();
  renderBulk();
}

function renderGroupsLoading() {
  showTable(false);
  $('#sgEmpty').replaceChildren(h('div', { class: 'sg-loading' }, h('span', { class: 'spin' }), 'กำลังโหลด security groups, ports และรายชื่อเครื่อง...'));
}

function renderGroupsError(msg) {
  showTable(false);
  $('#sgEmpty').replaceChildren(
    h('h3', {}, 'โหลดข้อมูลไม่สำเร็จ'), h('p', { class: 'err-text' }, msg),
    h('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: loadGroups }, 'ลองอีกครั้ง'));
}

// group ที่ตรงกับคำค้น แบ่งเป็นหน้า ละ SG_PAGE_SIZE
function pageInfo() {
  const matched = sg.groups.filter((g) => groupMatches(g, sg.query));
  const pages = Math.max(1, Math.ceil(matched.length / SG_PAGE_SIZE));
  sg.page = Math.min(Math.max(sg.page, 0), pages - 1);
  const start = sg.page * SG_PAGE_SIZE;
  return { matched, pages, start, items: matched.slice(start, start + SG_PAGE_SIZE) };
}

function goToGroup(id) {
  const idx = sg.groups.filter((g) => groupMatches(g, sg.query)).findIndex((g) => g.id === id);
  if (idx >= 0) sg.page = Math.floor(idx / SG_PAGE_SIZE);
}

function renderPager(pi) {
  const el = $('#sgPager');
  el.hidden = pi.matched.length <= SG_PAGE_SIZE;
  if (el.hidden) return;
  const go = (n) => { sg.page = n; renderGroups(); $('#sgTable').scrollIntoView({ block: 'start', behavior: 'smooth' }); };
  // ปุ่มเลขหน้า: หน้าแรก / ก่อน-หลังหน้าปัจจุบัน / หน้าสุดท้าย
  const nums = [];
  for (let i = 0; i < pi.pages; i++) {
    if (i === 0 || i === pi.pages - 1 || Math.abs(i - sg.page) <= 1) nums.push(i);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  el.replaceChildren(
    h('span', { class: 'pager-info' }, `แสดง ${pi.start + 1}–${pi.start + pi.items.length} จาก ${pi.matched.length} group`),
    h('div', { class: 'pager-btns' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: sg.page === 0 ? true : null, onclick: () => go(sg.page - 1) }, '‹ ก่อนหน้า'),
      ...nums.map((n) => (n === '…' ? h('span', { class: 'pager-gap' }, '…')
        : h('button', { type: 'button', class: `btn btn-sm pager-num${n === sg.page ? ' on' : ''}`, 'aria-current': n === sg.page ? 'page' : null, onclick: () => go(n) }, String(n + 1)))),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: sg.page >= pi.pages - 1 ? true : null, onclick: () => go(sg.page + 1) }, 'ถัดไป ›')));
}

function renderGroups() {
  const pi = pageInfo();
  const visible = pi.items;
  showTable(true);
  const rows = [];
  for (const g of visible) {
    const inb = g.rules.filter((r) => r.direction === 'ingress');
    const outb = g.rules.filter((r) => r.direction === 'egress');
    const open = sg.expanded.has(g.id);
    const exposed = g.rules.some(isExposed);
    const n = g.usage.servers.length;
    rows.push(h('tr', { class: `g-row${sg.selected.has(g.id) ? ' sel' : ''}${open ? ' open' : ''}`, 'data-id': g.id },
      h('td', { class: 'c-check' }, h('input', {
        type: 'checkbox', 'aria-label': `เลือก ${g.name}`, checked: sg.selected.has(g.id) || null,
        onchange: (e) => { e.target.checked ? sg.selected.add(g.id) : sg.selected.delete(g.id); renderGroups(); },
      })),
      h('td', { class: 'c-name', onclick: () => toggleExpand(g.id) },
        h('div', { class: 'g-name' }, h('b', {}, g.name), exposed ? h('span', { class: 'pill fail', title: 'มี rule เปิด port ให้ทุก IP' }, 'สาธารณะ') : null),
        g.description ? h('div', { class: 'g-desc' }, g.description) : null),
      h('td', { class: 'c-num' }, inb.length),
      h('td', { class: 'c-num' }, outb.length),
      h('td', { class: 'c-use' }, sg.usageKnown
        ? (n ? h('span', { class: 'use' }, h('b', {}, n), ' เครื่อง') : h('span', { class: 'use none' }, 'ไม่มีเครื่องใช้'))
        : h('span', { class: 'use none' }, '—')),
      h('td', { class: 'c-exp' }, h('button', {
        type: 'button', class: 'exp-btn', 'aria-expanded': String(open), 'aria-label': open ? 'ซ่อนรายละเอียด' : 'ดูรายละเอียด',
        onclick: () => toggleExpand(g.id),
      }, h('span', { html: '<svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>', style: 'display:contents' })))));
    if (open) rows.push(detailRow(g));
  }
  if (!visible.length) {
    rows.push(h('tr', {}, h('td', { colspan: 6, class: 'no-match' }, sg.query ? `ไม่พบ group ที่ตรงกับ “${sg.query}”` : 'project นี้ยังไม่มี security group')));
  }
  $('#sgBody').replaceChildren(...rows);
  renderPager(pi);
  const allChecked = visible.length > 0 && visible.every((g) => sg.selected.has(g.id));
  const cAll = $('#sgCheckAll');
  cAll.checked = allChecked;
  cAll.indeterminate = !allChecked && visible.some((g) => sg.selected.has(g.id));
  renderHead();
  renderBulk();
}

function toggleExpand(id) {
  sg.expanded.has(id) ? sg.expanded.delete(id) : sg.expanded.add(id);
  renderGroups();
}

function ruleTable(g, rules, emptyText) {
  const p = activeProject();
  const rows = rules.map((r) => {
    const pr = ruleParts(r);
    return h('tr', { class: `${isExposed(r) ? 'exposed' : ''}${sg.pickedRules.has(r.id) ? ' picked' : ''}`, title: r.description || null },
      h('td', { class: 'c-check' }, h('input', {
        type: 'checkbox', 'aria-label': 'เลือก rule นี้เพื่อลบ', checked: sg.pickedRules.has(r.id) || null, disabled: p && !p.canWrite ? true : null,
        onchange: (e) => { e.target.checked ? sg.pickedRules.set(r.id, g.id) : sg.pickedRules.delete(r.id); renderGroups(); },
      })),
      h('td', { class: 'mono' }, pr.proto),
      h('td', { class: 'mono' }, pr.ports || '—'),
      h('td', { class: 'mono' }, pr.remote),
      h('td', { class: 'mono dim' }, r.ethertype));
  });
  return h('table', { class: 'rules' },
    h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, 'Protocol'), h('th', {}, 'Port'), h('th', {}, 'Remote'), h('th', {}, 'IP'))),
    h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: 5, class: 'no-match' }, emptyText))));
}

// เครื่องที่ใช้ group นี้ — ชื่อ / สถานะ / IP ของ port ที่ผูก group
function serverTable(g) {
  const byId = new Map(sg.servers.map((s) => [s.id, s]));
  const rows = g.usage.servers.map((u) => {
    const s = byId.get(u.id);
    const ports = s ? s.ports.filter((pt) => pt.securityGroups.includes(g.id)) : [];
    const priv = [...new Set(ports.flatMap((pt) => pt.ips))];
    const pub = [...new Set(ports.flatMap((pt) => pt.publicIps || []))];
    const status = s && s.status;
    return h('tr', { title: u.id },
      h('td', { class: 'srv-name' }, u.name),
      // port ค้างของเครื่องที่ถูกลบไปแล้ว (ไม่มีใน Nova)
      h('td', {}, status ? h('span', { class: `pill ${status === 'ACTIVE' ? 'ok' : 'neutral'}` }, status) : h('span', { class: 'pill warn', title: 'มี port ผูก group นี้อยู่ แต่ไม่พบเครื่องใน Nova — อาจเป็น port ค้างจากเครื่องที่ถูกลบ' }, s ? '—' : 'ไม่พบเครื่อง')),
      h('td', { class: 'mono' }, priv.length ? priv.join(', ') : '—'),
      h('td', { class: 'mono' }, pub.length ? pub.join(', ') : h('span', { class: 'dim' }, '—')));
  });
  return h('table', { class: 'rules srv-table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'เครื่อง'), h('th', {}, 'สถานะ'), h('th', {}, 'Private IP'), h('th', {}, 'Public IP'))),
    h('tbody', {}, rows));
}

function detailRow(g) {
  const p = activeProject();
  const picked = g.rules.filter((r) => sg.pickedRules.has(r.id));
  const inb = g.rules.filter((r) => r.direction === 'ingress');
  const outb = g.rules.filter((r) => r.direction === 'egress');
  const servers = g.usage.servers;
  const canEdit = !(p && !p.canWrite);
  return h('tr', { class: 'g-detail' }, h('td', { colspan: 6 },
    h('div', { class: 'gd' },
      h('div', { class: 'gd-rules' },
        h('div', { class: 'gd-head' },
          h('b', {}, `Rules (${g.rules.length})`),
          h('span', { class: 'gd-actions' },
            picked.length ? h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => openRemoveIds(picked.map((r) => r.id)) }, `ลบ ${picked.length} rule ที่เลือก`) : null,
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: canEdit ? null : true, onclick: () => openBuilder('add', [g.id]) }, '+ เพิ่ม rule'))),
        h('div', { class: 'gd-sub' }, h('span', { class: 'dir ingress' }, 'IN'), `Inbound (${inb.length})`),
        h('div', { class: 'gd-table rule-scroll' }, ruleTable(g, inb, 'ไม่มี inbound rule — ไม่มี traffic ขาเข้าที่อนุญาต')),
        h('div', { class: 'gd-sub' }, h('span', { class: 'dir egress' }, 'OUT'), `Outbound (${outb.length})`),
        h('div', { class: 'gd-table rule-scroll' }, ruleTable(g, outb, 'ไม่มี outbound rule — เครื่องออกไปข้างนอกไม่ได้'))),
      h('div', { class: 'gd-servers' },
        h('div', { class: 'gd-head' },
          h('b', {}, `เครื่องที่ใช้ group นี้ (${servers.length})`),
          h('span', { class: 'gd-actions' },
            servers.length ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: canEdit && sg.usageKnown ? null : true, onclick: () => openAttach([g.id], 'detach') }, '− เอาเครื่องออก') : null,
            h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: canEdit && sg.usageKnown ? null : true, onclick: () => openAttach([g.id]) }, '+ เพิ่มเครื่อง'))),
        servers.length
          ? h('div', { class: 'gd-table srv-scroll' }, serverTable(g))
          : h('p', { class: 'dim gd-empty' }, sg.usageKnown ? 'ยังไม่มีเครื่องใช้ group นี้ — แก้ rule ได้โดยไม่กระทบเครื่องใด' : 'ดูการใช้งานไม่ได้'),
        h('div', { class: 'gd-id' }, h('small', {}, `group ID · ${g.usage.ports} ports`), h('code', {}, g.id), copyBtn(g.id, 'group id'),
          canEdit && g.name !== 'default' ? h('button', { type: 'button', class: 'text-btn danger-link', onclick: () => deleteGroups([g.id]) }, 'ลบ group นี้') : null)))));
}

function renderBulk() {
  const bar = $('#bulkBar');
  const n = sg.selected.size;
  bar.hidden = n === 0;
  if (!n) return;
  $('#bulkCount').textContent = n;
  const servers = new Set();
  for (const id of sg.selected) (sg.byId.get(id) || { usage: { servers: [] } }).usage.servers.forEach((s) => servers.add(s.id));
  $('#bulkServers').textContent = sg.usageKnown ? `· ผูกกับ ${servers.size} เครื่อง` : '';
  const p = activeProject();
  $('#bulkAdd').disabled = Boolean(p && !p.canWrite);
  $('#bulkRemove').disabled = Boolean(p && !p.canWrite);
  $('#bulkAttach').disabled = Boolean(p && !p.canWrite) || !sg.usageKnown;
  $('#bulkDelete').disabled = Boolean(p && !p.canWrite) || !sg.usageKnown;
  $('#bulkDetach').disabled = Boolean(p && !p.canWrite) || !sg.usageKnown || !servers.size;
}

$('#sgCheckAll').addEventListener('change', (e) => {
  pageInfo().items.forEach((g) => (e.target.checked ? sg.selected.add(g.id) : sg.selected.delete(g.id)));
  renderGroups();
});
$('#sgSearch').addEventListener('input', (e) => { sg.query = e.target.value.trim(); sg.page = 0; renderGroups(); });
$('#sgRefresh').addEventListener('click', loadGroups);
$('#bulkClear').addEventListener('click', () => { sg.selected.clear(); renderGroups(); });
$('#bulkAdd').addEventListener('click', () => openBuilder('add', [...sg.selected]));
$('#bulkRemove').addEventListener('click', () => openBuilder('remove-match', [...sg.selected]));
$('#bulkAttach').addEventListener('click', () => openAttach([...sg.selected]));
$('#bulkDelete').addEventListener('click', () => deleteGroups([...sg.selected]));
$('#sgCreate').addEventListener('click', () => openCreateGroup());

// ------------------------------------------------------------ สร้าง / ลบ group
async function openCreateGroup() {
  const p = activeProject();
  if (!p) return;
  const name = h('input', { maxlength: '255', spellcheck: 'false', placeholder: 'เช่น web-servers', autocomplete: 'off' });
  const desc = h('input', { maxlength: '255', placeholder: 'ไม่บังคับ', autocomplete: 'off' });
  const own = customPresets();
  const presetSel = h('select', { 'aria-label': 'preset' },
    h('option', { value: '' }, 'ไม่ใช้ — เพิ่ม rule เองทีหลัง'),
    own.length ? h('optgroup', { label: 'preset ของฉัน' }, own.map((pr) => h('option', { value: `own:${pr.id}` }, pr.name))) : null,
    h('optgroup', { label: 'ชุดสำเร็จรูป' }, PRESETS.map((pr, i) => h('option', { value: `std:${i}` }, pr.label))));
  const presetOf = (v) => (v.startsWith('own:') ? own.find((pr) => pr.id === v.slice(4)) : v.startsWith('std:') ? PRESETS[Number(v.slice(4))] : null);
  const presetInfo = h('p', { class: 'hint preset-info' });
  let autoName = '';
  presetSel.addEventListener('change', () => {
    const pr = presetOf(presetSel.value);
    presetInfo.textContent = pr ? `จะใส่ ${pr.rows.length} rule: ${pr.rows.map(presetRuleText).join(' · ')}` : '';
    // ตั้งชื่อ group ให้จากชื่อ preset ถ้ายังไม่ได้พิมพ์เอง
    if (!name.value.trim() || name.value === autoName) {
      autoName = pr ? slugName(pr.name || pr.label) : '';
      name.value = autoName;
    }
  });
  const ok = await ask({
    title: `สร้าง security group ใน ${p.name}`,
    body: [
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'เริ่มจาก preset'), presetSel),
      presetInfo,
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'ชื่อ group'), name),
      h('label', { class: 'field' }, h('span', { class: 'label' }, 'คำอธิบาย'), desc),
      h('p', { class: 'hint' }, 'group ใหม่มีแค่ rule ขาออก (อนุญาตทั้งหมด) — ถ้าเลือก preset จะเปิดหน้าเพิ่ม rule พร้อม port ของ preset ให้กรอก IP ต้นทางแล้วตรวจก่อนยืนยัน'),
    ],
    ok: 'สร้าง group',
  });
  if (!ok) return;
  const chosen = presetOf(presetSel.value);
  const n = name.value.trim();
  if (!n) { toast('ยังไม่ได้ตั้งชื่อ group'); return; }
  try {
    const d = await nipa('POST', `/${encodeURIComponent(p.id)}/sg/groups`, { name: n, description: desc.value.trim() });
    toast(`สร้าง group ${d.group.name} แล้ว`);
    sg.query = '';
    $('#sgSearch').value = '';
    sg.expanded.add(d.group.id); // เปิดรายละเอียดไว้ให้เพิ่ม rule ต่อได้เลย
    await loadGroups();
    goToGroup(d.group.id);
    renderGroups();
    loadAudit();
    const row = $(`tr.g-row[data-id="${d.group.id}"]`);
    if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (chosen) { openBuilder('add', [d.group.id]); applyPreset(chosen); }
  } catch (e) {
    toast(e.message);
  }
}

// ------------------------------------------------------------ preset ที่ผู้ใช้สร้างเอง (เก็บใน settings.sgPresets ที่ server)
const customPresets = () => ((shell.settings && shell.settings.sgPresets) || []);
const slugName = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
function presetRuleText(r) {
  const proto = r.protocol === 'any' ? 'ALL' : r.protocol.toUpperCase();
  const out = r.direction === 'egress';
  return `${out ? 'OUT ' : ''}${proto}${r.ports ? ` ${r.ports}` : ''}${r.remotes ? ` ${out ? 'ไป' : 'จาก'} ${r.remotes}` : ''}`;
}
// แถวที่มีข้อมูลจริง (แถวว่างค่าเริ่มต้นไม่นับ)
const rowFilled = (r) => Boolean(r.ports || r.protocol === 'icmp' || r.protocol === 'any' || r.remotes || r.description);

async function savePresets(list) {
  const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { sgPresets: list } }) });
  const d = await res.json().catch(() => null);
  if (!res.ok) throw new Error((d && d.error) || `HTTP ${res.status}`);
  shell.settings = d.settings;
  shell.system = d.system;
  presetsChanged();
}

function presetsChanged() {
  if ($('#presetList')) renderPresetSettings();
  if (rdDlg.open && rd.mode === 'add') renderPresetChips();
}

/** สร้าง (preset = null) / แก้ไข preset — rows = แถวเริ่มต้นตอนสร้าง (เช่น จากหน้าเพิ่ม rule) · คืน true เมื่อบันทึกแล้ว */
export async function openPresetEditor(preset = null, rows = null) {
  const name = h('input', { maxlength: '60', placeholder: 'เช่น Hystax, Web server', autocomplete: 'off', spellcheck: 'false' });
  name.value = preset ? preset.name : '';
  const box = h('div', { class: 'preset-rows' });
  const start = preset ? preset.rows : rows && rows.length ? rows : [{}];
  start.forEach((r) => box.append(ruleRow(r, { remoteOptional: true })));
  const err = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const body = [
    h('label', { class: 'field' }, h('span', { class: 'label' }, 'ชื่อ preset'), name),
    h('div', { class: 'field' }, h('span', { class: 'label' }, 'Rule'), box,
      h('button', { type: 'button', class: 'text-btn add-row', onclick: () => box.append(ruleRow({}, { remoteOptional: true })) }, '+ เพิ่มแถว')),
    h('p', { class: 'hint' }, '1 แถว = port เดียวหรือช่วงเดียว (เช่น 443 หรือ 10050-10051) · remote เว้นว่างได้ จะใช้ IP ที่กรอกตอนใช้ preset'),
    err,
  ];
  for (;;) {
    const r = await choose({ title: preset ? `แก้ไข preset · ${preset.name}` : 'สร้าง preset', body, ok: 'บันทึก preset', alt: preset ? 'ลบ preset' : null, wide: true, focus: name });
    if (r === 'alt') {
      if (await deletePreset(preset)) return true;
      continue;
    }
    if (r !== 'ok') return false;
    const data = { id: preset ? preset.id : undefined, name: name.value.trim(), rows: [...box.children].map((x) => x._get()).filter(rowFilled) };
    const list = customPresets();
    try {
      await savePresets(preset ? list.map((p) => (p.id === preset.id ? data : p)) : [...list, data]);
      toast(`บันทึก preset ${data.name} แล้ว`);
      return true;
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    }
  }
}

async function deletePreset(preset) {
  if (!(await ask({ title: `ลบ preset ${preset.name}?`, body: 'ลบเฉพาะ preset — rule ที่ใส่ให้ group ไปแล้วยังอยู่เหมือนเดิม', ok: 'ลบ preset', danger: true }))) return false;
  try {
    await savePresets(customPresets().filter((p) => p.id !== preset.id));
    toast(`ลบ preset ${preset.name} แล้ว`);
    return true;
  } catch (e) {
    toast(e.message);
    return false;
  }
}

/** รายการ preset ในหน้าตั้งค่า (#presetList) */
export function renderPresetSettings() {
  const list = customPresets();
  $('#presetList').replaceChildren(...(list.length ? list.map((pr) => h('div', { class: 'preset-item' },
    h('div', { class: 'preset-main' },
      h('b', {}, pr.name),
      h('div', { class: 'preset-rules' }, pr.rows.map((r) => h('span', { class: 'preset-rule', title: r.description || null }, presetRuleText(r))))),
    h('div', { class: 'preset-btns' },
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => openPresetEditor(pr) }, 'แก้ไข'),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm preset-del', onclick: () => deletePreset(pr) }, 'ลบ'))))
    : [h('p', { class: 'muted preset-empty' }, 'ยังไม่มี preset — กด "สร้าง preset" หรือกด "บันทึกเป็น preset" ในหน้าเพิ่ม rule')]));
}

async function deleteGroups(ids) {
  const p = activeProject();
  if (!p || !ids.length) return;
  let plan;
  try {
    plan = (await nipa('POST', `/${encodeURIComponent(p.id)}/sg/groups/delete`, { groupIds: ids, dryRun: true })).plan;
  } catch (e) { toast(e.message); return; }

  const body = [];
  if (plan.delete.length) {
    body.push(h('p', {}, `จะลบ ${plan.delete.length} group นี้ออกจาก project ถาวร (กู้คืนไม่ได้):`),
      h('ul', { class: 'del-list' }, plan.delete.map((g) => h('li', {}, h('b', {}, g.name), h('span', { class: 'dim' }, ` · ${g.rules} rule`)))));
  }
  if (plan.blocked.length) {
    body.push(callout('warn', `ข้ามไป ${plan.blocked.length} group ที่ลบไม่ได้`),
      h('ul', { class: 'del-list' }, plan.blocked.map((g) => h('li', {}, h('b', {}, g.name), h('span', { class: 'dim' }, ` — ${g.reason}`)))));
  }
  if (plan.refs.length) {
    body.push(callout('warn', `rule ใน group อื่นที่อ้างถึง group ที่จะลบจะถูกลบตามไปด้วย: ${plan.refs.map((r) => `${r.name} (${r.rules} rule)`).join(', ')}`));
  }
  if (!plan.delete.length) {
    await ask({ title: 'ลบ group ไม่ได้', body, ok: 'ปิด' });
    return;
  }
  const ok = await ask({ title: `ลบ ${plan.delete.length} security group?`, body, ok: `ลบ ${plan.delete.length} group`, danger: true });
  if (!ok) return;
  try {
    const d = await nipa('POST', `/${encodeURIComponent(p.id)}/sg/groups/delete`, { groupIds: plan.delete.map((g) => g.id) });
    const failed = d.results.filter((r) => !r.ok);
    if (failed.length) {
      ask({
        title: `ลบสำเร็จ ${d.ok} / ล้มเหลว ${failed.length}`,
        body: [h('ul', { class: 'del-list' }, failed.map((r) => h('li', {}, h('b', {}, r.name), h('span', { class: 'dim' }, ` — ${r.error}`))))],
        ok: 'ปิด',
      });
    } else {
      toast(`ลบ ${d.ok} group แล้ว`);
    }
    d.results.filter((r) => r.ok).forEach((r) => { sg.selected.delete(r.id); sg.expanded.delete(r.id); });
  } catch (e) {
    toast(e.message);
  }
  await loadGroups();
  loadAudit();
}
$('#bulkDetach').addEventListener('click', () => openAttach([...sg.selected], 'detach'));

// ------------------------------------------------------------ rule builder / plan / apply
const PRESETS = [
  { label: 'Zabbix agent', rows: [{ protocol: 'tcp', ports: '10050', description: 'Zabbix agent (passive)' }] },
  { label: 'Zabbix trapper', rows: [{ protocol: 'tcp', ports: '10051', description: 'Zabbix server/proxy trapper' }] },
  { label: 'SSH', rows: [{ protocol: 'tcp', ports: '22', description: 'SSH' }] },
  { label: 'HTTP + HTTPS', rows: [{ protocol: 'tcp', ports: '80', description: 'HTTP' }, { protocol: 'tcp', ports: '443', description: 'HTTPS' }] },
  { label: 'Ping', rows: [{ protocol: 'icmp', ports: '', description: 'ICMP' }] },
  { label: 'RDP', rows: [{ protocol: 'tcp', ports: '3389', description: 'RDP' }] },
  { label: 'MySQL', rows: [{ protocol: 'tcp', ports: '3306', description: 'MySQL' }] },
  { label: 'PostgreSQL', rows: [{ protocol: 'tcp', ports: '5432', description: 'PostgreSQL' }] },
];
const rd = { mode: 'add', groupIds: [], ruleIds: [], portIds: new Set(), vmQuery: '', plan: null, applied: false, busy: false };
const rdDlg = $('#ruleDlg');

function setStep(n) {
  [1, 2, 3].forEach((i) => { $(`#rdStep${i}`).hidden = i !== n; });
  $$('.rd-steps li').forEach((li) => {
    const s = Number(li.dataset.step);
    li.className = s < n ? 'done' : s === n ? 'on' : '';
  });
}

function ruleRow(v = {}, opts = {}) {
  const row = h('div', { class: 'rrow' });
  const dir = h('select', { 'aria-label': 'ทิศทาง' }, h('option', { value: 'ingress' }, 'IN ขาเข้า'), h('option', { value: 'egress' }, 'OUT ขาออก'));
  const proto = h('select', { 'aria-label': 'protocol' }, h('option', { value: 'tcp' }, 'TCP'), h('option', { value: 'udp' }, 'UDP'), h('option', { value: 'icmp' }, 'ICMP'), h('option', { value: 'any' }, 'ทุก protocol'));
  const ports = h('input', { placeholder: 'port เช่น 22 / 10050-10051', 'aria-label': 'port', class: 'mono-input' });
  const remotes = h('input', { placeholder: opts.remoteOptional ? 'IP/CIDR (ไม่บังคับ — กรอกตอนใช้)' : 'IP/CIDR เช่น 10.0.0.5, 203.0.113.0/24', 'aria-label': 'remote', class: 'mono-input', spellcheck: 'false' });
  const desc = h('input', { placeholder: 'คำอธิบาย (ไม่บังคับ)', 'aria-label': 'คำอธิบาย', maxlength: '255' });
  const del = h('button', {
    type: 'button', class: 'icon-btn sm', 'aria-label': 'ลบแถวนี้',
    onclick: () => { const box = row.parentElement; row.remove(); if (box && !box.children.length) box.append(ruleRow({}, opts)); },
  }, icon('x'));
  dir.value = v.direction || 'ingress';
  proto.value = v.protocol || 'tcp';
  ports.value = v.ports || '';
  remotes.value = v.remotes || '';
  desc.value = v.description || '';
  const syncPorts = () => {
    const noPorts = proto.value === 'icmp' || proto.value === 'any';
    ports.disabled = noPorts;
    if (noPorts) ports.value = '';
    ports.placeholder = noPorts ? 'ไม่ใช้ port' : 'port เช่น 22 / 10050-10051 · ว่าง = ทุก port';
  };
  proto.addEventListener('change', syncPorts);
  syncPorts();
  row._get = () => ({ direction: dir.value, protocol: proto.value, ports: ports.value.trim(), remotes: remotes.value.trim(), description: desc.value.trim() });
  row._remotes = remotes;
  row.append(
    h('div', { class: 'rrow-a' }, dir, proto, ports),
    h('div', { class: 'rrow-b' }, remotes, desc, del),
  );
  return row;
}

function targetChips(ids) {
  // ยังไม่ได้โหลดข้อมูลหน้า Security Groups (เปิดจากหน้าอื่น) — ใช้ชื่อ / จำนวนเครื่องที่หน้านั้นส่งมา
  const hint = rd.hint || {};
  const groups = ids.map((id) => sg.byId.get(id) || (hint[id] && { id, name: hint[id].name, usage: { servers: [] }, hintServers: hint[id].servers })).filter(Boolean);
  const servers = new Set();
  groups.forEach((g) => g.usage.servers.forEach((s) => servers.add(s.id)));
  if (ids.some((id) => !sg.byId.get(id))) {
    // ข้อมูลจากหน้าที่เปิดมา — ไม่รู้จำนวนเครื่องก็ไม่แสดง (ดีกว่าแสดง 0 ผิด ๆ) · plan จะบอกจำนวนจริงอีกครั้ง
    const hinted = groups.reduce((n, g) => Math.max(n, g.hintServers || 0), 0);
    return [
      h('span', { class: 'rd-tlabel' }, `${groups.length} group:`),
      ...groups.map((g) => h('span', { class: 'tchip' }, g.name)),
      hinted ? h('span', { class: 'rd-tsrv' }, `ผูกกับ ${hinted} เครื่อง`) : null,
    ].filter(Boolean);
  }
  return [
    h('span', { class: 'rd-tlabel' }, `${groups.length} group:`),
    ...groups.slice(0, 12).map((g) => h('span', { class: 'tchip' }, g.name)),
    groups.length > 12 ? h('span', { class: 'tchip more' }, `+${groups.length - 12}`) : null,
    sg.usageKnown ? h('span', { class: 'rd-tsrv' }, `ผูกกับ ${servers.size} เครื่อง`) : null,
  ].filter(Boolean); // replaceChildren จะแปลง null เป็นข้อความ "null"
}

// ส่วนของ step 1 ที่ใช้กับ rule เท่านั้น (ซ่อนตอนเลือกเครื่อง)
function showRuleInputs(on) {
  ['#rdRows', '#rdAddRow', '#rdFillRemote', '#rdRuleHint'].forEach((sel) => { $(sel).hidden = !on; });
  $('#rdServers').hidden = on;
  $('#rdStep1Label').textContent = on ? 'กำหนด rule' : 'เลือกเครื่อง';
}

function openBuilder(mode, groupIds) {
  if (!groupIds.length) return;
  Object.assign(rd, { mode, groupIds, ruleIds: [], plan: null, applied: false });
  showRuleInputs(true);
  const p = activeProject();
  $('#rdKicker').textContent = mode === 'add' ? 'เพิ่ม rule' : 'ลบ rule ที่ตรงกัน';
  $('#rdTitle').textContent = p ? p.name : '';
  $('#rdTargets').replaceChildren(...targetChips(groupIds));
  renderPresetChips();
  $('#rdPresets').hidden = mode !== 'add';
  $('#rdRows').replaceChildren(ruleRow());
  $('#rdError').hidden = true;
  setStep(1);
  renderFoot();
  rdDlg.showModal();
  $('#rdRows .rrow')._remotes?.focus();
}

// ------------------------------------------------------------ ใส่ / เอา group ออกจากเครื่อง (เลือกได้หลายเครื่อง)
const isVmMode = () => rd.mode === 'attach' || rd.mode === 'detach';

function openAttach(groupIds, mode = 'attach') {
  if (!groupIds.length) return;
  Object.assign(rd, { mode, groupIds, ruleIds: [], portIds: new Set(), vmQuery: '', plan: null, applied: false });
  const p = activeProject();
  $('#rdKicker').textContent = mode === 'detach' ? 'เอา group ออกจากเครื่อง' : 'ใส่ group ให้เครื่อง';
  $('#rdTitle').textContent = p ? p.name : '';
  $('#rdTargets').replaceChildren(...targetChips(groupIds));
  $('#rdPresets').hidden = true;
  showRuleInputs(false);
  $('#rdError').hidden = true;

  const search = h('input', {
    type: 'search', placeholder: 'ค้นหาชื่อเครื่อง / IP / group ที่ใช้อยู่', spellcheck: 'false', 'aria-label': 'ค้นหาเครื่อง',
    oninput: (e) => { rd.vmQuery = e.target.value.trim(); renderVmList(); },
  });
  const all = h('input', {
    type: 'checkbox', id: 'rdVmAll', 'aria-label': 'เลือกทุกเครื่องที่แสดง',
    onchange: (e) => {
      vmVisible().flatMap((v) => v.pickable).forEach((x) => (e.target.checked ? rd.portIds.add(x.pt.id) : rd.portIds.delete(x.pt.id)));
      renderVmList();
    },
  });
  $('#rdServers').replaceChildren(
    h('div', { class: 'vm-tools' },
      h('label', { class: 'search' }, h('span', { html: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>', style: 'display:contents' }), search),
      h('label', { class: 'vm-all' }, all, h('span', {}, 'เลือกทั้งหมดที่แสดง')),
      h('span', { class: 'vm-count', id: 'rdVmCount' })),
    h('div', { class: 'vm-list', id: 'rdVmList' }));
  renderVmList();
  setStep(1);
  renderFoot();
  rdDlg.showModal();
  search.focus();
}

// สถานะของแต่ละ IP (port / NIC) เทียบกับ group ที่เลือก — security group ผูกกับ port
// IP หลายตัวใน port เดียวกันจึงใช้ group ชุดเดียวกันเสมอ
function portInfo(pt) {
  if (rd.mode === 'detach') {
    const hit = rd.groupIds.some((g) => pt.securityGroups.includes(g));
    return { pt, blocked: null, hidden: !hit };
  }
  let blocked = null;
  if (!pt.portSecurity) blocked = 'port security ปิด';
  else if (rd.groupIds.every((g) => pt.securityGroups.includes(g))) blocked = 'มีครบแล้ว';
  return { pt, blocked, hidden: false };
}

function vmInfo(s) {
  const ports = s.ports.map(portInfo).filter((x) => !x.hidden);
  const groupIds = [...new Set(s.ports.flatMap((pt) => pt.securityGroups))];
  const ips = s.ports.flatMap((pt) => [...pt.ips, ...(pt.publicIps || [])]);
  const pickable = ports.filter((x) => !x.blocked);
  return { s, ports, pickable, ips, groupIds, hidden: !ports.length, blocked: pickable.length ? null : (ports[0] && ports[0].blocked) || 'ไม่มี IP ที่เลือกได้' };
}

const vmCandidates = () => sg.servers.map(vmInfo).filter((v) => !v.hidden);

function vmVisible() {
  const q = rd.vmQuery.toLowerCase().split(/\s+/).filter(Boolean);
  return vmCandidates().filter((v) => {
    if (!q.length) return true;
    const hay = [v.s.name, v.s.id, v.s.status || '', ...v.ips, ...v.ports.map((x) => x.pt.network || ''), ...v.groupIds.map((id) => (sg.byId.get(id) || {}).name || '')].join(' ').toLowerCase();
    return q.every((t) => hay.includes(t));
  });
}

const portLabel = (pt, i) => pt.network || `NIC ${i + 1}`;
const sgPills = (ids) => h('span', { class: 'vm-sgs' }, ids.map((id) => h('span', { class: `vm-sg${rd.groupIds.includes(id) ? ' hit' : ''}` }, (sg.byId.get(id) || {}).name || id.slice(0, 8))));

function renderVmList() {
  const list = $('#rdVmList');
  if (!list) return;
  const vis = vmVisible();
  const setPorts = (ports, on) => { ports.forEach((x) => (on ? rd.portIds.add(x.pt.id) : rd.portIds.delete(x.pt.id))); renderVmList(); };
  const rows = vis.map((v) => {
    const status = v.s.status ? h('span', { class: `pill ${v.s.status === 'ACTIVE' ? 'ok' : 'neutral'}` }, v.s.status) : null;
    // เครื่องที่มี IP เดียว — แถวเดียวเหมือนเดิม
    if (v.ports.length === 1) {
      const x = v.ports[0];
      const on = rd.portIds.has(x.pt.id);
      return h('label', { class: `vm${on ? ' on' : ''}${x.blocked ? ' blocked' : ''}`, title: v.s.id },
        h('input', { type: 'checkbox', checked: on || null, disabled: x.blocked ? true : null, onchange: (e) => setPorts([x], e.target.checked) }),
        h('span', { class: 'vm-main' },
          h('span', { class: 'vm-name' }, h('b', {}, v.s.name), status, x.blocked ? h('span', { class: 'pill warn' }, x.blocked) : null),
          h('span', { class: 'vm-ips mono' }, [...x.pt.ips, ...(x.pt.publicIps || [])].join(', ') || '—', x.pt.network ? h('span', { class: 'vm-net' }, ` · ${x.pt.network}`) : null),
          sgPills(x.pt.securityGroups)));
    }
    // หลาย IP — หัวข้อเครื่อง (เลือกทุก IP) + แถวย่อยทีละ IP ให้เลือกแยกกัน
    const chosen = v.pickable.filter((x) => rd.portIds.has(x.pt.id)).length;
    const head = h('input', { type: 'checkbox', disabled: v.pickable.length ? null : true, onchange: (e) => setPorts(v.pickable, e.target.checked) });
    head.checked = v.pickable.length > 0 && chosen === v.pickable.length;
    head.indeterminate = chosen > 0 && chosen < v.pickable.length;
    return h('div', { class: `vm-multi${chosen ? ' on' : ''}` },
      h('label', { class: 'vm vm-head', title: v.s.id },
        head,
        h('span', { class: 'vm-main' },
          h('span', { class: 'vm-name' }, h('b', {}, v.s.name), status, h('span', { class: 'pill neutral' }, `${v.ports.length} IP`),
            chosen ? h('span', { class: 'vm-chosen' }, `เลือก ${chosen}`) : null))),
      h('div', { class: 'vm-ports' }, v.ports.map((x, i) => {
        const on = rd.portIds.has(x.pt.id);
        return h('label', { class: `vm vm-port${on ? ' on' : ''}${x.blocked ? ' blocked' : ''}`, title: x.pt.id },
          h('input', { type: 'checkbox', checked: on || null, disabled: x.blocked ? true : null, onchange: (e) => setPorts([x], e.target.checked) }),
          h('span', { class: 'vm-main' },
            h('span', { class: 'vm-name' },
              h('span', { class: 'vm-nic' }, portLabel(x.pt, i)),
              h('span', { class: 'mono' }, x.pt.ips.join(', ') || '—'),
              (x.pt.publicIps || []).length ? h('span', { class: 'vm-pub mono' }, x.pt.publicIps.join(', ')) : null,
              x.blocked ? h('span', { class: 'pill warn' }, x.blocked) : null),
            x.pt.ips.length > 1 ? h('span', { class: 'vm-note' }, `${x.pt.ips.length} IP อยู่ใน port เดียวกัน — ใช้ security group ชุดเดียวกัน`) : null,
            sgPills(x.pt.securityGroups)));
      })));
  });
  const total = vmCandidates().length;
  if (!total) rows.push(h('p', { class: 'dim vm-empty' }, rd.mode === 'detach' ? 'ไม่มีเครื่องที่ใช้ group นี้' : 'ไม่พบเครื่องใน project นี้'));
  else if (!vis.length) rows.push(h('p', { class: 'dim vm-empty' }, `ไม่พบเครื่องที่ตรงกับ “${rd.vmQuery}”`));
  list.replaceChildren(...rows);
  const pickable = vis.flatMap((v) => v.pickable);
  const all = $('#rdVmAll');
  all.checked = pickable.length > 0 && pickable.every((x) => rd.portIds.has(x.pt.id));
  all.indeterminate = !all.checked && pickable.some((x) => rd.portIds.has(x.pt.id));
  all.disabled = !pickable.length;
  const servers = new Set(sg.servers.filter((s) => s.ports.some((pt) => rd.portIds.has(pt.id))).map((s) => s.id));
  $('#rdVmCount').textContent = `เลือก ${rd.portIds.size} IP · ${servers.size} / ${total} เครื่อง`;
}

function renderPresetChips() {
  const own = customPresets();
  $('#rdPresets').replaceChildren(
    h('span', { class: 'rd-tlabel' }, 'ชุดสำเร็จรูป:'),
    ...PRESETS.map((pr) => h('button', { type: 'button', class: 'chip-btn', onclick: () => applyPreset(pr) }, pr.label)),
    ...own.map((pr) => h('button', {
      type: 'button', class: 'chip-btn preset-own', title: pr.rows.map(presetRuleText).join('\n'), onclick: () => applyPreset(pr),
    }, h('span', { class: 'preset-star', 'aria-hidden': 'true' }, '★'), pr.name)),
    h('button', { type: 'button', class: 'chip-btn preset-save', title: 'เก็บ rule ที่กรอกไว้เป็น preset ไว้ใช้ครั้งหน้า', onclick: saveRowsAsPreset }, '+ บันทึกเป็น preset'));
}

// ใช้ preset หลายแถว: กรอก IP ต้นทางแถวเดียวแล้วกดปุ่มนี้ ไม่ต้องพิมพ์ซ้ำทุกแถว
$('#rdFillRemote').addEventListener('click', () => {
  const rows = [...$('#rdRows').children];
  const src = rows.map((r) => r._get().remotes).find(Boolean);
  if (!src) { toast('กรอก IP/CIDR ในแถวใดแถวหนึ่งก่อน'); return; }
  let n = 0;
  for (const r of rows) if (!r._remotes.value.trim()) { r._remotes.value = src; n++; }
  toast(n ? `ใส่ ${src} ให้อีก ${n} แถว` : 'ทุกแถวมี IP แล้ว');
});

function saveRowsAsPreset() {
  const rows = [...$('#rdRows').children].map((x) => x._get()).filter(rowFilled);
  if (!rows.length) { toast('ยังไม่มี rule ให้บันทึก — กรอก port ก่อน'); return; }
  openPresetEditor(null, rows);
}

// remote ของแถวใน preset (ถ้ามี) ใช้ก่อน ไม่งั้นใช้ IP ที่กรอกไว้ในแถวสุดท้าย
function applyPreset(pr) {
  const rowsEl = $('#rdRows');
  const rows = [...rowsEl.children];
  const onlyEmpty = rows.length === 1 && Object.values(rows[0]._get()).every((v) => !v || v === 'ingress' || v === 'tcp');
  const keepRemote = rows.length ? rows[rows.length - 1]._get().remotes : '';
  if (onlyEmpty) rows[0].remove();
  let last;
  for (const r of pr.rows) { last = ruleRow({ ...r, remotes: r.remotes || keepRemote }); rowsEl.append(last); }
  last._remotes.focus();
}

/** แก้ rule ของ group จากหน้าอื่น (หน้า VM) — ใช้หน้าต่างเดียวกับหน้านี้ จึงตรวจ plan ก่อนยืนยันเหมือนเดิม
 *  mode 'add' (ids = groupIds) | 'remove-ids' (ids = ruleIds) · onDone(applied) ถูกเรียกตอนปิดหน้าต่าง
 *  hint = { [groupId]: { name, servers } } ข้อมูลที่หน้านั้นมีอยู่แล้ว — เปิดหน้าต่างได้ทันทีโดยไม่ต้องรอโหลดทุก group */
export function editGroupRules(pid, mode, ids, onDone, hint = {}) {
  sg.projects = shell.projects;
  if (sg.active !== pid) {
    Object.assign(sg, { active: pid, groups: [], byId: new Map(), servers: [], usageKnown: false, query: '', page: 0 });
    sg.selected.clear();
    sg.expanded.clear();
    sg.pickedRules.clear();
    $('#sgSearch').value = '';
  }
  rd.hint = hint;
  rd.onDone = onDone || null;
  if (mode === 'remove-ids') openRemoveIds(ids);
  else openBuilder('add', ids);
}

function openRemoveIds(ruleIds) {
  Object.assign(rd, { mode: 'remove-ids', groupIds: [], ruleIds, plan: null, applied: false });
  const p = activeProject();
  $('#rdKicker').textContent = 'ลบ rule';
  $('#rdTitle').textContent = p ? p.name : '';
  setStep(2);
  $('#rdStep2').replaceChildren(h('div', { class: 'sg-loading' }, h('span', { class: 'spin' }), 'กำลังตรวจสอบ...'));
  renderFoot();
  rdDlg.showModal();
  makePlan();
}

function renderFoot() {
  const foot = $('#rdFoot');
  const step = [1, 2, 3].find((i) => !$(`#rdStep${i}`).hidden);
  const close = h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => rdDlg.close() }, rd.applied ? 'ปิด' : 'ยกเลิก');
  if (step === 1) {
    foot.replaceChildren(close, h('button', { type: 'button', class: 'btn btn-primary', id: 'rdNext', onclick: makePlan }, 'ตรวจสอบสิ่งที่จะเปลี่ยน', icon('check')));
  } else if (step === 2) {
    const plan = rd.plan;
    const back = rd.mode !== 'remove-ids' ? h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { setStep(1); renderFoot(); } }, '← แก้ไข') : null;
    const canApply = plan && plan.id;
    const removing = plan && plan.counts.remove > 0;
    const apply = h('button', {
      type: 'button', id: 'rdApply', class: `btn ${removing ? 'btn-danger-solid' : 'btn-primary'}`,
      disabled: !canApply || (plan.requireTyped) ? true : null, onclick: applyPlanNow,
    }, plan && rd.mode === 'detach' ? (plan.counts.remove ? `ยืนยัน เอา group ออกจาก ${plan.affectedPorts ?? plan.affectedServers} IP (${plan.affectedServers} เครื่อง)` : 'ไม่มีอะไรต้องเปลี่ยน')
      : plan && rd.mode === 'attach' ? (plan.counts.add ? `ยืนยัน ใส่ group ให้ ${plan.affectedPorts ?? plan.affectedServers} IP (${plan.affectedServers} เครื่อง)` : 'ไม่มีอะไรต้องเปลี่ยน') : plan ? (plan.counts.add && plan.counts.remove ? `ยืนยัน เพิ่ม ${plan.counts.add} / ลบ ${plan.counts.remove}` : plan.counts.add ? `ยืนยัน เพิ่ม ${plan.counts.add} rule` : plan.counts.remove ? `ยืนยัน ลบ ${plan.counts.remove} rule` : 'ไม่มีอะไรต้องเปลี่ยน') : 'ยืนยัน');
    foot.replaceChildren(...[close, h('span', { class: 'spacer' }), back, canApply ? apply : null].filter(Boolean)); // replaceChildren แปลง null เป็นข้อความ "null"
  } else {
    foot.replaceChildren(h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn btn-primary', onclick: () => rdDlg.close() }, 'เสร็จ'));
  }
}

async function makePlan() {
  const p = activeProject();
  if (!p) return;
  let body;
  if (rd.mode === 'remove-ids') {
    body = { action: 'remove-ids', ruleIds: rd.ruleIds };
  } else if (isVmMode()) {
    if (!rd.portIds.size) {
      const e = $('#rdError'); e.textContent = 'เลือกอย่างน้อย 1 IP'; e.hidden = false; return;
    }
    $('#rdError').hidden = true;
    body = { action: rd.mode, groupIds: rd.groupIds, portIds: [...rd.portIds] };
  } else {
    const rules = [...$('#rdRows').children].map((r) => r._get()).filter((r) => r.remotes || r.ports || r.description);
    if (!rules.length) {
      const e = $('#rdError'); e.textContent = 'กรอกอย่างน้อย 1 แถว (ต้องมี remote IP/CIDR)'; e.hidden = false; return;
    }
    body = { action: rd.mode, groupIds: rd.groupIds, rules };
  }
  const btn = $('#rdNext');
  if (btn) setBusy(btn, true, 'กำลังตรวจสอบ...');
  try {
    const d = await nipa('POST', `/${encodeURIComponent(p.id)}/sg/plan`, body);
    rd.plan = d.plan;
    renderPlan();
    setStep(2);
  } catch (e) {
    if (rd.mode === 'remove-ids') {
      $('#rdStep2').replaceChildren(callout('fail', e.message));
    } else {
      const el = $('#rdError'); el.textContent = e.message; el.hidden = false;
    }
  } finally {
    if (btn && btn.isConnected) setBusy(btn, false);
    renderFoot();
  }
}

function renderPlan() {
  const plan = rd.plan;
  const c = plan.counts;
  const attach = isVmMode();
  const tiles = attach ? h('div', { class: 'tiles' },
    rd.mode === 'detach'
      ? h('div', { class: 'tile remove' }, h('b', {}, `−${c.remove}`), h('span', {}, 'port ที่จะเอา group ออก'))
      : h('div', { class: 'tile add' }, h('b', {}, `+${c.add}`), h('span', {}, 'port ที่จะใส่ group')),
    h('div', { class: 'tile skip' }, h('b', {}, c.skip), h('span', {}, 'ข้าม')),
    h('div', { class: 'tile' }, h('b', {}, plan.groupCount), h('span', {}, 'groups')),
    h('div', { class: 'tile' }, h('b', {}, plan.affectedServers), h('span', {}, 'เครื่องที่ได้รับผล'))) : h('div', { class: 'tiles' },
    h('div', { class: 'tile add' }, h('b', {}, `+${c.add}`), h('span', {}, 'เพิ่ม')),
    h('div', { class: 'tile remove' }, h('b', {}, `−${c.remove}`), h('span', {}, 'ลบ')),
    h('div', { class: 'tile skip' }, h('b', {}, c.skip), h('span', {}, rd.mode === 'add' ? 'ข้าม (มีอยู่แล้ว)' : 'ข้าม (ไม่พบ)')),
    h('div', { class: 'tile' }, h('b', {}, plan.groupCount), h('span', {}, 'groups')),
    h('div', { class: 'tile' }, h('b', {}, plan.affectedServers), h('span', {}, 'เครื่องที่ได้รับผล')));

  const byGroup = new Map();
  for (const it of plan.items) {
    if (!byGroup.has(it.groupId)) byGroup.set(it.groupId, { name: it.groupName, items: [] });
    byGroup.get(it.groupId).items.push(it);
  }
  const diff = h('div', { class: 'diff' }, [...byGroup.values()].map((g) => h('div', { class: 'diff-group' },
    h('div', { class: 'diff-name' }, g.name),
    g.items.map((it) => h('div', { class: `diff-line ${it.op}` },
      h('span', { class: 'sym' }, it.op === 'add' ? '+' : it.op === 'remove' ? '−' : '='),
      h('span', { class: 'txt' }, it.text),
      it.reason ? h('span', { class: 'why' }, it.reason) : null,
      (it.warnings || []).length ? h('span', { class: 'pill fail' }, 'เสี่ยง') : null)))));

  const parts = [tiles];
  plan.warnings.forEach((w) => parts.push(callout('warn', w)));
  if (!plan.id) {
    parts.push(callout('ok', rd.mode === 'detach' ? 'เครื่องที่เลือกไม่มี group นี้แล้ว — ไม่มีอะไรต้องเปลี่ยน' : attach ? 'ทุกเครื่องที่เลือกมี group นี้อยู่แล้ว — ไม่มีอะไรต้องเปลี่ยน' : rd.mode === 'add' ? 'ทุก rule มีอยู่แล้วในทุก group ที่เลือก — ไม่มีอะไรต้องเปลี่ยน' : 'ไม่พบ rule ที่ตรงกันใน group ที่เลือก — ไม่มีอะไรต้องลบ'));
  }
  if (rd.mode === 'attach' && plan.id) parts.push(callout('warn', 'group ที่ใส่จะมีผลกับ traffic ของเครื่องทันที — group เดิมของเครื่องยังอยู่ครบ ไม่ถูกลบ'));
  parts.push(diff);
  if (plan.id && plan.requireTyped) {
    const input = h('input', {
      class: 'mono-input confirm-input', placeholder: plan.projectName, spellcheck: 'false', autocomplete: 'off',
      oninput: (e) => { const b = $('#rdApply'); if (b) b.disabled = e.target.value.trim() !== plan.projectName; },
    });
    parts.push(h('label', { class: 'confirm-box' },
      h('span', {}, 'การเปลี่ยนแปลงนี้มีความเสี่ยงหรือมีจำนวนมาก — พิมพ์ชื่อ project ', h('b', { class: 'mono' }, plan.projectName), ' เพื่อยืนยัน'),
      input));
    rd.confirmInput = input;
    setTimeout(() => input.focus(), 50);
  } else {
    rd.confirmInput = null;
  }
  if (plan.id) parts.push(h('p', { class: 'hint' }, `plan นี้ใช้ได้ภายใน 15 นาที และใช้ได้ครั้งเดียว — ระบบจะทำตามรายการด้านบนเท่านั้น`));
  $('#rdStep2').replaceChildren(...parts);
}

async function applyPlanNow() {
  const p = activeProject();
  const plan = rd.plan;
  if (!p || !plan || !plan.id || rd.busy) return;
  const btn = $('#rdApply');
  rd.busy = true;
  setBusy(btn, true, 'กำลังดำเนินการ...');
  try {
    const d = await nipa('POST', `/${encodeURIComponent(p.id)}/sg/apply`, { planId: plan.id, confirmText: rd.confirmInput ? rd.confirmInput.value.trim() : '' });
    rd.applied = true;
    renderResults(d);
    setStep(3);
    sg.pickedRules.clear();
  } catch (e) {
    $('#rdStep2').prepend(callout('fail', e.message));
    if (/หมดอายุ|ไม่พบ plan/.test(e.message)) rd.plan = { ...plan, id: null };
  } finally {
    rd.busy = false;
    if (btn.isConnected) setBusy(btn, false);
    renderFoot();
    loadAudit();
  }
}

function renderResults(d) {
  const plan = rd.plan;
  const failed = d.results.filter((r) => !r.ok);
  const parts = [
    h('div', { class: `result-banner ${failed.length ? 'partial' : 'ok'}` },
      h('span', { class: 'result-icon' }, icon(failed.length ? 'warn' : 'check')),
      h('div', {},
        h('h3', {}, failed.length ? `สำเร็จ ${d.ok} / ล้มเหลว ${failed.length}` : `สำเร็จทั้งหมด ${d.ok} รายการ`),
        h('p', {}, `ใช้เวลา ${(d.ms / 1000).toFixed(1)} วินาที · บันทึกใน audit log แล้ว`))),
  ];
  const lines = d.results.map((r) => {
    const it = plan.items[r.idx];
    return h('div', { class: `diff-line ${r.ok ? it.op : 'failed'}` },
      h('span', { class: 'sym' }, r.ok ? '✓' : '✗'),
      h('span', { class: 'txt' }, h('b', {}, it.groupName), '  ', rd.mode === 'attach' ? 'ใส่ ' : rd.mode === 'detach' ? 'เอาออก ' : it.op === 'add' ? 'เพิ่ม ' : 'ลบ ', it.text),
      r.note ? h('span', { class: 'why' }, r.note) : null,
      r.error ? h('span', { class: 'why err' }, r.error) : null);
  });
  parts.push(h('div', { class: 'diff' }, h('div', { class: 'diff-group' }, lines)));
  $('#rdStep3').replaceChildren(...parts);
}

$('#rdClose').addEventListener('click', () => rdDlg.close());
rdDlg.addEventListener('close', () => {
  if (rd.applied && sg.groups.length) loadGroups();
  rd.hint = null;
  const done = rd.onDone; // เปิดมาจากหน้าอื่น — บอกให้หน้านั้นโหลดข้อมูลใหม่
  rd.onDone = null;
  if (done) done(rd.applied);
});
rdDlg.addEventListener('cancel', (e) => { if (rd.busy) e.preventDefault(); });
$('#rdAddRow').addEventListener('click', () => {
  const rows = $('#rdRows');
  const last = rows.lastElementChild;
  const r = ruleRow({ remotes: last ? last._get().remotes : '' });
  rows.append(r);
  r.querySelector('input').focus();
});

async function loadAudit() {
  let d;
  try { d = await nipa('GET', '/audit?limit=60'); } catch { return; }
  // แสดงเฉพาะงาน security group (การเชื่อมต่อ / user / VM แสดงที่หน้าของตัวเอง)
  renderAudit($('#auditList'), d.entries.filter((e) => e.action.startsWith('sg.') && e.projectId === sg.active).slice(0, 25));
}
