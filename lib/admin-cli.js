'use strict';
/*
 * openstack CLI บนเครื่อง admin (ผ่าน SSH) — ใช้เพิ่ม user เข้า project
 *
 * ขั้นตอนเหมือนที่ทำด้วยมือ: ssh <user>@<host> -p <port>  ->  source openrc  ->  openstack ...
 * credential admin ใน openrc ไม่ออกจากเครื่องนั้น เว็บเก็บแค่ SSH password (lib/secrets.js)
 *
 * ความปลอดภัย
 *   - รันได้เฉพาะคำสั่งที่ module นี้สร้าง (ไม่มีช่องให้พิมพ์คำสั่งเอง) ทุก argument ถูก quote
 *   - จำ host key ตั้งแต่เชื่อมต่อครั้งแรก — ถ้าเปลี่ยนจะไม่ยอมเชื่อมต่อ (ล้างได้จากหน้าตั้งค่า)
 */

const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { Client } = require('ssh2');
const { loadSettings, saveSettings } = require('./settings');
const { getSecret } = require('./secrets');

const CMD_TIMEOUT_MS = 90 * 1000;
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

class AdminCliError extends Error {
  constructor(message, status) { super(message); this.status = status || 502; }
}

function config(override) {
  const s = loadSettings().adminHost;
  const o = override || {};
  return {
    host: o.host || s.host,
    port: Number(o.port || s.port) || 22,
    user: o.user || s.user,
    openrc: o.openrc || s.openrc || 'openrc',
    password: o.password || getSecret('adminSshPassword'),
    fingerprint: s.fingerprint,
    // pin host key เฉพาะเมื่อเชื่อมต่อเครื่องเดียวกับที่บันทึกไว้
    saved: !o.host || (o.host === s.host && Number(o.port || s.port) === s.port),
  };
}

function isConfigured() {
  const c = config();
  return Boolean(c.host && c.user && c.password);
}

function rememberFingerprint(fp) {
  const s = loadSettings();
  saveSettings({ ...s, adminHost: { ...s.adminHost, fingerprint: fp } });
}

// เชื่อมต่อ 1 ครั้ง แล้วให้ fn เรียก exec(args) ได้หลายคำสั่งใน session เดียว
// timeoutMs: เวลารวมของทั้ง session (งานหลายคนต่อครั้งให้เวลามากขึ้น)
function withAdmin(fn, override, timeoutMs = CMD_TIMEOUT_MS) {
  const c = config(override);
  if (!c.host || !c.user) return Promise.reject(new AdminCliError('ยังไม่ได้ตั้งค่าเครื่อง admin (host / SSH user) ในหน้าตั้งค่า', 400));
  if (!c.password) return Promise.reject(new AdminCliError('ยังไม่ได้ตั้ง SSH password ของเครื่อง admin ในหน้าตั้งค่า', 400));
  const mask = (t) => String(t).split(c.password).join('********');
  // "~/x" -> "$HOME"/'x' (ให้ ~ ขยายได้ แต่ส่วนที่เหลือยัง quote อยู่)
  const rc = c.openrc.startsWith('~/') ? `"$HOME"/${shq(c.openrc.slice(2))}` : shq(c.openrc);

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let fp = '';
    let keyError = null; // host key ไม่ตรงกับที่จำไว้ — ssh2 จะยิง error ทั่วไปตามมา ให้ใช้ข้อความนี้แทน
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.end();
      if (err) reject(err instanceof AdminCliError ? err : new AdminCliError(mask(err.message || err)));
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new AdminCliError('เครื่อง admin ตอบช้าเกินไป (หมดเวลา)')), timeoutMs);

    const exec = (args) => new Promise((res, rej) => {
      const script = `. ${rc} >/dev/null 2>&1 || { echo "source openrc ไม่สำเร็จ (${c.openrc})" >&2; exit 97; }; openstack ${args.map(shq).join(' ')}`;
      conn.exec(`bash -lc ${shq(script)}`, (err, stream) => {
        if (err) return rej(err);
        const od = new StringDecoder('utf8');
        const ed = new StringDecoder('utf8');
        let out = '';
        let errOut = '';
        let code = null;
        stream.on('data', (d) => { out += od.write(d); });
        stream.stderr.on('data', (d) => { errOut += ed.write(d); });
        stream.on('exit', (cd) => { code = cd; });
        stream.on('close', () => res({ code, out: mask(out + od.end()), err: mask(errOut + ed.end()).trim() }));
        stream.end();
      });
    });

    conn.on('ready', async () => {
      if (c.saved && !c.fingerprint) rememberFingerprint(fp);
      try { finish(null, await fn(exec, { fingerprint: fp })); } catch (e) { finish(e); }
    });
    conn.on('error', (e) => {
      if (keyError) finish(keyError);
      else if (/authentication/i.test(e.message)) finish(new AdminCliError(`SSH เข้าเครื่อง admin ไม่ได้: user หรือ password ไม่ถูกต้อง`, 401));
      else finish(new AdminCliError(`เชื่อมต่อเครื่อง admin ${c.host}:${c.port} ไม่ได้: ${e.code || e.message}`));
    });
    conn.on('keyboard-interactive', (_n, _i, _l, prompts, fin) => fin(prompts.map(() => c.password)));
    conn.connect({
      host: c.host,
      port: c.port,
      username: c.user,
      password: c.password,
      tryKeyboard: true,
      readyTimeout: 20000,
      hostVerifier: (key) => {
        fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
        if (c.saved && c.fingerprint && c.fingerprint !== fp) {
          keyError = new AdminCliError(`host key ของเครื่อง admin เปลี่ยนไป (จำไว้ ${c.fingerprint} แต่ได้ ${fp}) — ถ้าเปลี่ยนเครื่องจริง ให้ล้าง host key ในหน้าตั้งค่า`, 409);
          return false;
        }
        return true;
      },
    });
  });
}

const parseJson = (r, what) => {
  try { return JSON.parse(r.out); } catch { throw new AdminCliError(`${what}: อ่านผลไม่ได้ ${r.err || r.out.slice(0, 200)}`); }
};
const failMsg = (r) => r.err.split('\n').filter(Boolean).slice(-3).join(' ') || `exit ${r.code}`;

// ทดสอบจากหน้าตั้งค่า: SSH + source openrc + ขอ token ได้ (ไม่แสดงค่า token)
function test(override) {
  return withAdmin(async (exec, info) => {
    const r = await exec(['token', 'issue', '-f', 'json', '-c', 'expires', '-c', 'project_id', '-c', 'user_id']);
    if (r.code !== 0) throw new AdminCliError(`openstack ใช้ไม่ได้: ${failMsg(r)}`);
    const t = parseJson(r, 'token issue');
    return { fingerprint: info.fingerprint, userId: t.user_id, projectId: t.project_id, expires: t.expires };
  }, override);
}

const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$|^[A-Za-z0-9._-]{1,64}$/;
const PROJECT_ID_RE = /^[0-9a-f]{32}$/i;
const PROJECT_NAME_RE = /^[^\x00-\x1f\x7f]{1,64}$/;
const DOMAIN_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ROLE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_USERS = 30;
const PARALLEL = 4; // จำนวนคำสั่ง openstack ที่รันพร้อมกันใน SSH session เดียว (MaxSessions ของ sshd ปกติ = 10)

// เวลารวมของ session ตามจำนวนคำสั่ง (openstack CLI ใช้ราว 2-5 วินาทีต่อคำสั่ง)
const budget = (calls) => Math.min(10 * 60 * 1000, CMD_TIMEOUT_MS + Math.ceil(calls / PARALLEL) * 15 * 1000);

async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const enabledOf = (x) => x.enabled !== false && x.enabled !== 'False';

// หา project จาก ID หรือชื่อ (ชื่อต้องระบุ domain)
async function resolveProject(exec, project, projectDomain) {
  const byId = PROJECT_ID_RE.test(project);
  const pr = await exec(byId ? ['project', 'show', project, '-f', 'json'] : ['project', 'show', '--domain', projectDomain, project, '-f', 'json']);
  if (pr.code !== 0) {
    if (/more than one/i.test(pr.err)) throw new AdminCliError(`มี project ชื่อ "${project}" มากกว่า 1 อัน — ใช้ project ID แทน`, 404);
    if (/no project|could not find|not found/i.test(pr.err)) throw new AdminCliError(`ไม่พบ project "${project}"${byId ? '' : ` ใน domain ${projectDomain}`}`, 404);
    throw new AdminCliError(`ตรวจ project ไม่ได้: ${failMsg(pr)}`);
  }
  const p = parseJson(pr, 'project show');
  return { id: p.id, name: p.name, domainId: p.domain_id, enabled: enabledOf(p), description: p.description || '' };
}

// หา user (email/ชื่อ) ใน domain — คืน null ถ้าไม่มี
async function resolveUser(exec, email, domain) {
  const r = await exec(['user', 'show', '--domain', domain, email, '-f', 'json']);
  if (r.code !== 0) {
    if (/no user|could not find|not found/i.test(r.err)) return null;
    throw new AdminCliError(`ตรวจ user "${email}" ไม่ได้: ${failMsg(r)}`);
  }
  const u = parseJson(r, 'user show');
  return { id: u.id, name: u.name, email: u.email || null, enabled: enabledOf(u) };
}

// role ที่ user มีโดยตรงใน project (ไม่รวม role ที่ได้ผ่านกลุ่ม)
async function rolesIn(exec, userId, projectId) {
  const r = await exec(['role', 'assignment', 'list', '--user', userId, '--project', projectId, '--names', '-f', 'json']);
  if (r.code !== 0) throw new AdminCliError(`ดู role ปัจจุบันไม่ได้: ${failMsg(r)}`);
  return [...new Set(parseJson(r, 'role assignment list').map((x) => String(x.Role || x.role || '').split('@')[0]).filter(Boolean))].sort();
}

function validateBatch({ project, projectDomain, userDomain, emails, roles }) {
  if (!PROJECT_ID_RE.test(project) && !PROJECT_NAME_RE.test(project)) throw new AdminCliError('project id / ชื่อ project ไม่ถูกต้อง', 400);
  if (!DOMAIN_RE.test(projectDomain)) throw new AdminCliError('domain ของ project ไม่ถูกต้อง', 400);
  if (!DOMAIN_RE.test(userDomain)) throw new AdminCliError('domain ของ user ไม่ถูกต้อง', 400);
  if (!Array.isArray(emails) || !emails.length) throw new AdminCliError('กรุณากรอก email อย่างน้อย 1 คน', 400);
  if (emails.length > MAX_USERS) throw new AdminCliError(`เพิ่มได้ครั้งละไม่เกิน ${MAX_USERS} คน`, 400);
  const bad = emails.filter((e) => !EMAIL_RE.test(e));
  if (bad.length) throw new AdminCliError(`email / username ไม่ถูกต้อง: ${bad.slice(0, 5).join(', ')}`, 400);
  if (!Array.isArray(roles) || !roles.length) throw new AdminCliError('กรุณาเลือก role อย่างน้อย 1 อัน', 400);
  if (roles.some((r) => !ROLE_RE.test(r))) throw new AdminCliError('role ไม่ถูกต้อง', 400);
}

// project + user แต่ละคน + role ปัจจุบัน + role ที่ต้องเพิ่ม
// status: ready | already | notfound | duplicate | error
async function plan(exec, inp) {
  const project = await resolveProject(exec, inp.project, inp.projectDomain);
  const rows = await mapLimit(inp.emails, PARALLEL, async (email) => {
    try {
      const user = await resolveUser(exec, email, inp.userDomain);
      if (!user) return { email, user: null, currentRoles: [], add: [], status: 'notfound' };
      const currentRoles = await rolesIn(exec, user.id, project.id);
      return { email, user, currentRoles, add: inp.roles.filter((r) => !currentRoles.includes(r)) };
    } catch (e) {
      return { email, user: null, currentRoles: [], add: [], status: 'error', error: e.message };
    }
  });
  const seen = new Set();
  for (const r of rows) {
    if (r.status) continue;
    if (seen.has(r.user.id)) { r.status = 'duplicate'; r.add = []; continue; }
    seen.add(r.user.id);
    r.status = r.add.length ? 'ready' : 'already';
  }
  return { project, rows };
}

function planMembers(inp) {
  try { validateBatch(inp); } catch (e) { return Promise.reject(e); }
  return withAdmin((exec) => plan(exec, inp), null, budget(1 + inp.emails.length * 2));
}

// ตรวจซ้ำ -> role add (ด้วย ID ที่หาได้) -> อ่าน role ใหม่ — ใน SSH session เดียว
// status หลังรัน: added | partial | failed (แถวอื่นคงสถานะจากการตรวจ)
function applyMembers(inp) {
  try { validateBatch(inp); } catch (e) { return Promise.reject(e); }
  return withAdmin(async (exec) => {
    const p = await plan(exec, inp);
    await mapLimit(p.rows.filter((r) => r.status === 'ready'), PARALLEL, async (row) => {
      row.results = [];
      for (const role of row.add) {
        const r = await exec(['role', 'add', '--user', row.user.id, '--project', p.project.id, role]);
        row.results.push({ role, ok: r.code === 0, error: r.code === 0 ? null : failMsg(r) });
      }
      try { row.roles = await rolesIn(exec, row.user.id, p.project.id); } catch (e) { row.verifyError = e.message; }
      // ถือว่าสำเร็จเมื่อ role ปรากฏจริงหลังรัน
      for (const x of row.results) {
        if (x.ok && row.roles && !row.roles.includes(x.role)) { x.ok = false; x.error = 'role ยังไม่ปรากฏใน project หลังรันคำสั่ง'; }
      }
      row.status = row.results.every((x) => x.ok) ? 'added' : row.results.some((x) => x.ok) ? 'partial' : 'failed';
    });
    return p;
  }, null, budget(1 + inp.emails.length * 4 + inp.emails.length * inp.roles.length));
}

// แก้ role ของ user 1 คนใน project: เพิ่ม/ถอน role แล้วอ่านผลใหม่
function setMemberRoles({ projectId, userId, add = [], remove = [] }) {
  if (!ID_RE.test(projectId)) return Promise.reject(new AdminCliError('project id ไม่ถูกต้อง', 400));
  if (!ID_RE.test(userId)) return Promise.reject(new AdminCliError('user id ไม่ถูกต้อง', 400));
  if (![...add, ...remove].length) return Promise.reject(new AdminCliError('ไม่มี role ที่ต้องเปลี่ยน', 400));
  if ([...add, ...remove].some((r) => !ROLE_RE.test(r))) return Promise.reject(new AdminCliError('role ไม่ถูกต้อง', 400));
  return withAdmin(async (exec) => {
    const results = [];
    // เพิ่มก่อนถอน — ถ้าล้มกลางทาง user จะไม่หลุดจาก project
    for (const [op, list] of [['add', add], ['remove', remove]]) {
      for (const role of list) {
        const r = await exec(['role', op, '--user', userId, '--project', projectId, role]);
        results.push({ op, role, ok: r.code === 0, error: r.code === 0 ? null : failMsg(r) });
      }
    }
    const roles = await rolesIn(exec, userId, projectId);
    for (const x of results) {
      if (x.ok && (x.op === 'add') !== roles.includes(x.role)) { x.ok = false; x.error = 'ผลใน project ไม่ตรงกับคำสั่งที่รัน'; }
    }
    return { roles, results };
  }, null, budget(add.length + remove.length + 1));
}

// รายชื่อ user ทั้ง domain (ใช้ช่วยพิมพ์ email ตอนเพิ่ม user) — อ่านอย่างเดียว
function listUsers(domain) {
  if (!DOMAIN_RE.test(domain)) return Promise.reject(new AdminCliError('domain ไม่ถูกต้อง', 400));
  return withAdmin(async (exec) => {
    const r = await exec(['user', 'list', '--domain', domain, '--long', '-f', 'json']);
    if (r.code !== 0) throw new AdminCliError(`ดึงรายชื่อ user ไม่ได้: ${failMsg(r)}`);
    return parseJson(r, 'user list')
      .map((u) => ({ id: u.ID || u.id, name: u.Name || u.name, email: u.Email || u.email || null, enabled: enabledOf({ enabled: u.Enabled != null ? u.Enabled : u.enabled }) }))
      .filter((u) => u.id && u.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }, null, 3 * 60 * 1000);
}

// ตั้ง quota: commands = [{ keys, args: ['quota', 'set', ...] }] ที่ lib/quota.js สร้าง — รันทีละคำสั่งใน SSH session เดียว
function runQuota(commands) {
  if (commands.some((c) => c.args[0] !== 'quota' || c.args[1] !== 'set' || !ID_RE.test(c.args[c.args.length - 1]))) return Promise.reject(new AdminCliError('คำสั่ง quota ไม่ถูกต้อง', 400));
  return withAdmin(async (exec) => {
    const out = [];
    for (const c of commands) {
      const r = await exec(c.args);
      out.push({ keys: c.keys, ok: r.code === 0, error: r.code === 0 ? null : failMsg(r) });
    }
    return out;
  }, null, budget(commands.length * 4));
}

// โควตาของ project ใดก็ได้ (ID หรือชื่อ) — ไม่ต้องมี Application Credential ของ project นั้น
// คืน { project, rows: [{ name, limit, used, reserved }] } · CLI บางรุ่นไม่มี --usage (ไม่มียอดใช้)
function showQuota(project, projectDomain) {
  if (!PROJECT_ID_RE.test(project) && !PROJECT_NAME_RE.test(project)) return Promise.reject(new AdminCliError('project id / ชื่อ project ไม่ถูกต้อง', 400));
  if (!DOMAIN_RE.test(projectDomain)) return Promise.reject(new AdminCliError('domain ของ project ไม่ถูกต้อง', 400));
  return withAdmin(async (exec) => {
    const p = await resolveProject(exec, project, projectDomain);
    let r = await exec(['quota', 'show', '--usage', '-f', 'json', p.id]);
    if (r.code !== 0) r = await exec(['quota', 'show', '-f', 'json', p.id]);
    if (r.code !== 0) throw new AdminCliError(`ดูโควตาไม่ได้: ${failMsg(r)}`);
    const data = parseJson(r, 'quota show');
    const pick = (o, ...keys) => keys.map((k) => o[k]).find((v) => v !== undefined);
    const rows = Array.isArray(data)
      ? data.map((x) => ({ name: pick(x, 'Resource', 'resource'), limit: pick(x, 'Limit', 'limit'), used: pick(x, 'In Use', 'in_use', 'Used', 'used'), reserved: pick(x, 'Reserved', 'reserved') }))
      : Object.entries(data).map(([name, v]) => (v && typeof v === 'object' ? { name, limit: v.limit, used: v.in_use ?? v.used, reserved: v.reserved } : { name, limit: v }));
    return { project: p, rows };
  });
}

// ข้อความคำสั่งที่จะรัน (แสดงให้ผู้ใช้ดูก่อนยืนยัน)
const describeRoleOp = (op, userId, projectId, role) => `openstack role ${op} --user ${userId} --project ${projectId} ${role}`;

module.exports = { isConfigured, test, planMembers, applyMembers, setMemberRoles, listUsers, describeRoleOp, runQuota, showQuota, MAX_USERS, AdminCliError };
