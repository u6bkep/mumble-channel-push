// @ts-check
/**
 * Mock for GET /api/v1/audit (Panel activity), added by F2 without touching
 * backend.js: withAudit() wraps a backend's handle(). It serves ~240 seeded
 * entries over the last few days, and records each successful mutating
 * /api/v1 request made in this tab as a new entry ("session:ben", action
 * derived from the path), so the page can be exercised end to end.
 *
 *   const backend = withAudit(createBackend(world, hub), world);
 *
 * Query: limit (default 100, max 500), before (id cursor), sid. Admin only.
 */

import { prng, nowSecs, json, error } from './util.js';

/** @typedef {{id: number, ts: number, principal: string, action: string, sid: number|null, detail: string}} AuditEntry */

const PRINCIPALS = ['session:ben', 'session:ben', 'session:ben', 'key:backup-script', 'session:alice-admin', 'kiosk:lobby-display'];
/** @type {[string, boolean, (r: ReturnType<typeof prng>) => string][]} action, has sid, detail */
const ACTIONS = [
  ['session.kick', true, (r) => `session=${r.int(2, 60)} reason=spam`],
  ['session.update', true, (r) => `session=${r.int(2, 60)} mute=true`],
  ['session.move', true, (r) => `session=${r.int(2, 60)} channel=${r.int(1, 14)}`],
  ['ban.create', true, (r) => `id=${r.int(1, 9)} address=203.0.113.${r.int(1, 254)}/32 duration=3600`],
  ['ban.delete', true, (r) => `id=${r.int(1, 9)}`],
  ['config.set', true, (r) => `key=${r.pick(['welcometext', 'users', 'bandwidth', 'registername'])}`],
  ['config.delete', true, () => 'key=timeout'],
  ['channel.create', true, (r) => `id=${r.int(20, 40)} parent=0 name=Room ${r.int(1, 9)}`],
  ['channel.update', true, (r) => `id=${r.int(1, 14)} name position`],
  ['registration.create', true, (r) => `uid=${r.int(10, 99)} name=${r.pick(['dave', 'erin', 'frank'])}`],
  ['server.restart', true, () => ''],
  ['server.stop', true, () => ''],
  ['server.start', true, () => ''],
  ['key.create', false, (r) => `id=k_${r.int(1000, 9999)} level=${r.pick(['read', 'admin'])}`],
  ['key.revoke', false, (r) => `id=k_${r.int(1000, 9999)}`],
];

/** @returns {AuditEntry[]} oldest first */
function seed() {
  const r = prng(0xa0d17);
  const now = nowSecs();
  /** @type {AuditEntry[]} */
  const out = [];
  let ts = now - 6 * 86400;
  for (let i = 1; i <= 240; i++) {
    ts += r.int(60, 4000);
    if (ts > now - 30) break;
    const [action, hasSid, detail] = r.pick(ACTIONS);
    out.push({ id: i, ts, principal: r.pick(PRINCIPALS), action, sid: hasSid ? r.pick([1, 1, 1, 2]) : null, detail: detail(r) });
  }
  return out;
}

/**
 * "POST /api/v1/servers/1/bans" -> {action: 'bans.post', sid: 1}; good enough for a mock.
 * @param {string} method @param {string} path
 */
function describe(method, path) {
  const parts = path.replace(/^\/api\/v1\//, '').split('/').filter(Boolean);
  let sid = null;
  if (parts[0] === 'servers' && /^\d+$/.test(parts[1] || '')) {
    sid = Number(parts[1]);
    parts.splice(0, 2);
  }
  const words = parts.filter((p) => !/^\d+$/.test(p) && !/^[ks]_/.test(p));
  const resource = words[0] || 'server';
  const verb = words.length > 1 ? words[words.length - 1] : { POST: 'create', PUT: 'set', PATCH: 'update', DELETE: 'delete' }[method] || method.toLowerCase();
  const ids = parts.filter((p) => /^\d+$/.test(p) || /^[ks]_/.test(p));
  return { action: `${resource.replace(/s$/, '')}.${verb}`, sid, detail: ids.length ? `id=${ids.join('/')}` : '' };
}

/**
 * @param {{handle: (req: {method: string, url: URL, headers: Headers, body: any}) => Promise<any>}} backend
 * @param {{role: string}} world
 */
export function withAudit(backend, world) {
  const entries = seed();
  let nextId = entries.length ? entries[entries.length - 1].id + 1 : 1;

  /** @param {{method: string, url: URL, headers: Headers, body: any}} req */
  async function handle(req) {
    const method = req.method.toUpperCase();
    const path = req.url.pathname;
    if (path === '/api/v1/audit') {
      if (method !== 'GET') return error(405, 'bad_request', `${method} not allowed here`);
      if (world.role !== 'admin') return error(403, 'forbidden', 'This needs the admin role');
      const q = req.url.searchParams;
      const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 100));
      const before = q.has('before') ? Number(q.get('before')) : Infinity;
      const sid = q.has('sid') ? Number(q.get('sid')) : null;
      const page = [];
      for (let i = entries.length - 1; i >= 0 && page.length < limit; i--) {
        const e = entries[i];
        if (e.id >= before) continue;
        if (sid != null && e.sid !== sid) continue;
        page.push(e);
      }
      return json(200, { entries: page, next_before: page.length === limit ? page[page.length - 1].id : null });
    }
    const res = await backend.handle(req);
    if (res && res.status >= 200 && res.status < 300 && method !== 'GET' && method !== 'HEAD' && path.startsWith('/api/v1/')) {
      const d = describe(method, path);
      entries.push({ id: nextId++, ts: nowSecs(), principal: 'session:ben', ...d });
    }
    return res;
  }

  return { ...backend, handle };
}
