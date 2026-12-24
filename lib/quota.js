'use strict';
/*
 * หน้า Quota: ดูโควตา + ยอดใช้ของ project แล้วเพิ่ม / ลดโควตา
 *
 * route (อยู่ใต้ /api/nipa)
 *   GET  /:pid/quota        โควตา / ยอดใช้ของ Compute, Network, Volume (อ่านด้วย Application Credential ของ project)
 *   POST /:pid/quota/plan   { changes: [{ key, value }] } -> รายการที่จะเปลี่ยน + คำสั่งที่จะรัน + planId
 *   POST /:pid/quota/apply  { planId } -> รันบนเครื่อง admin แล้วอ่านค่าใหม่มาตรวจ · บันทึก audit (quota.set)
 *
 *   POST /admin/quota/lookup { project, projectDomain } -> โควตาของ project ใดก็ได้ (อ่านผ่านเครื่อง admin)
 *   POST /admin/quota/plan   { project, changes } · POST /admin/quota/apply { planId }
 *
 * การแก้โควตาต้องใช้สิทธิ์ admin ของ cloud — Application Credential ของ project ทำไม่ได้
 * จึงรัน `openstack quota set` บนเครื่อง admin ผ่าน SSH (lib/admin-cli.js) เหมือนการเพิ่ม user
 */
const crypto = require('crypto');

const PLAN_TTL_MS = 15 * 60 * 1000;
const MAX_VALUE = 1e9;

// key ของ API -> [ชื่อที่แสดง, option ของ `openstack quota set`] · scale = หน่วยที่แสดง -> หน่วยของ API (RAM: GB -> MB)
const FIELDS = {
  compute: {
    instances: ['Instances', '--instances'],
    cores: ['vCPUs', '--cores'],
    ram: ['RAM', '--ram', { unit: 'GB', scale: 1024 }],
    server_groups: ['Server Groups', '--server-groups'],
    server_group_members: ['Server Group Members', '--server-group-members'],
    metadata_items: ['Metadata Items', '--properties'],
    key_pairs: ['Key Pairs', '--key-pairs'],
  },
  network: {
    floatingip: ['External IPs', '--floating-ips'],
    network: ['Network', '--networks'],
    port: ['Port', '--ports'],
    router: ['Router', '--routers'],
    security_group: ['Security Group', '--secgroups'],
    security_group_rule: ['SG Rule', '--secgroup-rules'],
    subnet: ['Subnet', '--subnets'],
    subnetpool: ['Subnetpool', '--subnetpools'],
    rbac_policy: ['RBAC Policy', '--rbac-policies'],
  },
  volume: {
    volumes: ['Volumes', '--volumes'],
    gigabytes: ['Size', '--gigabytes', { unit: 'GB' }],
    snapshots: ['Snapshots', '--snapshots'],
    backups: ['Backups', '--backups'],
    backup_gigabytes: ['Backup Size', '--backup-gigabytes', { unit: 'GB' }],
    per_volume_gigabytes: ['ขนาดสูงสุดต่อ volume', '--per-volume-gigabytes', { unit: 'GB' }],
  },
};
const SERVICES = [['compute', 'Compute'], ['network', 'Network'], ['volume', 'Volume']];
// โควตาแยกตาม volume type ของ Cinder: volumes_<type> / gigabytes_<type> / snapshots_<type>
const TYPE_RE = /^(volumes|gigabytes|snapshots)_(.+)$/;
const SAFE_TYPE_RE = /^[^\x00-\x1f\x7f]{1,128}$/;

// ค่าจาก API 3 แบบ: ตัวเลข (limit อย่างเดียว) หรือ {limit, in_use|used, reserved}
function readValue(v) {
  if (typeof v === 'number') return { limit: v, used: null };
  if (!v || typeof v !== 'object' || typeof v.limit !== 'number') return null;
  const used = v.in_use ?? v.used;
  return { limit: v.limit, used: typeof used === 'number' ? used + (v.reserved || 0) : null };
}

function toItem(service, apiKey, raw) {
  const v = readValue(raw);
  if (!v) return null;
  let def = FIELDS[service][apiKey];
  let volumeType = null;
  let base = apiKey;
  const m = !def && service === 'volume' && TYPE_RE.exec(apiKey);
  if (m && SAFE_TYPE_RE.test(m[2])) {
    [, base, volumeType] = m;
    def = FIELDS.volume[base];
  }
  const [label, flag, opt = {}] = def || [apiKey, null];
  const scale = opt.scale || 1;
  const conv = (n, round) => (n == null || n < 0 ? n : round(n / scale * 100) / 100);
  return {
    key: `${service}.${apiKey}`,
    service,
    apiKey,
    label,
    flag,
    volumeType,
    unit: opt.unit || '',
    scale,
    limit: conv(v.limit, Math.round),
    used: conv(v.used, Math.ceil),
  };
}

function toItems(service, raw) {
  const items = Object.entries(raw || {}).map(([k, v]) => toItem(service, k, v)).filter(Boolean);
  // เรียงตามลำดับใน FIELDS · รายการที่ไม่รู้จัก (อ่านอย่างเดียว) ไว้ท้าย
  const order = Object.keys(FIELDS[service]);
  const rank = (x) => { const i = order.indexOf(x.apiKey); return i < 0 ? order.length : i; };
  return items.sort((a, b) => (a.volumeType || '').localeCompare(b.volumeType || '') || rank(a) - rank(b) || a.apiKey.localeCompare(b.apiKey));
}

// อ่านแบบมียอดใช้ก่อน ถ้าระบบไม่เปิดให้ค่อยอ่านเฉพาะ limit
async function readService(c, service) {
  const pid = encodeURIComponent(c.info.project.id);
  const first = (...tries) => tries.reduce((p, t) => p.catch(() => t()), Promise.reject(new Error('no source')));
  if (service === 'compute') {
    return first(
      () => c.request('compute', 'GET', `/os-quota-sets/${pid}/detail`).then((r) => r.quota_set),
      () => c.request('compute', 'GET', `/os-quota-sets/${pid}`).then((r) => r.quota_set));
  }
  if (service === 'network') {
    return first(
      () => c.request('network', 'GET', `/quotas/${pid}/details`).then((r) => r.quota),
      () => c.request('network', 'GET', `/quotas/${pid}`).then((r) => r.quota));
  }
  return c.request('volumev3', 'GET', `/os-quota-sets/${pid}`, { query: { usage: 'true' } }).then((r) => r.quota_set);
}

async function loadQuota(c) {
  return Promise.all(SERVICES.map(async ([service, title]) => {
    try {
      return { service, title, items: toItems(service, await readService(c, service)), error: null };
    } catch (e) {
      return { service, title, items: [], error: e.message };
    }
  }));
}

// ผลจาก `openstack quota show` (ชื่อรายการต่างกันตามรุ่น CLI) -> รูปแบบเดียวกับที่อ่านจาก API
const ALIASES = {
  floating_ips: 'floatingip', networks: 'network', ports: 'port', routers: 'router', secgroups: 'security_group', security_groups: 'security_group',
  secgroup_rules: 'security_group_rule', security_group_rules: 'security_group_rule', subnets: 'subnet', subnetpools: 'subnetpool', subnet_pools: 'subnetpool',
  rbac_policies: 'rbac_policy', properties: 'metadata_items',
};
function fromCliRows(rows) {
  const raw = { compute: {}, network: {}, volume: {} };
  for (const r of rows || []) {
    const name = String(r.name || '');
    const limit = Number(r.limit);
    if (r.limit == null || r.limit === '' || !Number.isFinite(limit)) continue;
    const typed = TYPE_RE.exec(name);
    let key = typed ? name : name.toLowerCase().replace(/-/g, '_');
    if (!typed) key = ALIASES[key] || key;
    const service = typed ? 'volume' : Object.keys(FIELDS).find((s) => FIELDS[s][key]);
    if (!service) continue;
    raw[service][key] = r.used == null || r.used === '' ? limit : { limit, in_use: Number(r.used), reserved: Number(r.reserved) || 0 };
  }
  return SERVICES.map(([service, title]) => ({ service, title, items: toItems(service, raw[service]), error: null }));
}

const show = (n, unit) => (n < 0 ? 'ไม่จำกัด' : `${n.toLocaleString('en-US')}${unit ? ` ${unit}` : ''}`);
const fullName = (it) => `${it.label}${it.volumeType ? ` (${it.volumeType})` : ''}`;

// ตรวจค่าที่ขอเปลี่ยนเทียบกับค่าปัจจุบัน — คืนรายการที่ต่างจากเดิมจริง ๆ
function buildChanges(services, requested, fail) {
  if (!Array.isArray(requested) || !requested.length) fail('ยังไม่ได้ระบุค่าที่จะเปลี่ยน');
  if (requested.length > 100) fail('เปลี่ยนได้ไม่เกิน 100 รายการต่อครั้ง');
  const byKey = new Map(services.flatMap((s) => s.items).map((i) => [i.key, i]));
  const out = [];
  const seen = new Set();
  for (const r of requested) {
    const it = byKey.get(String((r && r.key) || ''));
    if (!it || !it.flag) fail(`ปรับ quota "${r && r.key}" ไม่ได้`);
    if (seen.has(it.key)) fail(`ระบุ ${fullName(it)} ซ้ำ`);
    seen.add(it.key);
    const value = r.value;
    if (!Number.isInteger(value) || value < -1 || value > MAX_VALUE) fail(`${fullName(it)}: ต้องเป็นจำนวนเต็ม 0 ขึ้นไป (-1 = ไม่จำกัด)`);
    if (value === it.limit) continue;
    if (value >= 0 && it.used != null && value < it.used) fail(`${fullName(it)}: ลดต่ำกว่าที่ใช้อยู่ไม่ได้ (ใช้อยู่ ${show(it.used, it.unit)})`);
    out.push({ key: it.key, service: it.service, apiKey: it.apiKey, name: fullName(it), flag: it.flag, volumeType: it.volumeType, unit: it.unit, from: it.limit, to: value, used: it.used, apiValue: value < 0 ? -1 : value * it.scale });
  }
  if (!out.length) fail('ค่าที่กรอกเท่ากับของเดิมทั้งหมด');
  return out;
}

// 1 คำสั่งต่อ service (volume แยกตาม volume type อีกชั้น)
function buildCommands(projectId, changes) {
  const groups = new Map();
  for (const ch of changes) {
    const id = `${ch.service}|${ch.volumeType || ''}`;
    if (!groups.has(id)) groups.set(id, { keys: [], args: ['quota', 'set', ...(ch.volumeType ? ['--volume-type', ch.volumeType] : [])] });
    const g = groups.get(id);
    g.keys.push(ch.key);
    g.args.push(ch.flag, String(ch.apiValue));
  }
  return [...groups.values()].map((g) => ({ keys: g.keys, args: [...g.args, projectId] }));
}
const commandText = (cmd) => `openstack ${cmd.args.map((a) => (/^[A-Za-z0-9_.:=-]+$/.test(a) ? a : `'${a}'`)).join(' ')}`;

function registerQuotaRoutes(router, { getClient, getSession, wrap, audit, webUser, HttpError, adminCli }) {
  const fail = (message) => { throw new HttpError(400, message); };
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;
    let host = '';
    try { host = new URL(origin).host; } catch { /* ignore */ }
    if (host !== req.headers.host) throw new HttpError(403, 'This request must come from this console');
  }

  // ---------- project อื่น: อ่านและปรับผ่านเครื่อง admin ทั้งหมด
  // ต้องลงทะเบียนก่อน /:pid/... ไม่เช่นนั้น "admin" จะถูกจับเป็น pid
  const text = (v) => String(v == null ? '' : v).trim();
  const lookup = async (body) => {
    const b = body || {};
    if (!text(b.project)) fail('กรุณากรอก project ID หรือชื่อ project');
    const r = await adminCli.showQuota(text(b.project), text(b.projectDomain) || 'nipacloud');
    return { project: r.project, services: fromCliRows(r.rows) };
  };

  router.post('/admin/quota/lookup', wrap(async (req, res) => {
    sameOrigin(req);
    res.json(await lookup(req.body));
  }));

  router.post('/admin/quota/plan', wrap(async (req, res) => {
    sameOrigin(req);
    const { project, services } = await lookup(req.body);
    const load = async () => fromCliRows((await adminCli.showQuota(project.id, 'nipacloud')).rows);
    let first = services; // เพิ่งอ่านมา ไม่ต้อง SSH ซ้ำตอนวางแผน
    const target = { other: true, projectId: project.id, projectName: project.name, actor: 'openrc (เครื่อง admin)', load: async () => { const v = first || await load(); first = null; return v; } };
    res.json(await makePlan(getSession(req, res, true), target, req.body && req.body.changes));
  }));

  router.post('/admin/quota/apply', wrap(async (req, res) => {
    sameOrigin(req);
    res.json(await applyPlan(req, getSession(req, res, true), (p) => p.other));
  }));

  router.get('/:pid/quota', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    res.json({ services: await loadQuota(c), adminConfigured: adminCli.isConfigured(), loadedAt: Date.now() });
  }));

  // target = { projectId, projectName, actor, load } — ใช้ร่วมกันทั้ง project ที่เชื่อมต่อแล้ว และ project อื่น (ผ่านเครื่อง admin)
  async function makePlan(s, target, requested) {
    const changes = buildChanges(await target.load(), requested, fail);
    const plan = { ...target, id: crypto.randomBytes(8).toString('hex'), type: 'quota', createdAt: Date.now(), changes };
    s.plans.set(plan.id, plan);
    return { plan: { id: plan.id, changes, commands: buildCommands(plan.projectId, changes).map(commandText) } };
  }

  async function applyPlan(req, s, match) {
    const planId = String((req.body && req.body.planId) || '');
    const plan = s.plans.get(planId);
    if (!plan || plan.type !== 'quota' || !match(plan) || Date.now() - plan.createdAt > PLAN_TTL_MS) {
      throw new HttpError(404, 'ไม่พบรายการนี้ — อาจหมดอายุ (15 นาที) หรือถูกใช้ไปแล้ว ให้ตรวจสอบใหม่อีกครั้ง');
    }
    s.plans.delete(planId); // ใช้ได้ครั้งเดียว

    let runs = null;
    let error = null;
    try { runs = await adminCli.runQuota(buildCommands(plan.projectId, plan.changes)); } catch (e) { error = e; }
    // อ่านค่าใหม่มาตรวจว่าเปลี่ยนจริง
    let after = [];
    let readError = null;
    try { after = await plan.load(); } catch (e) { readError = e.message; }
    const now = new Map(after.flatMap((x) => x.items).map((i) => [i.key, i]));
    const results = plan.changes.map((ch) => {
      const run = runs && runs.find((r) => r.keys.includes(ch.key));
      const current = now.has(ch.key) ? now.get(ch.key).limit : null;
      let problem = error ? error.message : run.ok ? null : run.error;
      if (!problem && current != null && current !== ch.to) problem = `รันคำสั่งแล้ว แต่ค่ายังเป็น ${show(current, ch.unit)}`;
      // คำสั่งผ่าน แต่อ่านค่าใหม่ไม่ได้ = ไม่รู้ว่าเปลี่ยนจริงหรือไม่ — ห้ามนับเป็นสำเร็จ
      const unverified = !problem && current == null;
      if (unverified) {
        const why = readError || (after.find((x) => x.service === ch.service) || {}).error;
        problem = `รันคำสั่งแล้ว แต่อ่านค่าใหม่กลับมาตรวจไม่ได้ จึงยืนยันผลไม่ได้${why ? ` (${why})` : ''}`;
      }
      return { key: ch.key, name: ch.name, from: ch.from, to: ch.to, unit: ch.unit, ok: !problem, unverified, error: problem };
    });
    const ok = results.filter((r) => r.ok).length;
    const unverified = results.filter((r) => r.unverified).length;
    const failed = results.length - ok - unverified;
    audit({
      action: 'quota.set', webUser: webUser(req), nipaUser: plan.actor, projectId: plan.projectId, projectName: plan.projectName,
      summary: { add: 0, remove: 0, groups: 0, ok, failed, unverified },
      changes: results.map((r) => ({ group: r.name, op: 'update', rule: `${show(r.from, r.unit)} → ${show(r.to, r.unit)}`, ok: r.ok, unverified: r.unverified, error: r.error })),
    });
    if (error) throw error;
    return { results, ok, failed, unverified };
  }

  const connected = (c) => ({ projectId: c.info.project.id, projectName: c.info.project.name, actor: c.info.user.name, load: () => loadQuota(c) });

  router.post('/:pid/quota/plan', wrap(async (req, res) => {
    sameOrigin(req);
    const { s, c } = getClient(req, res);
    res.json(await makePlan(s, connected(c), req.body && req.body.changes));
  }));

  router.post('/:pid/quota/apply', wrap(async (req, res) => {
    sameOrigin(req);
    const { s, c } = getClient(req, res);
    res.json(await applyPlan(req, s, (p) => !p.other && p.projectId === c.info.project.id));
  }));

}

module.exports = { registerQuotaRoutes, _test: { toItem, fromCliRows, buildChanges, buildCommands, commandText, loadQuota } };
