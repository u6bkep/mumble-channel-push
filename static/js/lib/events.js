// @ts-check
/**
 * The one live stream per tab: GET /api/v1/events (D.9), dispatched into store.js.
 *
 *   import { connect } from './events.js';
 *   connect({ servers: [1, 3] });   // or connect() for every in-scope server
 *
 * Stream state lives in the store (useStream()): 'connecting' | 'live' | 'down', plus the
 * daemon's ice_connected flag. A new connect() closes the previous connection.
 *
 * Reconnect policy (C lib table, D.9):
 *   - On EventSource `error` the source is closed and reopened by us (not by the browser)
 *     after a backoff of 1, 2, 5, 10, 30, 30, ... seconds. Every (re)open marks every sid
 *     not live until its fresh snapshot arrives (this also covers sids a new `servers=`
 *     filter no longer streams). A `hello` resets the failure count.
 *   - visibilitychange -> visible (and window `online`) reconnects immediately unless live.
 *     On visible, a "live" stream whose last frame is older than 20 s is reopened too: a
 *     phone resuming from the background can hold a dead socket that only the 45 s
 *     watchdog would notice, showing stale data as live until then.
 *   - Watchdog: 45 s without any frame means dead.
 *   - After 3 consecutive failures, GET /api/v1/me tells a 401 (redirect to login) apart
 *     from the network being down (state 'down').
 *
 * WATCHDOG NOTE (deviation from D.9): an SSE comment line (`: ka`) is invisible to
 * EventSource listeners, so a browser cannot observe it. The watchdog and the resume check
 * rely on the backend ALSO sending a named keep-alive every 15 s (src/api/events.rs does):
 *     event: ka
 *     data: {}
 */

import { applyEvent, resetForHello, markAllNotLive, setStream } from './store.js';
import { api, apiUrl, redirectToLogin, ApiError } from './api.js';

export const EVENT_TYPES = Object.freeze([
  'hello', 'snapshot', 'server', 'server_removed', 'channel', 'channel_removed',
  'user', 'user_removed', 'invalidate', 'daemon', 'ka',
]);

const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
const WATCHDOG_MS = 45_000;
/** On resume, a live stream silent for longer than this is reopened (ka arrives every 15 s). */
const RESUME_STALE_MS = 20_000;
const PROBE_AFTER_FAILURES = 3;

/**
 * Default /me probe. Resolves 'ok' | 'unauthenticated' | 'unreachable'.
 * @returns {Promise<'ok'|'unauthenticated'|'unreachable'>}
 */
async function probeMe() {
  try {
    await api.get('/me', { noLoginRedirect: true });
    return 'ok';
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return 'unauthenticated';
    if (e instanceof ApiError && e.status === 0) return 'unreachable';
    return 'ok'; // the backend answered; the stream problem is something else
  }
}

/**
 * @typedef {Object} ConnectOptions
 * @property {number[]|null} [servers]       narrow the subscription (A.4 `servers=`)
 * @property {any} [EventSourceImpl]         injectable for tests (default window.EventSource)
 * @property {number[]} [backoffMs]
 * @property {number} [watchdogMs]
 * @property {number} [resumeStaleMs]
 * @property {() => Promise<'ok'|'unauthenticated'|'unreachable'>} [probe]
 */

/**
 * @typedef {Object} Connection
 * @property {() => void} close
 * @property {() => void} reconnectNow
 * @property {() => any} source               the current EventSource (tests)
 * @property {string} url
 * @property {boolean} filtered
 */

/** @type {Connection|null} */
let current = null;

/**
 * Open (or replace) the tab's stream.
 * @param {ConnectOptions} [opts]
 * @returns {Connection}
 */
export function connect(opts = {}) {
  if (current) current.close();
  current = createConnection(opts);
  return current;
}

/** Close the tab's stream, if any. */
export function disconnect() {
  if (current) current.close();
  current = null;
}

/** @returns {Connection|null} */
export function currentConnection() {
  return current;
}

/**
 * @param {ConnectOptions} opts
 * @returns {Connection}
 */
function createConnection({
  servers = null,
  EventSourceImpl = globalThis.EventSource,
  backoffMs = DEFAULT_BACKOFF_MS,
  watchdogMs = WATCHDOG_MS,
  resumeStaleMs = RESUME_STALE_MS,
  probe = probeMe,
} = {}) {
  const filtered = Array.isArray(servers) && servers.length > 0;
  const url = apiUrl('/events', filtered ? { servers: /** @type {number[]} */ (servers) } : undefined);

  /** @type {any} */
  let es = null;
  let closed = false;
  let live = false; // hello received on the current source
  let lastFrameAt = 0; // ms timestamp of the last frame on the current source
  let failures = 0;
  /** @type {any} */
  let retryTimer = null;
  /** @type {any} */
  let watchdogTimer = null;

  function armWatchdog() {
    clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      console.warn(`mpa events: no frame for ${watchdogMs / 1000}s, reconnecting`);
      fail();
    }, watchdogMs);
  }

  /** @param {MessageEvent} e */
  function onFrame(e) {
    if (closed) return;
    armWatchdog();
    lastFrameAt = Date.now();
    if (e.type === 'ka') return;
    let data;
    try {
      data = JSON.parse(e.data);
    } catch {
      console.warn('mpa events: bad JSON in', e.type, e.data);
      return;
    }
    if (e.type === 'hello') {
      live = true;
      failures = 0;
      resetForHello(data, { filter: filtered ? /** @type {number[]} */ (servers) : null });
      setStream({ state: 'live', failures: 0 });
      return;
    }
    applyEvent({ type: /** @type {any} */ (e.type), data });
  }

  function teardown() {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
    if (es) {
      for (const t of EVENT_TYPES) es.removeEventListener(t, onFrame);
      es.onopen = es.onerror = null;
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    es = null;
    live = false;
  }

  function open() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (closed) return;
    teardown();
    markAllNotLive();
    setStream({ state: 'connecting' });
    try {
      es = new EventSourceImpl(url);
    } catch (e) {
      console.error('mpa events: cannot create EventSource', e);
      fail();
      return;
    }
    es.onopen = armWatchdog;
    es.onerror = fail;
    for (const t of EVENT_TYPES) es.addEventListener(t, onFrame);
    armWatchdog();
  }

  function fail() {
    if (closed) return;
    teardown();
    markAllNotLive();
    failures += 1;
    const delay = backoffMs[Math.min(failures - 1, backoffMs.length - 1)];
    setStream({ state: 'connecting', failures });
    retryTimer = setTimeout(open, delay);
    if (failures >= PROBE_AFTER_FAILURES) {
      probe().then((r) => {
        if (closed || live) return;
        if (r === 'unauthenticated') redirectToLogin();
        else if (r === 'unreachable') setStream({ state: 'down' });
      });
    }
  }

  function reconnectNow() {
    if (closed || live) return;
    open();
  }

  function onVisibility() {
    if (document.visibilityState !== 'visible') return;
    if (!closed && live && Date.now() - lastFrameAt > resumeStaleMs) {
      console.info(`mpa events: resumed after ${Math.round((Date.now() - lastFrameAt) / 1000)}s without a frame, reconnecting`);
      open();
      return;
    }
    reconnectNow();
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') window.addEventListener('online', reconnectNow);

  open();

  return {
    url,
    filtered,
    source: () => es,
    reconnectNow,
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      teardown();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined') window.removeEventListener('online', reconnectNow);
    },
  };
}
