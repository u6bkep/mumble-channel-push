// @ts-check
/**
 * Mock backend entry point (F0a). Enabled by main.js with `?mock=1` (admin) or
 * `?mock=viewer`; see main.js for how the choice persists in sessionStorage.
 *
 *   import { installMock } from './mock/index.js';
 *   const mock = installMock({ role: 'admin' });
 *
 * It replaces window.fetch for /api/v1/*, the legacy GET /servers and GET /<sid>, and
 * POST /auth/logout; and window.EventSource for /api/v1/events and /listen/<sid>.
 * Everything else goes to the real implementations.
 *
 * Controls for manual testing are on window.__mpaMock:
 *   dropStream()          simulate a network drop now
 *   setDaemon(false|true) Ice link down/up (daemon events; API returns 503 while down)
 *   pause() / resume()    stop/start the scripted activity and the 60 s drops
 *   step()                one scripted change now
 *   setRole('viewer'|'admin')  switch role (reload the stream to see the effect)
 *   world                 the raw in-memory state
 *
 * Release builds exclude static/js/mock/** (E.4).
 */

import { buildWorld } from './fixtures.js';
import { createBackend } from './backend.js';
import { withAudit } from './audit.js';
import { Hub, makeEventSourceClass } from './stream.js';
import { startEmitter } from './emitter.js';

/** @param {string} pathname */
function isMockFetchPath(pathname) {
  return pathname.startsWith('/api/v1/') || pathname === '/servers' || /^\/\d+$/.test(pathname) || pathname === '/auth/logout';
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let installed = /** @type {any} */ (null);

/**
 * @typedef {Object} MockOptions
 * @property {'admin'|'viewer'} [role]
 * @property {number} [latencyMs]       base latency per request; jittered +-50%
 * @property {number} [dropEveryMs]     0 disables the periodic stream drop
 * @property {boolean} [emitter]        false disables the scripted activity
 */

/**
 * Install the mock (idempotent: a second call returns the first instance).
 * @param {MockOptions} [opts]
 */
export function installMock({ role = 'admin', latencyMs = 60, dropEveryMs = 60_000, emitter = true } = {}) {
  if (installed) return installed;
  const world = buildWorld();
  world.role = role;
  const hub = new Hub();
  hub.latencyMs = latencyMs;
  const backend = withAudit(createBackend(world, hub), world); // + GET /api/v1/audit (F2)
  const em = emitter ? startEmitter(world, backend, hub, { dropEveryMs }) : null;

  const realFetch = window.fetch.bind(window);
  const RealEventSource = window.EventSource;
  const jitter = () => (latencyMs > 0 ? Math.round(latencyMs * (0.5 + Math.random())) : 0);

  /**
   * @param {RequestInfo|URL} input
   * @param {RequestInit} [init]
   */
  async function mockFetch(input, init) {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== location.origin || !isMockFetchPath(url.pathname)) return realFetch(input, init);
    const text = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
    let body;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        return new Response(JSON.stringify({ error: { code: 'bad_request', message: 'Malformed JSON', details: {} } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    await sleep(jitter());
    if (req.signal && req.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const res = await backend.handle({ method: req.method, url, headers: req.headers, body });
    if (!res) return realFetch(input, init);
    const headers = new Headers(res.headers || {});
    if (res.blob) {
      headers.set('Content-Type', res.blob.type || 'application/octet-stream');
      return new Response(res.blob, { status: res.status, headers });
    }
    if (res.status === 204 || res.status === 304 || res.body === undefined) return new Response(null, { status: res.status, headers });
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(res.body), { status: res.status, headers });
  }

  window.fetch = mockFetch;
  /** @type {any} */ (window).EventSource = makeEventSourceClass(hub, RealEventSource);

  installed = {
    world,
    hub,
    backend,
    emitter: em,
    dropStream: () => hub.drop(),
    /** @param {boolean} up */
    setDaemon(up) {
      world.daemon.ice_connected = up;
      hub.send('daemon', { ice_connected: up });
      if (up) for (const s of world.servers.values()) backend.emitSnapshot(s);
    },
    pause: () => em && em.pause(),
    resume: () => em && em.resume(),
    step: () => em && em.step(),
    /** @param {'admin'|'viewer'} r */
    setRole(r) {
      world.role = r;
    },
    uninstall() {
      em && em.stop();
      clearInterval(hub.kaTimer);
      window.fetch = realFetch;
      /** @type {any} */ (window).EventSource = RealEventSource;
      installed = null;
    },
  };
  /** @type {any} */ (window).__mpaMock = installed;
  console.info(`mpa: mock backend installed (role ${role}); controls on window.__mpaMock`);
  return installed;
}
