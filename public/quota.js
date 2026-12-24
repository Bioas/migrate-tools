/* โควตาของ project — ดูยอดใช้ (Nipa API) และเพิ่ม / ลดโควตาผ่านเครื่อง admin (openstack CLI)
 * ES module — helper มาจาก core.js, อยู่ในหน้า VM (vms.js เรียก quotaOpen / quotaReload)
 */
import { $, ask, callout, choose, h, nipa, renderAudit, setBusy, toast } from './core.js';
import { projectLost } from './shell.js';

const qt = { pid: null, data: null, error: null, loading: false, applying: false };
const OPEN_KEY = 'ops-console:quota-open';

export function quotaOpen(pid) {
  if (qt.pid !== pid) Object.assign(qt, { pid, data: null, error: null });
  loadQuota();
}

export const quotaReload = () => loadQuota();

async function loadQuota() {
  const pid = qt.pid;
  if (!pid) return;
  qt.loading = true;
  render();
  loadQuotaAudit();
  try {
    const d = await nipa('GET', `/${encodeURIComponent(pid)}/quota`);
    if (pid === qt.pid) { qt.data = d; qt.error = null; }
  } catch (e) {
    if (pid !== qt.pid) return;
    if (e.status === 401) { projectLost(pid, e.message); return; }
    qt.error = e.message;
  } finally {
    if (pid === qt.pid) {
      qt.loading = false;
      render();
    }
  }
}

async function loadQuotaAudit() {
  const pid = qt.pid;
  let d;
  try { d = await nipa('GET', '/audit?limit=200'); } catch { return; }
  if (pid !== qt.pid) return;
  renderAudit($('#qtAudit'), d.entries.filter((e) => e.action === 'quota.set' && e.projectId === pid).slice(0, 20));
}

const num = (n) => n.toLocaleString('en-US');
const limitText = (n) => (n < 0 ? 'ไม่จำกัด' : num(n));

function meter(it) {
  const pct = it.limit < 0 || it.used == null ? 0 : it.limit === 0 ? (it.used ? 100 : 0) : Math.min(100, (it.used / it.limit) * 100);
  return h('div', { class: 'qt-item' },
    h('div', { class: 'qt-line' },
      h('span', {}, it.label),
      h('span', { class: 'qt-val' }, `${it.used == null ? '—' : num(it.used)} / ${limitText(it.limit)}${it.unit ? ` ${it.unit}` : ''}`)),
    h('div', { class: `qt-bar ${pct > 90 ? 'full' : ''}`.trim() }, h('i', { style: `width:${pct}%` })));
}

// Volume: ภาพรวม + แยกตาม volume type (พับไว้)
function cardBody(s) {
  if (s.error) return [callout('warn', `โหลดโควตาไม่ได้: ${s.error}`)];
  if (!s.items.length) return [h('p', { class: 'hint' }, 'ไม่มีข้อมูลโควตา')];
  const main = s.items.filter((i) => !i.volumeType);
  const types = [...new Set(s.items.map((i) => i.volumeType).filter(Boolean))];
  return [
    h('div', { class: 'qt-items' }, main.map(meter)),
    ...types.map((t) => h('details', { class: 'qt-type' },
      h('summary', {}, t),
      h('div', { class: 'qt-items' }, s.items.filter((i) => i.volumeType === t).map(meter)))),
  ];
}

function render() {
  const d = qt.data;
  $('#qtMeta').textContent = qt.applying ? 'กำลังปรับ quota บนเครื่อง admin…' : qt.loading ? 'กำลังโหลด…' : d ? 'ใช้อยู่ / โควตา' : '';
  const note = $('#qtNote');
  note.hidden = !(qt.error || (d && !d.adminConfigured));
  if (!note.hidden) {
    note.replaceChildren(qt.error
      ? callout('fail', qt.error)
      : callout('warn', 'ดูโควตาได้อย่างเดียว — การเพิ่ม / ลดต้องตั้งค่าเครื่อง admin ในหน้าตั้งค่า → "เครื่อง admin" ก่อน'));
  }
  $('#qtGrid').replaceChildren(...(d ? d.services : []).map((s) => h('section', { class: 'qt-card', 'aria-label': s.title },
    h('div', { class: 'qt-card-head' },
      h('h3', {}, s.title),
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', disabled: qt.applying || !s.items.some((i) => i.flag),
        onclick: () => (d.adminConfigured ? editService(s) : (location.hash = '#/settings/admin')),
      }, 'ปรับ quota')),
    ...cardBody(s))));
}

// ------------------------------------------------------------ แก้ค่า -> ตรวจ -> ยืนยัน -> รัน
// ก้าวของปุ่ม − / + ตามขนาดของรายการ
const STEP = { gigabytes: 100, backup_gigabytes: 100, ram: 8, port: 10, security_group_rule: 10 };
const unitText = (u) => (u ? ` ${u}` : '');

// 1 รายการ = ชื่อ + ยอดใช้ (แถบเทียบกับค่าใหม่) | − ช่องตัวเลข + | ไม่จำกัด
function editRow(it, draft, onChange) {
  const name = `${it.label} ${it.volumeType || ''}`.trim();
  const floor = it.used == null ? 0 : Math.ceil(it.used);
  const step = STEP[it.volumeType ? it.apiKey.slice(0, -it.volumeType.length - 1) : it.apiKey] || 1;
  const input = h('input', { type: 'number', step: '1', min: String(floor), class: 'qt-num', 'aria-label': name });
  const unlimited = h('input', { type: 'checkbox', 'aria-label': `${name} ไม่จำกัด` });
  const minus = h('button', { type: 'button', class: 'qt-step', 'aria-label': `ลด ${name}`, title: `ลด ${num(step)}` }, '−');
  const plus = h('button', { type: 'button', class: 'qt-step', 'aria-label': `เพิ่ม ${name}`, title: `เพิ่ม ${num(step)}` }, '+');
  const delta = h('span', { class: 'qt-delta' });
  const info = h('small', { class: 'qt-info' });
  const fill = h('i');
  const bar = h('div', { class: 'qt-bar' }, fill);
  const row = h('div', { class: 'qt-row' },
    h('div', { class: 'qt-name' }, h('div', { class: 'qt-title' }, h('b', {}, it.label), delta), info, bar),
    h('div', { class: 'qt-ctl' },
      h('div', { class: 'qt-stepper' }, minus, input, plus),
      h('label', { class: 'qt-inf' }, unlimited, h('span', {}, 'ไม่จำกัด'))));

  const value = draft.has(it.key) ? draft.get(it.key) : it.limit;
  unlimited.checked = value === -1;
  input.value = value === -1 || Number.isNaN(value) ? '' : String(value);
  const current = () => (unlimited.checked ? -1 : input.value.trim() === '' ? NaN : Number(input.value));

  const paint = () => {
    const v = current();
    const changed = v !== it.limit;
    const bad = !Number.isInteger(v) || v < -1 || (v >= 0 && v < floor && changed);
    input.disabled = unlimited.checked;
    minus.disabled = unlimited.checked || !(v > floor);
    plus.disabled = unlimited.checked;
    input.placeholder = unlimited.checked ? '∞' : '';
    row.classList.toggle('changed', changed && !bad);
    row.classList.toggle('bad', bad);
    info.textContent = bad && Number.isInteger(v) && v >= 0 ? `ต่ำกว่าที่ใช้อยู่ (${num(floor)}${unitText(it.unit)})`
      : bad ? 'กรอกเป็นจำนวนเต็ม'
        : `${it.used == null ? 'ไม่ทราบยอดใช้' : `ใช้อยู่ ${num(it.used)}`} · เดิม ${limitText(it.limit)}${it.limit < 0 ? '' : unitText(it.unit)}`;
    delta.hidden = !changed || bad;
    if (!delta.hidden) {
      const up = v < 0 || (it.limit >= 0 && v > it.limit);
      delta.className = `qt-delta ${up ? 'up' : 'down'}`;
      delta.textContent = v < 0 ? '→ ไม่จำกัด' : it.limit < 0 ? `→ ${num(v)}` : `${up ? '+' : '−'}${num(Math.abs(v - it.limit))}`;
    }
    const pct = v < 0 || it.used == null || !(v >= 0) ? 0 : v === 0 ? (it.used ? 100 : 0) : Math.min(100, (it.used / v) * 100);
    fill.style.width = `${pct}%`;
    bar.classList.toggle('full', pct > 90);
  };
  const changed = () => { paint(); onChange(); };
  const nudge = (d) => {
    const v = current();
    input.value = String(Math.max(floor, (Number.isFinite(v) ? v : Math.max(it.limit, floor)) + d));
    changed();
  };
  minus.addEventListener('click', () => nudge(-step));
  plus.addEventListener('click', () => nudge(step));
  input.addEventListener('input', changed);
  unlimited.addEventListener('change', () => {
    input.value = unlimited.checked ? '' : String(it.limit < 0 ? floor : it.limit);
    changed();
  });
  paint();
  // คืน null = ไม่เปลี่ยน · NaN = กรอกไม่ถูก
  const get = () => { const v = current(); return v === it.limit ? null : v; };
  return { it, row, read: get };
}

// ctx = { title, base, extra, services, alive, busy } — ใช้ร่วมกันทั้ง project ที่เปิดอยู่ และ project อื่น
function editService(service) {
  const pid = qt.pid;
  return editQuota({
    title: service.title,
    base: `/${encodeURIComponent(pid)}/quota`,
    extra: {},
    services: [service],
    alive: () => pid === qt.pid,
    busy: (on) => { qt.applying = on; render(); },
    done: () => { if (pid === qt.pid) loadQuota(); },
  });
}

async function editQuota(ctx) {
  const items = ctx.services.flatMap((s) => s.items.filter((i) => i.flag));
  const draft = new Map();
  let error = null;
  for (;;) {
    const count = h('p', { class: 'qt-count', role: 'status' });
    let rows = [];
    const tally = () => {
      const n = rows.filter((r) => r.read() !== null).length;
      count.textContent = n ? `แก้ไว้ ${n} รายการ — กด “ตรวจสอบ” เพื่อดูคำสั่งก่อนยืนยัน` : 'ยังไม่ได้เปลี่ยนค่า';
      count.classList.toggle('on', n > 0);
    };
    rows = items.map((it) => editRow(it, draft, tally));
    tally();
    const groups = ctx.services.map((sv) => {
      const mine = rows.filter((r) => r.it.service === sv.service);
      const types = [...new Set(mine.map((r) => r.it.volumeType || ''))];
      return h('section', { class: 'qt-group' },
        ctx.services.length > 1 ? h('h4', {}, sv.title) : null,
        types.map((t) => h('div', { class: 'qt-rows' },
          t ? h('h5', {}, `Volume type: ${t}`) : null,
          mine.filter((r) => (r.it.volumeType || '') === t).map((r) => r.row))));
    });
    const go = await choose({
      title: `ปรับ quota · ${ctx.title}`,
      wide: true,
      ok: 'ตรวจสอบ',
      body: [
        error ? callout('fail', error) : null,
        h('div', { class: 'qt-form' }, groups),
        count,
      ],
    });
    if (go !== 'ok' || !ctx.alive()) return;
    const changes = [];
    let bad = null;
    for (const r of rows) {
      const v = r.read();
      if (v === null) { draft.delete(r.it.key); continue; }
      draft.set(r.it.key, v);
      if (!Number.isInteger(v)) bad = `${r.it.label}: ต้องกรอกเป็นจำนวนเต็ม`;
      else changes.push({ key: r.it.key, value: v });
    }
    if (bad) { error = bad; continue; }
    if (!changes.length) { toast('ไม่มีค่าที่เปลี่ยน'); return; }
    let plan;
    ctx.busy(true);
    try { plan = (await nipa('POST', `${ctx.base}/plan`, { ...ctx.extra, changes })).plan; } catch (e) { error = e.message; continue; } finally { ctx.busy(false); }
    await confirmAndApply(ctx, plan);
    return;
  }
}

async function confirmAndApply(ctx, plan) {
  const lower = plan.changes.some((c) => c.to >= 0 && (c.from < 0 || c.to < c.from));
  const ok = await ask({
    title: `ยืนยันปรับ quota · ${ctx.title}`,
    ok: `ปรับ ${plan.changes.length} รายการ`,
    danger: lower,
    body: [
      h('ul', { class: 'qt-diff' }, plan.changes.map((c) => h('li', {},
        h('span', {}, c.name),
        h('span', { class: 'qt-from' }, limitText(c.from)),
        h('span', { 'aria-hidden': 'true' }, '→'),
        h('b', { class: c.to < 0 || (c.from >= 0 && c.to > c.from) ? 'up' : 'down' }, `${limitText(c.to)}${c.unit ? ` ${c.unit}` : ''}`)))),
      h('p', { class: 'hint' }, 'คำสั่งที่จะรันบนเครื่อง admin'),
      h('pre', { class: 'qt-cmd' }, plan.commands.join('\n')),
    ],
  });
  if (!ok) return;
  ctx.busy(true);
  try {
    const d = await nipa('POST', `${ctx.base}/apply`, { planId: plan.id });
    if (d.failed || d.unverified) {
      await choose({
        title: d.failed ? `ปรับ quota ไม่สำเร็จ ${d.failed} รายการ${d.unverified ? ` · ยืนยันผลไม่ได้ ${d.unverified}` : ''}` : `ยืนยันผลการปรับ quota ไม่ได้ ${d.unverified} รายการ`,
        ok: 'ปิด',
        body: d.results.map((r) => callout(r.ok ? 'ok' : r.unverified ? 'warn' : 'fail', `${r.name}: ${limitText(r.from)} → ${limitText(r.to)}${r.error ? ` — ${r.error}` : ''}`)),
      });
    } else toast(`ปรับ quota แล้ว ${d.ok} รายการ`);
  } catch (e) {
    await choose({ title: 'ปรับ quota ไม่สำเร็จ', ok: 'ปิด', body: [callout('fail', e.message)] });
  } finally {
    ctx.busy(false);
    ctx.done();
  }
}

// ------------------------------------------------------------ project อื่น (ไม่ต้องมี Application Credential — ใช้เครื่อง admin)
async function openOtherQuota(btn) {
  let project = '';
  let domain = 'nipacloud';
  let error = null;
  for (;;) {
    const pInput = h('input', { type: 'text', class: 'mono-input', value: project, placeholder: 'เช่น 834995e7… หรือ operations_engineer', spellcheck: 'false', autocomplete: 'off' });
    const dInput = h('input', { type: 'text', class: 'mono-input', value: domain, spellcheck: 'false', autocomplete: 'off' });
    const go = await choose({
      title: 'ปรับ quota ของ project อื่น',
      ok: 'ดูโควตา',
      focus: pInput,
      body: [
        error ? callout('fail', error) : null,
        h('p', { class: 'hint' }, 'ใช้เครื่อง admin (ต้องตั้งค่าไว้และต่อ VPN) — ไม่ต้องกรอก Application Credential'),
        h('label', { class: 'field' }, h('span', { class: 'label' }, 'Project ID หรือชื่อ'), pInput),
        h('label', { class: 'field' }, h('span', { class: 'label' }, 'Domain (ใช้เมื่อค้นด้วยชื่อ)'), dInput),
      ],
    });
    if (go !== 'ok') return;
    project = pInput.value.trim();
    domain = dInput.value.trim() || 'nipacloud';
    if (!project) { error = 'กรอก project ID หรือชื่อ project'; continue; }
    let d;
    setBusy(btn, true, 'กำลังอ่านโควตา...');
    try { d = await nipa('POST', '/admin/quota/lookup', { project, projectDomain: domain }); } catch (e) { error = e.message; continue; } finally { setBusy(btn, false); }
    await editQuota({
      title: d.project.name,
      base: '/admin/quota',
      extra: { project: d.project.id },
      services: d.services.filter((s) => s.items.some((i) => i.flag)),
      alive: () => true,
      busy: (on) => (on ? setBusy(btn, true, 'กำลังทำงานบนเครื่อง admin...') : setBusy(btn, false)),
      done: () => {},
    });
    return;
  }
}
for (const id of ['#qtOther', '#qtOtherHome']) $(id).addEventListener('click', (e) => openOtherQuota(e.currentTarget));

// เปิด / พับ แล้วจำไว้ (ค่าเริ่มต้น = เปิด)
$('#qtPanel').open = localStorage.getItem(OPEN_KEY) !== '0';
$('#qtPanel').addEventListener('toggle', () => localStorage.setItem(OPEN_KEY, $('#qtPanel').open ? '1' : '0'));
