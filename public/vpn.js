/* สถานะ VPN + ป้ายบอกว่าหน้า / ปุ่มไหนต้องต่อ VPN — ข้อมูลจาก GET /api/vpn (lib/vpn.js)
 *
 *   - ชิปบนแถบบน (#vpnChip): บอกสถานะ VPN ตลอดเวลา · คลิกดูรายละเอียด (ปลายทางที่ตรวจ + ฟังก์ชันแยกตามหน้า)
 *   - แถบเตือนใต้แถบบน (#vpnBanner): แสดงเมื่อหน้านั้นมีฟังก์ชันที่ต้องใช้ VPN แต่ตอนนี้ยังไปไม่ถึงปลายทาง
 *   - ปุ่มที่มี data-vpn="<id ฟังก์ชัน>" ได้ป้าย VPN · ถ้ายังไม่พร้อม กดแล้วจะถามก่อน (ยังกดทำต่อได้ — ผลตรวจอาจคลาดเคลื่อน)
 */
import { $, $$, api, choose, effectiveIpPreference, fmtTime, h, icon, shell } from './core.js';

export const vpn = { data: null, error: null, busy: false };

const POLL_UP_MS = 20000; // ต่ออยู่แล้ว — ตรวจห่างได้
const POLL_WAIT_MS = 8000; // ยังไม่ต่อ / ไม่ครบ — ตรวจถี่ขึ้นเพื่อให้เห็นทันทีที่ต่อสำเร็จ
const STALE_MS = 10000;

const PAGE_LABEL = { home: 'Projects', vms: 'VM', zabbix: 'Zabbix', sg: 'Security Groups', members: 'User', settings: 'ตั้งค่า' };
const PAGE_ORDER = ['home', 'vms', 'zabbix', 'sg', 'members', 'settings'];
const CHIP_TEXT = {
  checking: 'กำลังตรวจ VPN…',
  up: 'VPN เชื่อมต่อแล้ว',
  lan: 'อยู่ในเครือข่ายภายใน',
  warn: 'VPN เข้าถึงไม่ครบ',
  down: 'ยังไม่ได้ต่อ VPN',
  idle: 'ไม่พบการต่อ VPN',
  error: 'ตรวจ VPN ไม่ได้',
};

// ------------------------------------------------------------ ฟังก์ชันไหนต้องใช้ VPN ตอนนี้
// IPv4 วงภายใน / CGNAT / link-local และ IPv6 ULA — ตรงกับ lib/vpn.js (ipKind)
function privateHost(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host);
}

// SSH ไปเครื่องใน project: ต้องใช้ VPN เมื่อ IP ที่ใช้เป็น IP ภายใน — host เดี่ยวดูจากช่องที่กรอก/เลือก, หลายเครื่องดูจากตั้งค่า "IP ที่ใช้ SSH"
function sshNeedsVpn() {
  const host = $('#form') && $('#form').elements.host;
  const v = host && !host.disabled ? host.value.trim() : '';
  return v ? privateHost(v) : effectiveIpPreference(shell.pid) === 'private';
}

const needsVpn = (f) => (f.ssh ? sshNeedsVpn() : f.needsVpn);
const functionById = (id) => (vpn.data ? vpn.data.functions.find((f) => f.id === id) || null : null);
const targetById = (id) => (vpn.data ? vpn.data.targets.find((t) => t.id === id) || null : null);

/** ฟังก์ชันที่ต้องใช้ VPN แต่ยังไปไม่ถึง (ฟังก์ชันที่ยังไม่ได้ตั้งค่าไม่นับ — ไม่มีอะไรให้ไป) */
const isBlocked = (f) => f.configured !== false && needsVpn(f) && !f.ready;

/** เหตุผลสั้น ๆ ว่าทำไมยังไม่พร้อม */
function reasonOf(f) {
  if (f.ssh) return vpn.data.hasAdapter ? 'ต่อ VPN แล้ว แต่ยังเข้าเครือข่ายภายในไม่ได้' : 'ไม่พบการต่อ VPN';
  return f.needs.map(targetById).filter((t) => t && !t.reachable).map((t) => `${t.label} ${t.host}:${t.port} → ${t.error || 'ไปไม่ถึง'}`).join(' · ');
}

// ------------------------------------------------------------ ชิปบนแถบบน
function chipKey() {
  const d = vpn.data;
  if (vpn.error && !d) return 'error';
  if (!d) return 'checking';
  return d.state === 'up' && d.via === 'lan' ? 'lan' : d.state;
}

function renderChip() {
  const chip = $('#vpnChip');
  const key = chipKey();
  const d = vpn.data;
  chip.dataset.state = key;
  chip.classList.toggle('busy', vpn.busy);
  $('#vpnChipText').textContent = CHIP_TEXT[key];
  chip.title = [
    CHIP_TEXT[key],
    d && d.adapters.length ? `ตรวจพบ: ${d.adapters.map((a) => a.description).join(', ')}` : null,
    d ? `ตรวจล่าสุด ${fmtTime(d.checkedAt)}` : vpn.error,
    'คลิกเพื่อดูรายละเอียด',
  ].filter(Boolean).join('\n');
}

// ------------------------------------------------------------ ป้ายบนปุ่ม (data-vpn)
function renderMarks() {
  for (const el of $$('[data-vpn]')) {
    if (el._title0 === undefined) el._title0 = el.getAttribute('title') || '';
    const f = functionById(el.dataset.vpn);
    const needs = Boolean(f) && needsVpn(f);
    const blocked = needs && !f.ready && f.configured !== false;
    el.classList.toggle('needs-vpn', needs);
    el.classList.toggle('vpn-blocked', blocked);
    const tip = blocked ? `ต้องต่อ VPN — ตอนนี้ยังไปไม่ถึงปลายทาง (${reasonOf(f)})` : needs ? 'ฟังก์ชันนี้ต้องต่อ VPN' : '';
    const title = [el._title0, tip].filter(Boolean).join(' — ');
    if (title) el.setAttribute('title', title);
    else el.removeAttribute('title');
  }
}

// ------------------------------------------------------------ แถบเตือนของหน้า
function renderBanner() {
  const el = $('#vpnBanner');
  const d = vpn.data;
  const list = d ? d.functions.filter((f) => f.page === shell.page && isBlocked(f)) : [];
  el.hidden = !list.length;
  if (!list.length) { el.replaceChildren(); return; }
  el.dataset.state = d.state;
  el.replaceChildren(
    icon('warn'),
    h('div', { class: 'vpn-banner-text' },
      h('b', {}, d.state === 'down' ? 'ยังไม่ได้ต่อ VPN' : 'ต่อ VPN แล้ว แต่ไปถึงปลายทางไม่ครบ'),
      h('span', {}, 'หน้านี้มีฟังก์ชันที่ต้องใช้ VPN:'),
      h('ul', {}, list.map((f) => h('li', {}, f.label, h('small', {}, reasonOf(f)))))),
    h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: showVpnDetails }, 'ดูสถานะ VPN'));
}

// ------------------------------------------------------------ หน้าต่างรายละเอียด
function statusLine(d) {
  const names = d.adapters.map((a) => a.description).join(', ');
  if (d.state === 'up' && d.via === 'lan') return ['ok', 'เข้าถึงเครือข่ายภายในได้โดยไม่ต้องผ่าน VPN (เช่น อยู่ในวงออฟฟิศ)'];
  if (d.state === 'up') return ['ok', `เชื่อมต่อ VPN แล้ว${names ? ` (${names})` : ''} — ฟังก์ชันที่ต้องใช้ VPN พร้อมใช้งาน`];
  if (d.state === 'warn') {
    return ['warn', d.hasAdapter ? `ตรวจพบ VPN (${names}) แต่ยังไปถึงบางปลายทางไม่ได้ — ตรวจ route / สิทธิ์ของบัญชี VPN / firewall` : 'ไปถึงปลายทางที่ต้องใช้ VPN ได้ไม่ครบ'];
  }
  if (d.state === 'down') return ['fail', 'ยังไม่ได้ต่อ VPN — เปิดโปรแกรม VPN แล้วเชื่อมต่อก่อนใช้ฟังก์ชันที่มีป้าย VPN'];
  return ['warn', 'ไม่พบการต่อ VPN และยังไม่มีปลายทางภายในที่ตั้งค่าไว้ให้ตรวจ'];
}

const KIND_TEXT = { vpn: 'ภายใน (ต้องใช้ VPN)', public: 'สาธารณะ', local: 'เครื่องนี้' };

function targetsTable(d) {
  return h('table', { class: 'vpn-table' },
    h('thead', {}, h('tr', {}, ['ปลายทาง', 'ที่อยู่', 'ชนิด', 'ผลตรวจ'].map((t) => h('th', {}, t)))),
    h('tbody', {}, d.targets.map((t) => h('tr', {},
      h('td', {}, t.label),
      h('td', { class: 'mono' }, `${t.host}:${t.port}`),
      h('td', {}, KIND_TEXT[t.kind] || t.kind, t.dnsFailed ? h('small', {}, ' · resolve ชื่อไม่ได้') : null),
      h('td', {}, t.reachable
        ? h('span', { class: 'pill ok' }, `ถึงแล้ว · ${t.ms} ms`, t.note ? h('small', {}, ` · ${t.note}`) : null)
        : h('span', { class: 'pill fail' }, t.error || 'ไปไม่ถึง'))))));
}

function functionsList(d) {
  const pill = (f) => {
    if (f.configured === false) return h('span', { class: 'pill neutral' }, 'ยังไม่ได้ตั้งค่า');
    if (f.ssh) return h('span', { class: `pill ${f.ready ? 'ok' : 'warn'}` }, 'ต้องใช้ VPN เมื่อเป็น IP ภายใน');
    if (!f.needsVpn) return h('span', { class: `pill ${f.ready ? 'neutral' : 'fail'}` }, f.ready ? 'ไม่ต้องใช้ VPN' : 'ไม่ต้องใช้ VPN · แต่ไปไม่ถึง API');
    return h('span', { class: `pill ${f.ready ? 'ok' : 'fail'}` }, f.ready ? 'ต้องใช้ VPN · พร้อม' : 'ต้องใช้ VPN · ยังไม่พร้อม');
  };
  return h('div', { class: 'vpn-pages' }, PAGE_ORDER.map((page) => {
    const fs = d.functions.filter((f) => f.page === page);
    if (!fs.length) return null;
    return h('section', { class: `vpn-page${shell.page === page ? ' here' : ''}` },
      h('h4', {}, PAGE_LABEL[page], shell.page === page ? h('small', {}, ' · หน้าปัจจุบัน') : null),
      h('ul', {}, fs.map((f) => h('li', {}, h('span', {}, f.label), pill(f)))));
  }));
}

function detailsBody() {
  const d = vpn.data;
  if (!d) return [h('p', {}, vpn.error ? `ตรวจสถานะ VPN ไม่ได้: ${vpn.error}` : 'กำลังตรวจ…')];
  const [kind, text] = statusLine(d);
  return [
    h('div', { class: `callout ${kind}` }, icon(kind === 'ok' ? 'check' : 'warn'), h('span', {}, text)),
    h('h4', { class: 'vpn-h' }, 'ปลายทางที่ตรวจ'),
    targetsTable(d),
    h('h4', { class: 'vpn-h' }, 'ฟังก์ชันที่ต้องใช้ VPN แยกตามหน้า'),
    functionsList(d),
    h('p', { class: 'vpn-foot' }, `ตรวจเมื่อ ${fmtTime(d.checkedAt)} · ตรวจซ้ำอัตโนมัติทุก ${Math.round((d.state === 'up' ? POLL_UP_MS : POLL_WAIT_MS) / 1000)} วินาที · ตัดสินจาก "ไปถึงปลายทางได้ไหม" เป็นหลัก`),
  ];
}

export async function showVpnDetails() {
  for (;;) {
    const r = await choose({ title: 'สถานะ VPN', body: detailsBody(), ok: 'ตรวจใหม่', cancel: 'ปิด', wide: true });
    if (r !== 'ok') return;
    await vpnRefresh(true);
  }
}

// ------------------------------------------------------------ ถามก่อนกดปุ่มที่ยังไปไม่ถึงปลายทาง
let bypass = null;
document.addEventListener('click', (e) => {
  const el = e.target.closest ? e.target.closest('.vpn-blocked') : null;
  if (!el || el === bypass || el.disabled) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const f = functionById(el.dataset.vpn);
  choose({
    title: 'ยังไม่ได้ต่อ VPN',
    body: [h('p', {}, `“${f.label}” ต้องใช้ VPN แต่ตอนนี้ยังไปไม่ถึงปลายทาง`), h('p', { class: 'vpn-why' }, reasonOf(f)), h('p', {}, 'ลองทำต่อเลยไหม? อาจเชื่อมต่อไม่สำเร็จหรือรอจนหมดเวลา')],
    ok: 'ทำต่อ', alt: 'ดูสถานะ VPN', cancel: 'ยกเลิก',
  }).then((r) => {
    if (r === 'alt') { showVpnDetails(); return; }
    if (r !== 'ok') return;
    bypass = el;
    el.click();
    bypass = null;
  });
}, true);

// ------------------------------------------------------------ ดึงข้อมูล / วนตรวจ
let inflight = null;
let timer = null;

/** ตรวจ + อัปเดตหน้าจอ · force = ให้ server ข้ามผลที่จำไว้ */
export function vpnRefresh(force = false) {
  if (inflight && !force) return inflight;
  vpn.busy = force || !vpn.data; // ตรวจเบื้องหลังตามรอบไม่ต้องให้ชิปกะพริบ
  renderChip();
  const p = api(`/api/vpn${force ? '?refresh=1' : ''}`)
    .then((d) => { vpn.data = d; vpn.error = null; })
    .catch((e) => { vpn.error = e.message; vpn.data = null; })
    .finally(() => {
      vpn.busy = false;
      if (inflight === p) inflight = null;
      vpnApply();
      schedule();
    });
  inflight = p;
  return p;
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => { if (document.hidden) schedule(); else vpnRefresh(); }, vpn.data && vpn.data.state === 'up' ? POLL_UP_MS : POLL_WAIT_MS);
}

/** วาดใหม่จากข้อมูลล่าสุด — เรียกเมื่อเปลี่ยนหน้า / เปลี่ยนเครื่องที่เลือก (ไม่เรียก server) */
export function vpnApply() {
  renderChip();
  renderMarks();
  renderBanner();
}

/** เปลี่ยนหน้า: วาดใหม่ทันที ถ้าข้อมูลเก่าแล้วตรวจซ้ำด้วย */
export function vpnPageChanged() {
  vpnApply();
  if (!vpn.data || Date.now() - Date.parse(vpn.data.checkedAt) > STALE_MS) vpnRefresh();
}

export function vpnStart() {
  $('#vpnChip').addEventListener('click', showVpnDetails);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) vpnRefresh(); });
  window.addEventListener('online', () => vpnRefresh(true));
  window.addEventListener('offline', () => vpnRefresh(true));
  // ฟอร์ม SSH ของหน้า Zabbix: เลือก / พิมพ์ host แล้วป้ายต้องเปลี่ยนตาม (host ถูกเติมด้วยโค้ดตอนเลือกเครื่อง จึงดักที่ click ด้วย)
  const form = $('#form');
  const later = () => setTimeout(renderMarksAndBanner, 0);
  form.addEventListener('input', later);
  form.addEventListener('click', later);
  vpnRefresh();
}

function renderMarksAndBanner() {
  if (shell.page !== 'zabbix') return;
  renderMarks();
  renderBanner();
}
