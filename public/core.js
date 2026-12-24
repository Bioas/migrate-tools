/* ของกลางที่ทุกหน้าใช้ — helper DOM / dialog / toast, เรียก API, state กลางของ shell, audit, เมนู ⋯
 * ไฟล์นี้ต้องไม่ import จากไฟล์อื่น (โหลดก่อนทุกหน้า) — หน้าอื่น import จากที่นี่
 */
// ---------------------------------------------------------------- จาก app.js
export const $ = (s, el = document) => el.querySelector(s);
export const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const ICON = {
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M9 6v12M15 6v12"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 3 2 20h20L12 3zM12 10v4M12 17v.5"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
};
// ------------------------------------------------------------ helpers
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v; // ใช้กับ ICON (ค่าคงที่) เท่านั้น
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
export const icon = (name) => h('span', { html: ICON[name], style: 'display:contents' });
export async function api(url, body) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}
export function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 1800);
}
export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea', { style: 'position:fixed;opacity:0' }, text);
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  if (btn) {
    btn.classList.add('done');
    btn.replaceChildren(icon('check'));
    setTimeout(() => { btn.classList.remove('done'); btn.replaceChildren(icon('copy')); }, 1400);
  }
  toast('คัดลอกแล้ว');
}
export function copyBtn(text, label) {
  const b = h('button', { type: 'button', class: 'copy', title: 'คัดลอก', 'aria-label': `คัดลอก ${label || ''}`.trim() }, icon('copy'));
  b.addEventListener('click', () => copyText(text, b));
  return b;
}
export const pad2 = (n) => String(n).padStart(2, '0');
export function fmtTime(t) { const d = new Date(t); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; }
export function relTime(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'เมื่อสักครู่';
  if (s < 3600) return `${Math.round(s / 60)} นาทีที่แล้ว`;
  if (s < 86400) return `${Math.round(s / 3600)} ชม.ที่แล้ว`;
  return new Date(t).toLocaleString('th-TH', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function setBusy(btn, busy, label) {
  if (busy) {
    btn._children = [...btn.childNodes];
    btn.disabled = true;
    btn.replaceChildren(h('span', { class: 'spin' }), h('span', {}, label));
  } else {
    btn.disabled = false;
    if (btn._children) btn.replaceChildren(...btn._children);
  }
}
// ------------------------------------------------------------ dialog
// choose() คืน 'ok' | 'alt' | 'cancel' — alt = ปุ่มที่สาม (เช่น "แก้ไข"), wide = dialog กว้างสำหรับตาราง
// cancel = ข้อความปุ่มยกเลิก (หน้า VM detail ส่ง 'Cancel')
export function choose({ title, body, ok = 'ยืนยัน', cancel = 'ยกเลิก', danger = false, alt = null, wide = false, focus = null }) {
  const dlg = $('#dlg');
  dlg.classList.toggle('dlg-wide', wide);
  $('#dlgTitle').textContent = title;
  $('#dlgBody').replaceChildren(...[].concat(body).filter(Boolean));
  dlg.querySelector('button[value="cancel"]').textContent = cancel;
  const okBtn = $('#dlgOk');
  okBtn.textContent = ok;
  okBtn.className = `btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`;
  const altBtn = $('#dlgAlt');
  altBtn.hidden = !alt;
  altBtn.textContent = alt || '';
  dlg.returnValue = '';
  dlg.showModal();
  (focus || okBtn).focus();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue || 'cancel'), { once: true }));
}
export function ask(opts) { return choose(opts).then((v) => v === 'ok'); }
$('#dlg').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close('cancel'); });
export const callout = (kind, text) => h('div', { class: `callout ${kind}` }, icon(kind === 'ok' ? 'check' : 'warn'), h('span', {}, text));

// ---------------------------------------------------------------- จาก shell.js
export const shell = { projects: [], settings: null, system: null, page: null, pid: null };
// ใช้เมื่อโหลดค่าตั้งค่าจาก server ไม่ได้
export const FALLBACK_SETTINGS = {
  zabbix: { service: 'agent', version: '7.0', sshUser: 'ubuntu', sshPort: 22, agentServer: '', agentServerActive: '', firewall: 'auto', useCentralProxy: false, centralProxyHost: '202.94.168.100', centralProxyName: 'zabbix-proxy-01', proxyServer: 'stargazer.nipa.cloud', proxyMode: 'active', encryption: 'psk' },
  vm: { ipPreference: 'private', hideStopped: false },
  projects: {},
};
const PROJECT_OVERRIDES = ['agentServer', 'agentServerActive', 'proxyServer', 'sshUser'];
export const currentPage = () => shell.page;
export const shellSettings = () => shell.settings;
export function effectiveSettings(pid) {
  const s = shell.settings || FALLBACK_SETTINGS;
  const z = { ...s.zabbix };
  const o = (pid && s.projects[pid]) || {};
  for (const k of PROJECT_OVERRIDES) if (o[k]) z[k] = o[k];
  return z;
}
export function effectiveIpPreference(pid) {
  const s = shell.settings || FALLBACK_SETTINGS;
  const o = (pid && s.projects[pid]) || {};
  return o.ipPreference || s.vm.ipPreference;
}
export const projectById = (id) => shell.projects.find((p) => p.id === id) || null;
export const projectHref = (pid, tab = 'zabbix') => `#/p/${encodeURIComponent(pid)}/${tab}`;

// ---------------------------------------------------------------- จาก sg.js
export async function nipa(method, url, body) {
  const res = await fetch(`/api/nipa${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const e = new Error((data && data.error) || `HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}
// ------------------------------------------------------------ audit
const AUDIT_LABEL = {
  connect: 'เชื่อมต่อ', 'sg.add': 'เพิ่ม rule', 'sg.remove-match': 'ลบ rule (ตรงกัน)', 'sg.remove-ids': 'ลบ rule', 'sg.attach': 'ใส่ group ให้เครื่อง', 'sg.detach': 'เอา group ออกจากเครื่อง', 'sg.create': 'สร้าง group', 'sg.delete': 'ลบ group',
  'quota.set': 'ปรับ quota', 'member.add': 'เพิ่ม user', 'member.roles': 'แก้ role ของ user', 'member.remove': 'เอา user ออก',
  'vm.start': 'เปิดเครื่อง', 'vm.stop': 'ปิดเครื่อง', 'vm.reboot': 'รีบูต', 'vm.shelve': 'พักเครื่อง', 'vm.unshelve': 'เลิกพักเครื่อง',
  'vm.lock': 'ล็อกเครื่อง', 'vm.unlock': 'ปลดล็อกเครื่อง', 'vm.rename': 'แก้ชื่อ / คำอธิบาย', 'vm.resize': 'เปลี่ยน spec',
  'vm.confirm-resize': 'ยืนยัน spec ใหม่', 'vm.revert-resize': 'ย้อน spec กลับ', 'vm.console': 'เปิด console',
  'vm.sg-add': 'ใส่ security group', 'vm.sg-remove': 'เอา security group ออก', 'vm.fip-associate': 'ผูก floating IP',
  'vm.fip-allocate': 'ขอ floating IP ใหม่', 'vm.fip-disassociate': 'ปลด floating IP', 'vm.meta-set': 'แก้ metadata',
  'vm.meta-delete': 'ลบ metadata', 'vm.delete': 'ลบเครื่อง',
};
// ชื่อคำสั่ง VM ภาษาอังกฤษ (หน้า VM detail ใช้ภาษาอังกฤษ)
const AUDIT_LABEL_EN = {
  'vm.start': 'Start', 'vm.stop': 'Stop', 'vm.reboot': 'Reboot', 'vm.shelve': 'Shelve', 'vm.unshelve': 'Unshelve',
  'vm.lock': 'Lock', 'vm.unlock': 'Unlock', 'vm.rename': 'Rename / description', 'vm.resize': 'Resize',
  'vm.confirm-resize': 'Confirm resize', 'vm.revert-resize': 'Revert resize', 'vm.console': 'Open console',
  'vm.sg-add': 'Attach security group', 'vm.sg-remove': 'Detach security group', 'vm.fip-associate': 'Attach public IP',
  'vm.fip-allocate': 'Allocate public IP', 'vm.fip-disassociate': 'Detach public IP', 'vm.meta-set': 'Set metadata',
  'vm.meta-delete': 'Delete metadata', 'vm.delete': 'Delete instance',
};
function relTimeEn(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// lang: 'en' ใช้กับหน้า VM detail (หน้าอื่นเป็นภาษาไทยตามเดิม)
export function renderAudit(ul, entries, { lang = 'th' } = {}) {
  const en = lang === 'en';
  if (!entries.length) { ul.replaceChildren(h('li', { class: 'audit-empty' }, en ? 'No changes yet' : 'ยังไม่มีการเปลี่ยนแปลง')); return; }
  ul.replaceChildren(...entries.map((e) => {
    const s = e.summary;
    const head = h('summary', {},
      h('span', { class: `a-dot ${s && s.failed ? 'fail' : (s && s.unverified) || e.action === 'connect' ? 'muted' : 'ok'}` }),
      h('span', { class: 'a-main' },
        h('b', {}, (en && AUDIT_LABEL_EN[e.action]) || AUDIT_LABEL[e.action] || e.action),
        // ภาษาอังกฤษ: แสดงชื่อเครื่อง (ข้อความรายละเอียดที่บันทึกไว้เป็นภาษาไทย อยู่ในส่วนที่กางออก)
        s && e.action.startsWith('vm.') && en ? h('span', { class: 'a-sum' }, `${[...new Set((e.changes || []).map((x) => x.group))].join(', ')}${s.failed ? ' · failed' : ''}`)
          : s && e.action.startsWith('vm.') ? h('span', { class: 'a-sum' }, `${(e.changes || []).map((x) => x.rule).join(', ')}${s.failed ? ' · ล้มเหลว' : ''}`)
          : s && e.action === 'quota.set' ? h('span', { class: 'a-sum' }, `${(e.changes || []).map((x) => x.group).join(', ')}${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}${s.unverified ? ` · ยืนยันผลไม่ได้ ${s.unverified}` : ''}`)
          : s && e.action.startsWith('member.') ? h('span', { class: 'a-sum' }, `${[...new Set((e.changes || []).map((x) => x.group))].join(', ')}${s.add ? ` · +${s.add} role` : ''}${s.remove ? ` · −${s.remove} role` : ''}${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}`)
          : s && (e.action === 'sg.create' || e.action === 'sg.delete') ? h('span', { class: 'a-sum' }, `${(e.changes || []).filter((x) => x.ok).map((x) => x.group).join(', ')}${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}`)
          : s && e.action === 'sg.detach' ? h('span', { class: 'a-sum' }, `−${s.remove} port · ${s.groups} group${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}`)
          : s && e.action === 'sg.attach' ? h('span', { class: 'a-sum' }, `${s.add} port · ${s.groups} group${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}`)
          : s ? h('span', { class: 'a-sum' }, `${s.add ? `+${s.add} ` : ''}${s.remove ? `−${s.remove} ` : ''}ใน ${s.groups} group${s.failed ? ` · ล้มเหลว ${s.failed}` : ''}`) : null,
        h('small', {}, `${e.projectName} · ${e.nipaUser}${e.webUser && e.webUser !== 'local' ? ` (${e.webUser})` : ''} · ${(en ? relTimeEn : relTime)(Date.parse(e.at))}`)));
    if (!e.changes) return h('li', {}, h('details', {}, head));
    return h('li', {}, h('details', {}, head, h('div', { class: 'a-changes' }, e.changes.map((c) => h('div', { class: `a-ch ${c.ok ? '' : 'fail'}` },
      h('span', {}, c.ok ? (c.op === 'add' || c.op === 'attach' ? '+' : c.op === 'update' ? '•' : '−') : c.unverified ? '?' : '✗'), h('span', {}, `${c.group}: ${c.rule}`), c.error ? h('em', {}, c.error) : null)))));
  }));
}

// ---------------------------------------------------------------- จาก members.js
// ------------------------------------------------------------ เมนู ⋯ ของแต่ละแถว
// ใช้ element เดียววางแบบ fixed บน body — ไม่ถูกตัดโดยตารางที่ scroll ได้
export const MENU_ICON = {
  edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg>',
  remove: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M16 11h5"/></svg>',
};
const rowMenu = { el: null, btn: null };
export function closeRowMenu({ focus = false } = {}) {
  if (!rowMenu.el) return;
  rowMenu.el.remove();
  rowMenu.btn.setAttribute('aria-expanded', 'false');
  rowMenu.btn.classList.remove('open');
  if (focus) rowMenu.btn.focus();
  rowMenu.el = null;
  rowMenu.btn = null;
}
export function toggleRowMenu(btn, entries) {
  const same = rowMenu.btn === btn;
  closeRowMenu();
  if (same) return;
  const el = h('div', { class: 'rmenu', role: 'menu' }, entries.map((e) => (e === '-'
    ? h('div', { class: 'rmenu-sep', role: 'separator' })
    : h('button', {
      type: 'button', role: 'menuitem', class: `rmenu-item ${e.danger ? 'danger' : ''}`.trim(), disabled: Boolean(e.disabled), title: e.disabled || null,
      onclick: () => { closeRowMenu(); e.run(); },
    },
    h('span', { class: 'rmenu-ic', html: e.icon }),
    h('span', { class: 'rmenu-text' }, h('span', {}, e.label), e.disabled ? h('small', {}, e.disabled) : null)))));
  document.body.append(el);
  // ใต้ปุ่ม ชิดขวา — ถ้าล้นจอด้านล่างให้เปิดขึ้นด้านบน
  const r = btn.getBoundingClientRect();
  const top = r.bottom + 6 + el.offsetHeight > innerHeight - 8 ? Math.max(8, r.top - el.offsetHeight - 6) : r.bottom + 6;
  el.style.top = `${top}px`;
  el.style.left = `${Math.max(8, Math.min(r.right - el.offsetWidth, innerWidth - el.offsetWidth - 8))}px`;
  btn.setAttribute('aria-expanded', 'true');
  btn.classList.add('open');
  Object.assign(rowMenu, { el, btn });
  const first = el.querySelector('.rmenu-item:not(:disabled)');
  if (first) first.focus();
}
document.addEventListener('mousedown', (e) => {
  if (rowMenu.el && !rowMenu.el.contains(e.target) && !rowMenu.btn.contains(e.target)) closeRowMenu();
});
document.addEventListener('keydown', (e) => {
  if (!rowMenu.el) return;
  if (e.key === 'Escape') { e.preventDefault(); closeRowMenu({ focus: true }); return; }
  if (e.key === 'Tab') { closeRowMenu(); return; }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
  e.preventDefault();
  const items = $$('.rmenu-item:not(:disabled)', rowMenu.el);
  if (!items.length) return;
  const i = items.indexOf(document.activeElement);
  let next;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if (i < 0) next = e.key === 'ArrowDown' ? 0 : items.length - 1;
  else next = (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
  items[next].focus();
});
window.addEventListener('resize', () => closeRowMenu());
document.addEventListener('scroll', (e) => { if (rowMenu.el && !rowMenu.el.contains(e.target)) closeRowMenu(); }, true);

