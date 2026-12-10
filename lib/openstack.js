'use strict';
/*
 * OpenStack client แบบเบา ๆ สำหรับ Nipa Cloud public API (Keystone v3 + service catalog)
 *
 * login ด้วย Application Credential (ผูกกับ 1 project) -> ได้ token + catalog
 * แล้วเรียก service อื่นผ่าน endpoint ใน catalog (neutron / nova / ...)
 * token จะถูกต่ออายุอัตโนมัติเมื่อใกล้หมด หรือเมื่อได้ 401
 *
 * ไม่ใช้ dependency เพิ่ม — fetch ของ Node 18+
 */

const DEFAULT_TIMEOUT = 30000;
const RENEW_BEFORE_MS = 5 * 60 * 1000;

class OpenStackError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

// ดึงข้อความ error จากรูปแบบต่าง ๆ ของ OpenStack ({NeutronError:{message}}, {badRequest:{message}}, {error:{message}} ...)
function osErrorMessage(body, fallback) {
  if (!body || typeof body !== 'object') return fallback;
  if (typeof body.message === 'string') return body.message;
  for (const v of Object.values(body)) {
    if (v && typeof v === 'object' && typeof v.message === 'string') return v.message;
  }
  return fallback;
}

class OpenStackClient {
  constructor({ authUrl, credId, credSecret, region }) {
    this.authUrl = String(authUrl).replace(/\/+$/, '');
    this.credId = credId;
    this.credSecret = credSecret;
    this.region = region || null;
    this.token = null;
    this.expiresAt = 0;
    this.info = null;        // { project, user, roles, appCred, region }
    this.endpoints = {};     // service type -> public URL
    this.authPromise = null;
  }

  async authenticate() {
    if (this.authPromise) return this.authPromise;
    this.authPromise = (async () => {
      let res;
      try {
        res = await fetch(`${this.authUrl}/v3/auth/tokens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            auth: { identity: { methods: ['application_credential'], application_credential: { id: this.credId, secret: this.credSecret } } },
          }),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT),
        });
      } catch (e) {
        throw new OpenStackError(502, `เชื่อมต่อ ${this.authUrl} ไม่ได้: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
      }
      const body = await res.json().catch(() => null);
      if (res.status === 401) throw new OpenStackError(401, 'Application Credential ID หรือ Secret ไม่ถูกต้อง (หรือ credential หมดอายุ / ถูกลบแล้ว)');
      if (res.status !== 201) throw new OpenStackError(res.status, `login ไม่สำเร็จ: ${osErrorMessage(body, `HTTP ${res.status}`)}`);

      const t = body.token;
      if (!t.project) throw new OpenStackError(400, 'credential นี้ไม่ได้ผูกกับ project');
      const regions = new Set();
      for (const s of t.catalog || []) for (const e of s.endpoints) if (e.interface === 'public') regions.add(e.region_id || e.region);
      const region = this.region && regions.has(this.region) ? this.region : [...regions][0];
      const endpoints = {};
      for (const s of t.catalog || []) {
        const e = s.endpoints.find((x) => x.interface === 'public' && (x.region_id || x.region) === region);
        if (e) endpoints[s.type] = e.url.replace(/\/+$/, '');
      }

      this.token = res.headers.get('x-subject-token');
      this.expiresAt = Date.parse(t.expires_at);
      this.endpoints = endpoints;
      this.info = {
        project: { id: t.project.id, name: t.project.name, domain: t.project.domain && t.project.domain.name },
        user: { id: t.user.id, name: t.user.name },
        roles: (t.roles || []).map((r) => r.name),
        appCred: t.application_credential ? { id: t.application_credential.id, name: t.application_credential.name, restricted: t.application_credential.restricted } : null,
        region,
        regions: [...regions],
        expiresAt: this.expiresAt,
      };
      return this.info;
    })();
    try {
      return await this.authPromise;
    } finally {
      this.authPromise = null;
    }
  }

  async ensureToken() {
    if (!this.token || Date.now() > this.expiresAt - RENEW_BEFORE_MS) await this.authenticate();
  }

  endpoint(type) {
    const url = this.endpoints[type];
    if (!url) throw new OpenStackError(501, `project นี้ไม่มี service '${type}' ใน catalog`);
    return url;
  }

  // service: 'network' | 'compute' | 'image' | 'volumev3' | ...
  async request(service, method, path, { body, query, headers, retry = true, timeout = DEFAULT_TIMEOUT } = {}) {
    await this.ensureToken();
    let base = this.endpoint(service);
    if (service === 'network' && !/\/v2\.0$/.test(base)) base += '/v2.0';
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    let res;
    try {
      res = await fetch(`${base}${path}${qs}`, {
        method,
        headers: {
          'X-Auth-Token': this.token,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(headers || {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new OpenStackError(502, `เรียก ${service} ไม่ได้: ${e.name === 'TimeoutError' ? 'หมดเวลา' : e.message}`);
    }
    if (res.status === 401 && retry) {
      this.token = null;
      return this.request(service, method, path, { body, query, headers, retry: false, timeout });
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      const msg = osErrorMessage(data, `HTTP ${res.status}`);
      throw new OpenStackError(res.status, msg, data);
    }
    return data;
  }

  // ยกเลิก token ปัจจุบัน (ใช้ตอน disconnect)
  async revoke() {
    if (!this.token) return;
    const token = this.token;
    this.token = null;
    try {
      await fetch(`${this.authUrl}/v3/auth/tokens`, {
        method: 'DELETE',
        headers: { 'X-Auth-Token': token, 'X-Subject-Token': token },
        signal: AbortSignal.timeout(10000),
      });
    } catch { /* ไม่สำคัญ — token จะหมดอายุเอง */ }
  }
}

module.exports = { OpenStackClient, OpenStackError };
