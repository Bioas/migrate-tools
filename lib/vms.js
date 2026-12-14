'use strict';
/*
 * หน้า VM: รายชื่อเครื่องทั้งหมดใน project + รายละเอียด + แก้ไข (Nova / Neutron / Cinder ผ่าน Application Credential)
 *
 * route (อยู่ใต้ /api/nipa)
 *   GET  /:pid/vms                 รายชื่อเครื่อง + quota (?volumes=0 = ไม่รอ volume — หน้าเว็บขอแยกที่ /vms/volumes)
 *   GET  /:pid/vms/volumes         volume ของทุกเครื่อง (Cinder ตอบช้าสุด จึงแยกออกมาให้รายชื่อเครื่องขึ้นก่อน)
 *   GET  /:pid/vms/security-groups ชื่อ security group ของ project
 *   GET  /:pid/vms/options         ตัวเลือกสำหรับแก้ไข: flavor, floating IP ว่าง, network ภายนอก (?only=flavors | fip = เฉพาะส่วนนั้น)
 *   GET  /:pid/vms/:id             รายละเอียดเครื่อง (port, floating IP, volume, metadata, ประวัติจาก Nova) · ?light=1 = เฉพาะตัวเครื่อง
 *   POST /:pid/vms/:id/action      { op, ... } — ทุกคำสั่งบันทึก audit (vm.<op>)
 *
 * ความเร็ว: คำขอไป OpenStack ที่ไม่ขึ้นต่อกันยิงพร้อมกันเสมอ ตัวที่ต้องรอผลของตัวอื่นยิงต่อทันทีที่ตัวนั้นมา (ไม่รอทั้งชุด)
 *
 * ความปลอดภัย: รับเฉพาะ op ที่กำหนด ตรวจรูปแบบทุกค่า, เช็กว่า port / floating IP เป็นของเครื่อง / project นี้,
 * ลบเครื่องต้องพิมพ์ชื่อเครื่องให้ตรง และ POST ต้องมาจาก origin เดียวกัน
 */

// microversion ของ Nova: 2.47+ ส่ง flavor (vcpus/ram/disk) มากับ server, 2.19+ มี description, 2.9+ มี locked
const NOVA = { 'OpenStack-API-Version': 'compute 2.79', 'X-OpenStack-Nova-API-Version': '2.79' };
const OPTIONS_TTL_MS = 5 * 60 * 1000;
const VOLUMES_TTL_MS = 60 * 1000;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NAME_RE = /^[^\x00-\x1f\x7f]{1,255}$/;
const META_KEY_RE = /^[^\x00-\x1f\x7f/]{1,255}$/;
// metadata ที่ Nipa Cloud ใช้เอง (image, license / ราคา, ตัวเลือก hardware) — แก้แล้วอาจกระทบการคิดเงินหรือการบูต จึงห้ามแก้จากเว็บนี้
const SYSTEM_META_RE = /^(nc:|hw_|image_|authen_|os_|min_)|^(size|release|disk_format|availability_zone)$/;

const fieldsQuery = (base, fields) => new URLSearchParams([...Object.entries(base), ...fields.map((f) => ['fields', f])]);

function summarizeFlavor(f) {
  if (!f) return null;
  // ข้อมูล Machine Type จาก extra_specs ของ Nipa (nc:* = ข้อมูลที่ portal ใช้, quota:vif_* = bandwidth เป็น KB/s)
  const es = f.extra_specs || {};
  const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const specs = {
    purpose: es['nc:type'] || null,
    cpuPolicy: es['hw:cpu_policy'] || null,
    processor: es['nc:physical_processor'] || null,
    arch: es['nc:processor_architecture'] || null,
    clockGhz: num(es['nc:clock_speed']),
    inboundKBps: num(es['quota:vif_inbound_average']),
    outboundKBps: num(es['quota:vif_outbound_average']),
  };
  return {
    id: f.id || null, name: f.original_name || f.name || f.id || '—', vcpus: f.vcpus ?? null, ram: f.ram ?? null, disk: f.disk ?? null,
    ephemeral: f.ephemeral ?? null, swap: f.swap || null, specs,
  };
}

function summarizeServer(s, extra = {}) {
  const meta = s.metadata || {};
  return {
    id: s.id,
    name: s.name,
    description: s.description || '',
    status: s.status,
    vmState: s['OS-EXT-STS:vm_state'] || null,
    taskState: s['OS-EXT-STS:task_state'] || null,
    powerState: s['OS-EXT-STS:power_state'] ?? null,
    locked: Boolean(s.locked),
    created: s.created || null,
    updated: s.updated || null,
    az: s['OS-EXT-AZ:availability_zone'] || null,
    flavor: summarizeFlavor(s.flavor),
    image: meta.image_name || (s.image && s.image.id) || (s.image ? '' : 'Boot from volume'),
    imageId: (s.image && s.image.id) || meta.image_id || null,
    os: meta.os_type || null,
    keyName: s.key_name || null,
    volumes: (s['os-extended-volumes:volumes_attached'] || []).length,
    novaGroups: [...new Set((s.security_groups || []).map((g) => g.name))],
    ...extra,
  };
}

// คำขอ Neutron ของหน้า VM (port / floating IP / ชื่อ security group / ชื่อ network) — เริ่มพร้อมกันทั้งหมด
// แต่ละตัวคืน { ok, list, error } ไม่ reject: ตัวไหนล้มก็ยังแสดงส่วนที่เหลือได้
function networkRequests(c, deviceId) {
  const pid = c.info.project.id;
  const get = (path, key, query) => c.request('network', 'GET', path, { query }).then(
    (r) => ({ ok: true, list: r[key] || [] }),
    (e) => ({ ok: false, list: [], error: e.message }));
  const portQuery = { project_id: pid, ...(deviceId ? { device_id: deviceId } : {}) };
  return {
    ports: get('/ports', 'ports', fieldsQuery(portQuery, ['id', 'name', 'device_id', 'device_owner', 'network_id', 'fixed_ips', 'security_groups', 'port_security_enabled', 'mac_address', 'status']))
      .then((r) => ({ ...r, list: r.list.filter((p) => (p.device_owner || '').startsWith('compute:')) })),
    fips: get('/floatingips', 'floatingips', fieldsQuery({ project_id: pid }, ['id', 'floating_ip_address', 'floating_network_id', 'port_id', 'fixed_ip_address', 'status'])),
    sgs: get('/security-groups', 'security_groups', fieldsQuery({ project_id: pid }, ['id', 'name', 'description'])),
    nets: get('/networks', 'networks', fieldsQuery({}, ['id', 'name', 'router:external'])),
  };
}

// port ของเครื่อง + floating IP + security group (ชื่อ)
// started = คำขอที่เริ่มไว้แล้ว — หน้ารายละเอียดเริ่มเอง เพื่อยิงคำขอที่ต้องรู้ port ต่อได้ทันทีที่ port มา
async function loadNetworkBits(c, deviceId, started = networkRequests(c, deviceId)) {
  const [ports, fips, sgs, nets] = await Promise.all([started.ports, started.fips, started.sgs, started.nets]);
  return {
    ports: ports.list,
    fips: fips.list,
    sgName: new Map(sgs.list.map((g) => [g.id, g.name])),
    netName: new Map(nets.list.map((n) => [n.id, n.name])),
    errors: [ports, fips, sgs, nets].filter((r) => !r.ok).map((r) => r.error),
  };
}

// volume ทั้ง project (Cinder แบ่งหน้าละไม่เกิน 1000 — ไล่ marker ต่อ) จัดกลุ่มตามเครื่องที่ต่ออยู่
async function loadVolumesByServer(c) {
  const all = [];
  let marker = null;
  for (let i = 0; i < 10; i++) {
    const r = await c.request('volumev3', 'GET', '/volumes/detail', { query: { limit: '1000', ...(marker ? { marker } : {}) } });
    const vols = r.volumes || [];
    all.push(...vols);
    if (!vols.length || !(r.volumes_links || []).some((l) => l.rel === 'next')) break;
    marker = vols[vols.length - 1].id;
  }
  const by = new Map();
  for (const v of all) {
    for (const a of v.attachments || []) {
      if (!a.server_id) continue;
      if (!by.has(a.server_id)) by.set(a.server_id, []);
      by.get(a.server_id).push({ id: v.id, name: v.name || '', size: v.size, type: v.volume_type || null, bootable: v.bootable === 'true', device: a.device || null, status: v.status });
    }
  }
  for (const list of by.values()) list.sort((x, y) => Number(y.bootable) - Number(x.bootable) || String(x.device).localeCompare(String(y.device)));
  return by;
}

function portView(p, net) {
  const fips = net.fips.filter((f) => f.port_id === p.id);
  return {
    id: p.id,
    name: p.name || '',
    network: net.netName.get(p.network_id) || p.network_id,
    networkId: p.network_id,
    mac: p.mac_address || null,
    status: p.status || null,
    ips: (p.fixed_ips || []).map((x) => x.ip_address),
    fixed: (p.fixed_ips || []).map((x) => ({ ip: x.ip_address, subnetId: x.subnet_id || null })),
    floating: fips.map((f) => ({ id: f.id, ip: f.floating_ip_address, fixedIp: f.fixed_ip_address, network: net.netName.get(f.floating_network_id) || null })),
    portSecurity: p.port_security_enabled !== false,
    securityGroups: (p.security_groups || []).map((id) => ({ id, name: net.sgName.get(id) || id.slice(0, 8) })),
  };
}

// publicRule / ruleWarnings มาจาก nipa.js (ตัวเดียวกับหน้า Security Groups)
function registerVmRoutes(router, { getClient, wrap, audit, webUser, HttpError, publicRule, ruleWarnings }) {
  const optionsCache = new Map(); // projectId -> { at, flavors } หรือ { promise } ระหว่างโหลด
  // volume ทั้ง project เปลี่ยนไม่บ่อย แต่ดึงหนัก (หลายหน้า) — ตอนหน้าเว็บ poll ใช้ค่าเดิมได้ไม่เกิน VOLUMES_TTL_MS
  const volumesCache = new Map(); // projectId -> { at, by } หรือ { promise } ระหว่างโหลด

  function cachedVolumes(c, fresh) {
    const pid = c.info.project.id;
    const e = volumesCache.get(pid);
    if (e && !fresh && (e.promise || Date.now() - e.at < VOLUMES_TTL_MS)) return e.promise || Promise.resolve(e);
    const n = {
      promise: loadVolumesByServer(c).then(
        (by) => { const v = { at: Date.now(), by }; volumesCache.set(pid, v); return v; },
        (err) => { if (volumesCache.get(pid) === n) volumesCache.delete(pid); throw err; }),
    };
    volumesCache.set(pid, n);
    return n.promise;
  }

  // flavor ทั้งหมดที่ project เห็น — เปลี่ยนน้อยมาก เก็บไว้ OPTIONS_TTL_MS · คำขอที่ยังไม่เสร็จใช้ร่วมกัน
  function cachedFlavors(c, fresh) {
    const pid = c.info.project.id;
    const e = optionsCache.get(pid);
    if (e && !fresh && (e.promise || Date.now() - e.at < OPTIONS_TTL_MS)) return e.promise || Promise.resolve(e.flavors);
    const n = {
      promise: c.request('compute', 'GET', '/flavors/detail', { headers: NOVA }).then(
        (r) => {
          const flavors = (r.flavors || [])
            .map((f) => ({ id: f.id, name: f.name, vcpus: f.vcpus, ram: f.ram, disk: f.disk, public: f['os-flavor-access:is_public'] !== false }))
            .sort((a, b) => a.vcpus - b.vcpus || a.ram - b.ram || a.name.localeCompare(b.name));
          optionsCache.set(pid, { at: Date.now(), flavors });
          return flavors;
        },
        (err) => { if (optionsCache.get(pid) === n) optionsCache.delete(pid); throw err; }),
    };
    optionsCache.set(pid, n);
    return n.promise;
  }

  // floating IP ที่ยังไม่ได้ผูก + network ภายนอกที่ขอ IP ใหม่ได้ (ชื่อ network ของ floating IP มาจากรายการเดียวกัน)
  async function fipOptions(c) {
    const [fips, extNets] = await Promise.all([
      c.request('network', 'GET', '/floatingips', { query: fieldsQuery({ project_id: c.info.project.id }, ['id', 'floating_ip_address', 'floating_network_id', 'port_id']) })
        .then((r) => r.floatingips || [], () => []),
      c.request('network', 'GET', '/networks', { query: fieldsQuery({ 'router:external': 'true' }, ['id', 'name']) }).then((r) => r.networks || [], () => []),
    ]);
    const netName = new Map(extNets.map((n) => [n.id, n.name]));
    return {
      freeFloatingIps: fips.filter((f) => !f.port_id).map((f) => ({ id: f.id, ip: f.floating_ip_address, network: netName.get(f.floating_network_id) || f.floating_network_id })),
      externalNetworks: extNets.map((n) => ({ id: n.id, name: n.name })),
    };
  }

  // ชื่อ security group ของ project — เรียก Neutron ครั้งเดียว
  const groupNames = (c) => c.request('network', 'GET', '/security-groups', { query: fieldsQuery({ project_id: c.info.project.id }, ['id', 'name', 'description']) })
    .then((r) => (r.security_groups || []).map((g) => ({ id: g.id, name: g.name, description: g.description || '' })).sort((a, b) => a.name.localeCompare(b.name)));

  // POST จากเว็บอื่นไม่ได้ (กันกดลิงก์แปลก ๆ แล้วเครื่องถูกลบ)
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;
    let host = '';
    try { host = new URL(origin).host; } catch { /* ignore */ }
    if (host !== req.headers.host) throw new HttpError(403, 'This request must come from this console');
  }

  async function getServer(c, id) {
    if (!ID_RE.test(id)) throw new HttpError(400, 'Invalid server id');
    const r = await c.request('compute', 'GET', `/servers/${encodeURIComponent(id)}`, { headers: NOVA });
    if (r.server.tenant_id && r.server.tenant_id !== c.info.project.id) throw new HttpError(404, 'Instance not found in this project');
    return r.server;
  }

  // ---------------------------------------------------------------- รายชื่อเครื่อง
  // ?refresh=1 = ดึง volume ใหม่ (เปิดหน้า / กดโหลดใหม่) — ไม่ใส่ = ใช้ cache (หน้าเว็บ poll เอง)
  // ?volumes=0 = ไม่รอ volume (disks เป็น null) — หน้าเว็บขอ /vms/volumes แยก แล้วเติมขนาดดิสก์เมื่อมาถึง
  router.get('/:pid/vms', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const volErrors = [];
    const [srv, net, limits, vols] = await Promise.all([
      c.request('compute', 'GET', '/servers/detail', { query: { limit: '1000' }, headers: NOVA }),
      loadNetworkBits(c),
      c.request('compute', 'GET', '/limits').then((r) => r.limits.absolute, () => null),
      req.query.volumes === '0' ? null : cachedVolumes(c, req.query.refresh === '1').catch((e) => { volErrors.push(`volume: ${e.message}`); return null; }),
    ]);
    const volsBy = vols && vols.by;
    const portsBy = new Map();
    for (const p of net.ports) {
      if (!portsBy.has(p.device_id)) portsBy.set(p.device_id, []);
      portsBy.get(p.device_id).push(portView(p, net));
    }
    const vms = (srv.servers || []).map((s) => {
      const ports = portsBy.get(s.id) || [];
      const novaPublic = Object.values(s.addresses || {}).flat().filter((a) => a['OS-EXT-IPS:type'] === 'floating').map((a) => a.addr);
      const novaPrivate = Object.values(s.addresses || {}).flat().filter((a) => a['OS-EXT-IPS:type'] !== 'floating').map((a) => a.addr);
      const groups = new Map();
      for (const p of ports) for (const g of p.securityGroups) groups.set(g.id, g);
      return summarizeServer(s, {
        privateIps: ports.length ? [...new Set(ports.flatMap((p) => p.ips))] : novaPrivate,
        publicIps: [...new Set([...ports.flatMap((p) => p.floating.map((f) => f.ip)), ...novaPublic])],
        securityGroups: groups.size ? [...groups.values()] : null,
        ports: ports.length,
        // null = โหลด volume ไม่ได้ (ยังมีจำนวนจาก Nova ใน volumes)
        disks: volsBy ? volsBy.get(s.id) || [] : null,
      });
    }).sort((a, b) => a.name.localeCompare(b.name));
    res.json({
      vms,
      limits: limits && {
        instances: [limits.totalInstancesUsed, limits.maxTotalInstances],
        cores: [limits.totalCoresUsed, limits.maxTotalCores],
        ram: [limits.totalRAMUsed, limits.maxTotalRAMSize],
      },
      warnings: [...net.errors, ...volErrors],
      volumesAt: vols ? vols.at : null,
      loadedAt: Date.now(),
    });
  }));

  // volume ของทุกเครื่อง — แยกจากรายชื่อเครื่อง: Cinder ตอบช้ากว่า Nova / Neutron
  // หน้าเว็บจึงแสดงรายชื่อเครื่องก่อน แล้วเติมขนาดดิสก์เมื่อส่วนนี้มาถึง · ?refresh=1 = ดึงใหม่ ไม่ใช้ cache
  router.get('/:pid/vms/volumes', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    // 404 ที่ path นี้ หน้าเว็บตีความว่า "server รุ่นก่อน ยังไม่มี endpoint นี้" — error จาก Cinder จึงตอบเป็น 502 เสมอ
    const v = await cachedVolumes(c, req.query.refresh === '1').catch((e) => { throw new HttpError(502, e.message); });
    res.json({ at: v.at, byServer: Object.fromEntries(v.by) });
  }));

  // ---------------------------------------------------------------- ตัวเลือกสำหรับแก้ไข
  // ชื่อ security group ของ project อย่างเดียว (หน้าต่าง Attach Security Group)
  router.get('/:pid/vms/security-groups', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    res.json({ securityGroups: await groupNames(c) });
  }));

  // ?only=flavors (หน้าต่าง Resize) / ?only=fip (หน้าต่าง Attach Public IP) = เรียกเฉพาะส่วนที่ใช้
  // ไม่ใส่ = ทั้งหมด รวมชื่อ security group (หน้าเว็บรุ่นก่อนอ่านจากที่นี่)
  router.get('/:pid/vms/options', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const only = ['flavors', 'fip'].includes(req.query.only) ? req.query.only : null;
    const [flavors, fip, securityGroups] = await Promise.all([
      only === 'fip' ? null : cachedFlavors(c, Boolean(req.query.refresh)),
      only === 'flavors' ? null : fipOptions(c),
      only ? null : groupNames(c).then((list) => list.map((g) => ({ id: g.id, name: g.name })), () => []),
    ]);
    res.json({ ...(flavors ? { flavors } : {}), ...(securityGroups ? { securityGroups } : {}), ...(fip || {}) });
  }));

  // ---------------------------------------------------------------- รายละเอียดเครื่อง
  const detailVm = (s) => summarizeServer(s, {
    metadata: s.metadata || {}, tags: s.tags || [], lockedReason: s.locked_reason || null, fault: s.fault ? s.fault.message : null,
    launchedAt: s['OS-SRV-USG:launched_at'] || null, configDrive: s.config_drive === true || s.config_drive === 'True',
    userId: s.user_id || null, hostStatus: s.host_status || null,
  });

  // คำขอทั้งหมดเริ่มพร้อมกันกับการตรวจตัวเครื่อง — ตัวที่ต้องรู้ผลของตัวอื่น (rule / subnet ต้องรู้ port, volume ต้องรู้รายการที่ต่ออยู่)
  // ยิงต่อทันทีที่ตัวนั้นมา: รวมแล้วรอ 2 จังหวะ แทน 3 (ตรวจเครื่อง → port / volume → rule)
  // ?light=1 (หน้าเว็บ poll ตอนเครื่องกำลังเปลี่ยนสถานะ) = เฉพาะตัวเครื่อง เรียก Nova ครั้งเดียว
  router.get('/:pid/vms/:id', wrap(async (req, res) => {
    const { c } = getClient(req, res);
    const { id } = req.params;
    if (req.query.light === '1') {
      res.json({ light: true, vm: detailVm(await getServer(c, id)), loadedAt: Date.now() });
      return;
    }
    if (!ID_RE.test(id)) throw new HttpError(400, 'Invalid server id');
    // ส่วนประกอบที่โหลดไม่ได้ไม่ทำให้ทั้งหน้าพัง — ใช้ค่า fallback แทน
    const or = (p, fallback) => p.then((v) => v, () => fallback);
    const started = networkRequests(c, id);
    const fromPorts = started.ports.then(({ list }) => {
      const mine = list.filter((p) => p.device_id === id);
      const subnetIds = [...new Set(mine.flatMap((p) => (p.fixed_ips || []).map((x) => x.subnet_id)).filter(Boolean))];
      const groupIds = [...new Set(mine.flatMap((p) => p.security_groups || []))];
      return Promise.all([
        subnetIds.length
          ? or(c.request('network', 'GET', '/subnets', { query: new URLSearchParams([...subnetIds.map((x) => ['id', x]), ...['id', 'name', 'cidr', 'gateway_ip'].map((f) => ['fields', f])]) })
            .then((r) => r.subnets || []), [])
          : [],
        groupIds.length
          ? or(c.request('network', 'GET', '/security-group-rules', { query: new URLSearchParams(groupIds.map((x) => ['security_group_id', x])) })
            .then((r) => r.security_group_rules || []), null)
          : [],
      ]);
    });
    const volumesP = or(c.request('compute', 'GET', `/servers/${id}/os-volume_attachments`, { headers: NOVA }).then((r) => r.volumeAttachments || []), null)
      .then((atts) => atts && Promise.all(atts.map(async (a) => {
        const v = await c.request('volumev3', 'GET', `/volumes/${a.volumeId}`).then((r) => r.volume, () => null);
        return {
          id: a.volumeId, device: a.device, name: v ? v.name || '' : '', size: v ? v.size : null, status: v ? v.status : null,
          bootable: v ? v.bootable === 'true' : null, type: v ? v.volume_type : null, created: v ? v.created_at : null,
          encrypted: v ? Boolean(v.encrypted) : null, deleteOnTermination: a.delete_on_termination ?? null,
        };
      })));
    const actionsP = or(c.request('compute', 'GET', `/servers/${id}/os-instance-actions`, { headers: NOVA }).then((r) => r.instanceActions || []), null);
    const [s, net, [subnets, rules], volumes, actions] = await Promise.all([getServer(c, id), loadNetworkBits(c, id, started), fromPorts, volumesP, actionsP]);
    const ports = net.ports.filter((p) => p.device_id === s.id).map((p) => portView(p, net));
    const groupIds = [...new Set(ports.flatMap((p) => p.securityGroups.map((g) => g.id)))];
    const subnetBy = new Map(subnets.map((x) => [x.id, { name: x.name || '', cidr: x.cidr, gateway: x.gateway_ip || null }]));
    for (const p of ports) for (const f of p.fixed) f.subnet = subnetBy.get(f.subnetId) || null;
    const groups = groupIds.map((id) => ({
      id,
      name: net.sgName.get(id) || id.slice(0, 8),
      rules: rules === null ? null : rules.filter((r) => r.security_group_id === id).map((r) => ({
        ...publicRule(r),
        remoteGroupName: r.remote_group_id ? net.sgName.get(r.remote_group_id) || r.remote_group_id.slice(0, 8) : null,
        warnings: ruleWarnings(r),
      })),
    }));
    res.json({
      vm: detailVm(s),
      ports,
      groups,
      volumes,
      actions: actions && actions.slice(0, 20).map((a) => ({ action: a.action, start: a.start_time, user: a.user_id, requestId: a.request_id, message: a.message || null })),
      warnings: net.errors,
      loadedAt: Date.now(),
    });
  }));

  // ---------------------------------------------------------------- แก้ไข
  const SIMPLE = {
    start: [{ 'os-start': null }, 'Start instance'],
    stop: [{ 'os-stop': null }, 'Stop instance'],
    shelve: [{ shelve: null }, 'Shelve instance'],
    unshelve: [{ unshelve: null }, 'Unshelve instance'],
    lock: [{ lock: null }, 'Lock instance'],
    unlock: [{ unlock: null }, 'Unlock instance'],
    'confirm-resize': [{ confirmResize: null }, 'Confirm resize'],
    'revert-resize': [{ revertResize: null }, 'Revert resize'],
  };
  const str = (v) => String(v == null ? '' : v).replace(/[​-‏⁠﻿]/g, '').trim();

  async function serverPorts(c, serverId) {
    const r = await c.request('network', 'GET', '/ports', { query: fieldsQuery({ device_id: serverId }, ['id', 'fixed_ips', 'security_groups', 'port_security_enabled', 'device_owner']) });
    return (r.ports || []).filter((p) => (p.device_owner || '').startsWith('compute:'));
  }
  const groupIdsOf = (b) => [...new Set((Array.isArray(b.groupIds) ? b.groupIds : []).map(str).filter(Boolean))];
  // ขอเฉพาะ field ที่ใช้ — ไม่ลาก rule ทั้ง group มาด้วย
  const fetchGroups = (c, ids) => Promise.all(ids.map((gid) => c.request('network', 'GET', `/security-groups/${gid}`, { query: fieldsQuery({}, ['id', 'name', 'project_id']) }).then((r) => r.security_group)));
  const fetchFip = (c, fipId) => c.request('network', 'GET', `/floatingips/${fipId}`).then((r) => r.floatingip);
  const fetchFlavor = (c, flavorId) => c.request('compute', 'GET', `/flavors/${encodeURIComponent(flavorId)}`).then((r) => r.flavor);

  // ข้อมูลที่คำสั่งต้องอ่านก่อนลงมือ (port ของเครื่อง / security group / floating IP / flavor)
  // เริ่มอ่านพร้อมกับตอนตรวจตัวเครื่อง แทนที่จะรอทีละขั้น — ค่าที่รูปแบบไม่ถูกจะไม่ยิงคำขอ: runOp ตรวจซ้ำและแจ้ง error เอง
  const PORT_OPS = new Set(['sg-add', 'sg-remove', 'fip-associate', 'fip-allocate', 'fip-disassociate']);
  // promise ที่อาจไม่มีใครรอ (ตัวเครื่องตรวจไม่ผ่านก่อน) ต้องไม่กลายเป็น unhandled rejection — คนที่ await ทีหลังยังได้ error ตามปกติ
  const held = (p) => { p.catch(() => {}); return p; };
  function preload(c, serverId, op, b) {
    const pre = {};
    if (!ID_RE.test(serverId)) return pre;
    if (PORT_OPS.has(op)) pre.ports = held(serverPorts(c, serverId));
    if (op === 'sg-add' || op === 'sg-remove') {
      const ids = groupIdsOf(b);
      if (ids.length && ids.length <= 20 && ids.every((x) => ID_RE.test(x))) pre.groups = held(fetchGroups(c, ids));
    }
    if (op === 'fip-associate' || op === 'fip-disassociate') {
      const fipId = str(b.floatingIpId);
      if (ID_RE.test(fipId)) pre.fip = held(fetchFip(c, fipId));
    }
    if (op === 'resize') {
      const flavorId = str(b.flavorId);
      if (ID_RE.test(flavorId)) pre.flavor = held(fetchFlavor(c, flavorId));
    }
    return pre;
  }

  // คืน { text, result? } — text ใช้ใน audit · pre = ข้อมูลที่ preload เริ่มอ่านไว้แล้ว
  async function runOp(c, s, op, b, pre = {}) {
    const action = (body) => c.request('compute', 'POST', `/servers/${s.id}/action`, { body, headers: NOVA });
    if (SIMPLE[op]) { await action(SIMPLE[op][0]); return { text: SIMPLE[op][1] }; }
    switch (op) {
      case 'reboot': {
        const type = str(b.type).toUpperCase() === 'HARD' ? 'HARD' : 'SOFT';
        await action({ reboot: { type } });
        return { text: type === 'HARD' ? 'Hard reboot' : 'Reboot' };
      }
      case 'rename': {
        const name = str(b.name);
        const description = b.description == null ? undefined : String(b.description).trim();
        if (!NAME_RE.test(name)) throw new HttpError(400, 'Instance name must be 1–255 characters');
        if (description !== undefined && description.length > 255) throw new HttpError(400, 'Description must be at most 255 characters');
        await c.request('compute', 'PUT', `/servers/${s.id}`, { body: { server: { name, ...(description !== undefined ? { description: description || null } : {}) } }, headers: NOVA });
        return { text: name !== s.name ? `Rename ${s.name} → ${name}` : 'Update description' };
      }
      case 'resize': {
        const flavorId = str(b.flavorId);
        if (!ID_RE.test(flavorId)) throw new HttpError(400, 'Invalid flavor');
        const f = await (pre.flavor || fetchFlavor(c, flavorId));
        await action({ resize: { flavorRef: f.id } });
        return { text: `Resize → ${f.name} (${f.vcpus} vCPU / ${Math.round(f.ram / 1024)} GB)` };
      }
      case 'console': {
        const r = await c.request('compute', 'POST', `/servers/${s.id}/remote-consoles`, { body: { remote_console: { protocol: 'vnc', type: 'novnc' } }, headers: NOVA });
        return { text: 'Open console', result: { url: r.remote_console.url } };
      }
      case 'sg-add':
      case 'sg-remove': {
        // ทำกับ port ที่ระบุใน portIds เท่านั้น — ไม่มีกรณี "ทุก port" (กันใส่ group ผิด IP) · groupIds ได้หลาย group
        const groupIds = groupIdsOf(b);
        const portIds = new Set((Array.isArray(b.portIds) ? b.portIds : []).map(str));
        if (!groupIds.length) throw new HttpError(400, 'No security group selected');
        if (!portIds.size) throw new HttpError(400, 'No port selected');
        if (groupIds.length > 20) throw new HttpError(400, 'Select at most 20 groups at a time');
        if (groupIds.some((id) => !ID_RE.test(id))) throw new HttpError(400, 'Invalid security group');
        const [sgs, allPorts] = await Promise.all([pre.groups || fetchGroups(c, groupIds), pre.ports || serverPorts(c, s.id)]);
        if (sgs.some((g) => g.project_id && g.project_id !== c.info.project.id)) throw new HttpError(404, 'Security group not found in this project');
        const names = sgs.map((g) => g.name).join(', ');
        const ports = allPorts.filter((p) => portIds.has(p.id) && p.port_security_enabled !== false);
        if (!ports.length) throw new HttpError(400, 'Selected port not found on this instance (or its port security is disabled)');
        const changedIps = [];
        for (const p of ports) {
          const cur = p.security_groups || [];
          // อัปเดต port ครั้งเดียวต่อ port แม้เลือกหลาย group
          const next = op === 'sg-add' ? [...new Set([...cur, ...groupIds])] : cur.filter((x) => !groupIds.includes(x));
          if (next.length === cur.length && next.every((x) => cur.includes(x))) continue;
          await c.request('network', 'PUT', `/ports/${p.id}`, { body: { port: { security_groups: next } } });
          changedIps.push((p.fixed_ips || []).map((x) => x.ip_address).join(', ') || p.id.slice(0, 8));
        }
        return { text: `${op === 'sg-add' ? 'Attach' : 'Detach'} security group ${names}${changedIps.length ? ` ${op === 'sg-add' ? 'to' : 'from'} ${changedIps.join(' / ')}` : ' (nothing changed)'}` };
      }
      case 'fip-associate':
      case 'fip-allocate': {
        const portId = str(b.portId);
        const ports = await (pre.ports || serverPorts(c, s.id));
        const port = portId && ports.find((p) => p.id === portId);
        if (!port) throw new HttpError(400, 'Port not found on this instance');
        const fixed = (port.fixed_ips || []).find((x) => /^\d+\.\d+\.\d+\.\d+$/.test(x.ip_address));
        const target = { port_id: port.id, ...(fixed ? { fixed_ip_address: fixed.ip_address } : {}) };
        if (op === 'fip-allocate') {
          const networkId = str(b.networkId);
          if (!ID_RE.test(networkId)) throw new HttpError(400, 'Invalid network');
          const r = await c.request('network', 'POST', '/floatingips', { body: { floatingip: { floating_network_id: networkId, ...target } } });
          return { text: `Allocate public IP ${r.floatingip.floating_ip_address} and attach to ${fixed ? fixed.ip_address : port.id}` };
        }
        const fipId = str(b.floatingIpId);
        if (!ID_RE.test(fipId)) throw new HttpError(400, 'Invalid floating IP');
        const fip = await (pre.fip || fetchFip(c, fipId));
        if (fip.project_id && fip.project_id !== c.info.project.id) throw new HttpError(404, 'Floating IP not found in this project');
        if (fip.port_id) throw new HttpError(409, `Floating IP ${fip.floating_ip_address} is attached to another instance`);
        await c.request('network', 'PUT', `/floatingips/${fipId}`, { body: { floatingip: target } });
        return { text: `Attach public IP ${fip.floating_ip_address} to ${fixed ? fixed.ip_address : port.id}` };
      }
      case 'fip-disassociate': {
        const fipId = str(b.floatingIpId);
        if (!ID_RE.test(fipId)) throw new HttpError(400, 'Invalid floating IP');
        const [fip, ports] = await Promise.all([pre.fip || fetchFip(c, fipId), pre.ports || serverPorts(c, s.id)]);
        if (!ports.some((p) => p.id === fip.port_id)) throw new HttpError(400, 'This floating IP is not attached to this instance');
        await c.request('network', 'PUT', `/floatingips/${fipId}`, { body: { floatingip: { port_id: null } } });
        return { text: `Detach public IP ${fip.floating_ip_address} (kept in the project)` };
      }
      case 'meta-set': {
        const key = str(b.key);
        const value = String(b.value == null ? '' : b.value);
        if (!META_KEY_RE.test(key)) throw new HttpError(400, 'Key must be 1–255 characters and must not contain /');
        if (SYSTEM_META_RE.test(key)) throw new HttpError(400, `${key} is Nipa Cloud system metadata and cannot be edited here`);
        if (value.length > 255) throw new HttpError(400, 'Metadata value must be at most 255 characters');
        await c.request('compute', 'PUT', `/servers/${s.id}/metadata/${encodeURIComponent(key)}`, { body: { meta: { [key]: value } }, headers: NOVA });
        return { text: `metadata ${key} = ${value}` };
      }
      case 'meta-delete': {
        const key = str(b.key);
        if (!META_KEY_RE.test(key)) throw new HttpError(400, 'Invalid key');
        if (SYSTEM_META_RE.test(key)) throw new HttpError(400, `${key} is Nipa Cloud system metadata and cannot be deleted here`);
        await c.request('compute', 'DELETE', `/servers/${s.id}/metadata/${encodeURIComponent(key)}`, { headers: NOVA });
        return { text: `Delete metadata ${key}` };
      }
      case 'delete': {
        if (str(b.confirmName) !== s.name) throw new HttpError(400, 'The typed name does not match — nothing was deleted');
        await c.request('compute', 'DELETE', `/servers/${s.id}`, { headers: NOVA });
        return { text: `Delete instance ${s.name}` };
      }
      default:
        throw new HttpError(400, `Unknown action "${op}"`);
    }
  }

  router.post('/:pid/vms/:id/action', wrap(async (req, res) => {
    sameOrigin(req);
    const { c } = getClient(req, res);
    const b = req.body || {};
    const op = str(b.op);
    const pre = preload(c, req.params.id, op, b);
    const s = await getServer(c, req.params.id);
    let out;
    let error = null;
    try { out = await runOp(c, s, op, b, pre); } catch (e) { error = e; }
    // ลบเครื่อง = volume หลุดจากเครื่อง / ถูกลบ — ให้รายการครั้งถัดไปดึง volume ใหม่
    if (op === 'delete' && !error) volumesCache.delete(c.info.project.id);
    // เปิด console ไม่เปลี่ยนเครื่อง แต่บันทึกไว้ว่าใครเข้า
    audit({
      action: `vm.${op || 'unknown'}`, webUser: webUser(req), nipaUser: c.info.user.name, projectId: c.info.project.id, projectName: c.info.project.name,
      serverId: s.id,
      summary: { add: 0, remove: 0, groups: 1, ok: error ? 0 : 1, failed: error ? 1 : 0 },
      changes: [{ group: s.name, op: op === 'delete' ? 'remove' : 'update', rule: out ? out.text : op, ok: !error, error: error ? error.message : null }],
    });
    if (error) throw error;
    res.json({ ok: true, text: out.text, ...(out.result || {}) });
  }));
}

module.exports = { registerVmRoutes };
