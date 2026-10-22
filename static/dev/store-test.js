// @ts-check
/**
 * Self-test for store.js (snapshot, ordered events, stale rev, mutations, hooks) and
 * events.js (reconnect with a scripted fake EventSource, watchdog, /me probe), then an
 * end-to-end run against the mock backend (snapshots, scripted events, stream drop and
 * reconnect) and a smoke test that calls every section-D endpoint of the mock.
 *
 * Results render into the page; document.body.dataset.result ends as "pass" or "fail".
 */

import { html, render } from '../vendor/preact-htm.mjs';
import * as store from '../js/lib/store.js';
import { connect, disconnect } from '../js/lib/events.js';
import { api, ApiError } from '../js/lib/api.js';

const results = /** @type {HTMLOListElement} */ (document.getElementById('results'));
const summary = /** @type {HTMLElement} */ (document.getElementById('summary'));
let passed = 0;
let failed = 0;

/** @param {string} name */
function group(name) {
  const li = document.createElement('li');
  li.className = 'group';
  li.textContent = name;
  results.appendChild(li);
}

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {any} [detail]
 */
function check(name, ok, detail) {
  const li = document.createElement('li');
  li.className = ok ? 'pass' : 'fail';
  li.textContent = name;
  if (!ok && detail !== undefined) {
    const d = document.createElement('div');
    d.className = 'detail';
    d.textContent = typeof detail === 'string' ? detail : JSON.stringify(detail);
    li.appendChild(d);
  }
  results.appendChild(li);
  if (ok) passed++;
  else {
    failed++;
    console.error('FAIL', name, detail);
  }
}

/** @param {any} a @param {any} b */
const eq = (name, a, b) => check(name, Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b), { got: a, want: b });

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll until fn() is truthy or the timeout passes.
 * @param {() => any} fn
 * @param {number} [timeoutMs]
 */
async function until(fn, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(10);
  }
  return !!fn();
}

// ---------------------------------------------------------------- fixtures

const server1 = (over = {}) => ({
  sid: 1, name: 'One', running: true, boot: true, started_at: 1000, online: 2, max_users: 100,
  host: '', port: 64738, connect_url: null, default_channel: 0, restart_pending: [], ...over,
});
const chan = (id, parent, name, position = 0) => ({ id, parent, name, position, links: [], temporary: false, has_description: false });
const user = (session, channel, name, over = {}) => ({
  session, userid: -1, name, channel, mute: false, deaf: false, suppress: false, self_mute: false,
  self_deaf: false, priority_speaker: false, recording: false, connected_at: 1000, ...over,
});
const snap = (rev, over = {}) => ({
  sid: 1, rev, server: server1(),
  channels: [chan(0, -1, 'Root'), chan(1, 0, 'Lobby')],
  users: [user(1, 0, 'alice'), user(2, 1, 'bob')],
  ...over,
});

// ---------------------------------------------------------------- A. store

async function testStore() {
  group('A. store.js: snapshot, ordered events, stale rev');
  store._resetForTests();

  eq('incremental event before any snapshot is ignored', store.applyEvent({ type: 'user', data: { sid: 1, rev: 5, user: user(9, 0, 'x'), cause: 'connected' } }), 'ignored');

  eq('snapshot applies', store.applyEvent({ type: 'snapshot', data: snap(10) }), 'applied');
  let st = store.getSid(1);
  eq('snapshot sets rev', st?.rev, 10);
  eq('snapshot marks live', st?.live, true);
  eq('snapshot channels', st?.channels.size, 2);
  eq('snapshot users', st?.users.size, 2);
  eq('online count from users', store.onlineCount(st), 2);
  eq('getServers lists it', store.getServers().map((s) => s.sid), [1]);

  const aliceBefore = st?.users.get(1);
  const listBefore = store.getServers();
  eq('user connect rev 11', store.applyEvent({ type: 'user', data: { sid: 1, rev: 11, user: user(3, 1, 'carol'), cause: 'connected' } }), 'applied');
  eq('channel rev 12', store.applyEvent({ type: 'channel', data: { sid: 1, rev: 12, channel: chan(2, 0, 'AFK', 5) } }), 'applied');
  eq('user move rev 13', store.applyEvent({ type: 'user', data: { sid: 1, rev: 13, user: user(2, 2, 'bob'), cause: 'state' } }), 'applied');
  eq('user_removed rev 14', store.applyEvent({ type: 'user_removed', data: { sid: 1, rev: 14, session: 3 } }), 'applied');
  eq('channel_removed rev 15', store.applyEvent({ type: 'channel_removed', data: { sid: 1, rev: 15, id: 1 } }), 'applied');
  st = store.getSid(1);
  eq('rev follows the last event', st?.rev, 15);
  eq('channels after events', [...(st?.channels.keys() || [])].sort(), [0, 2]);
  eq('users after events', [...(st?.users.keys() || [])].sort(), [1, 2]);
  eq('bob moved', st?.users.get(2)?.channel, 2);
  eq('summary online tracks users', st?.server.online, 2);
  check('untouched user keeps identity', st?.users.get(1) === aliceBefore);
  check('servers list identity changes on change', store.getServers() !== listBefore);
  check('servers list identity stable without change', store.getServers() === store.getServers());

  const before = store.getSid(1);
  eq('stale user event (rev < store rev) dropped', store.applyEvent({ type: 'user', data: { sid: 1, rev: 12, user: user(1, 2, 'alice'), cause: 'state' } }), 'stale');
  eq('equal rev dropped', store.applyEvent({ type: 'user_removed', data: { sid: 1, rev: 15, session: 1 } }), 'stale');
  check('stale events leave state untouched (same object)', store.getSid(1) === before);
  eq('gap (rev 20 after 15) is applied', store.applyEvent({ type: 'user', data: { sid: 1, rev: 20, user: user(4, 0, 'dave'), cause: 'connected' } }), 'applied');
  eq('rev after gap', store.getSid(1)?.rev, 20);

  eq('mutation response newer than store applies', store.applyMutation(1, { rev: 21, user: user(4, 2, 'dave', { mute: true }) }), 'applied');
  eq('mutation response does not advance rev', store.getSid(1)?.rev, 20);
  eq('mutation applied state', store.getSid(1)?.users.get(4)?.mute, true);
  eq('stale mutation response (rev <= store rev) dropped', store.applyMutation(1, { rev: 20, user: user(4, 0, 'dave') }), 'stale');
  // The stream echo is what advances rev (the response may overtake lower-rev events).
  eq('echo of the mutation applies', store.applyEvent({ type: 'user', data: { sid: 1, rev: 21, user: user(4, 2, 'dave', { mute: true }), cause: 'state' } }), 'applied');
  eq('echo advances rev', store.getSid(1)?.rev, 21);

  // server stop / start
  store.applyEvent({ type: 'server', data: { sid: 1, server: server1({ running: false, online: 0, started_at: null }) } });
  st = store.getSid(1);
  eq('stop clears users', st?.users.size, 0);
  eq('stop clears channels', st?.channels.size, 0);
  eq('stop keeps rev', st?.rev, 21);
  eq('online 0 when stopped', store.onlineCount(st), 0);
  store.applyEvent({ type: 'server', data: { sid: 1, server: server1() } });
  store.applyEvent({ type: 'snapshot', data: snap(3) });
  eq('snapshot after restart replaces rev even if lower', store.getSid(1)?.rev, 3);
  eq('user event after lower snapshot applies', store.applyEvent({ type: 'user', data: { sid: 1, rev: 4, user: user(5, 0, 'erin'), cause: 'connected' } }), 'applied');

  // server create / remove, hello pruning
  store.applyEvent({ type: 'server', data: { sid: 7, server: server1({ sid: 7, name: 'Seven', running: false }) } });
  eq('server event for unknown sid creates it', store.getServers().map((s) => s.sid), [1, 7]);
  store.applyEvent({ type: 'server_removed', data: { sid: 7 } });
  eq('server_removed deletes it', store.getServers().map((s) => s.sid), [1]);
  store.applyEvent({ type: 'server', data: { sid: 8, server: server1({ sid: 8 }) } });
  store.resetForHello({ protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: 'x' } }, { filter: [1] });
  eq('filtered hello does not prune sids outside its filter', store.getServers().map((s) => s.sid), [1, 8]);
  store.resetForHello({ protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: 'x' } }, { filter: null });
  eq('unfiltered hello prunes sids not in the stream', store.getServers().map((s) => s.sid), [1]);
  eq('hello records role', store.getStream().role, 'admin');
  store.applyEvent({ type: 'server', data: { sid: 8, server: server1({ sid: 8 }) } });
  store.applyEvent({ type: 'server', data: { sid: 9, server: server1({ sid: 9 }) } });
  store.resetForHello({ protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: 'x' } }, { filter: [1, 9] });
  eq('filtered hello prunes unlisted sids inside its filter', store.getServers().map((s) => s.sid), [1, 8]);
  store.seedServers([server1(), server1({ sid: 9 }), server1({ sid: 10 })]);
  eq('seed skips a sid the filtered hello ruled out, seeds outside the filter', store.getServers().map((s) => s.sid), [1, 8, 10]);
  store.resetForHello({ protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: 'x' } }, { filter: null });
  store.seedServers([server1({ sid: 8 })]);
  eq('late seed does not re-create a sid pruned by hello', store.getServers().map((s) => s.sid), [1]);
  store.applyEvent({ type: 'server', data: { sid: 8, server: server1({ sid: 8, running: false }) } });
  store.seedServers([server1({ sid: 8 })]);
  eq('a server event brings it back into scope (seeded)', store.getSid(8)?.server.running, true);
  store.applyEvent({ type: 'server_removed', data: { sid: 8 } });
  store.seedServers([server1({ sid: 8 })]);
  eq('late seed does not re-create a sid removed by server_removed', store.getServers().map((s) => s.sid), [1]);

  // daemon down
  store.applyEvent({ type: 'daemon', data: { ice_connected: false } });
  eq('daemon down marks sids not live', store.getSid(1)?.live, false);
  eq('daemon flag stored', store.getStream().daemon.ice_connected, false);
  store.applyEvent({ type: 'daemon', data: { ice_connected: true } });
  store.applyEvent({ type: 'snapshot', data: snap(30) });
  eq('snapshot after daemon recovery restores live', store.getSid(1)?.live, true);

  // invalidate
  /** @type {any[]} */
  const seen = [];
  const off = store.onInvalidate((ev) => seen.push(ev));
  store.applyEvent({ type: 'invalidate', data: { sid: 1, resource: 'bans', id: null } });
  off();
  store.applyEvent({ type: 'invalidate', data: { sid: 1, resource: 'acl', id: 3 } });
  eq('invalidate listeners get events until unsubscribed', seen.map((e) => e.resource), ['bans']);

  // hooks: per-user subscription re-renders only for that user
  group('A2. store hooks');
  store._resetForTests();
  store.applyEvent({ type: 'snapshot', data: snap(10) });
  const counts = { alice: 0, list: 0 };
  function AliceRow() {
    const u = store.useUser(1, 1);
    counts.alice++;
    return html`<span>${u ? u.name + (u.mute ? ' (muted)' : '') : 'gone'}</span>`;
  }
  function Count() {
    const users = store.useUsers(1);
    counts.list++;
    return html`<span id="count">${users ? users.size : 0}</span>`;
  }
  const scratch = /** @type {HTMLElement} */ (document.getElementById('scratch'));
  render(html`<div><${AliceRow} /><${Count} /></div>`, scratch);
  await sleep(20);
  const a0 = counts.alice;
  const l0 = counts.list;
  store.applyEvent({ type: 'user', data: { sid: 1, rev: 11, user: user(2, 0, 'bob', { mute: true }), cause: 'state' } });
  await sleep(20);
  eq('unrelated user change does not re-render useUser(alice)', counts.alice, a0);
  eq('useUsers re-renders on any user change', counts.list, l0 + 1);
  store.applyEvent({ type: 'user', data: { sid: 1, rev: 12, user: user(1, 0, 'alice', { mute: true }), cause: 'state' } });
  await sleep(20);
  eq('useUser re-renders when that user changes', counts.alice, a0 + 1);
  check('rendered text follows the store', scratch.textContent?.includes('alice (muted)') === true, scratch.textContent);
  render(null, scratch);
}

// ---------------------------------------------------------------- B. events.js reconnect (scripted)

/** A scripted stand-in for EventSource. */
class FakeES extends EventTarget {
  /** @type {FakeES[]} */
  static instances = [];
  /** @param {string} url */
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    /** @type {any} */ this.onopen = null;
    /** @type {any} */ this.onerror = null;
    FakeES.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen && this.onopen(new Event('open'));
  }
  /** @param {string} type @param {any} data */
  emit(type, data) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  }
  fail() {
    this.readyState = 0;
    this.onerror && this.onerror(new Event('error'));
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

async function testReconnect() {
  group('B. events.js: reconnect, watchdog, probe (scripted EventSource)');
  store._resetForTests();
  FakeES.instances = [];
  let probes = 0;
  /** @type {'ok'|'unreachable'} */
  let probeResult = 'ok';
  connect({
    servers: [1],
    EventSourceImpl: FakeES,
    backoffMs: [30, 30, 30],
    watchdogMs: 400,
    resumeStaleMs: 200,
    probe: async () => {
      probes++;
      return probeResult;
    },
  });
  eq('one EventSource opened', FakeES.instances.length, 1);
  const es1 = FakeES.instances[0];
  check('subscription carries the servers filter', es1.url.endsWith('/api/v1/events?servers=1'), es1.url);
  eq('state connecting before hello', store.getStream().state, 'connecting');
  es1.open();
  es1.emit('hello', { protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: '1.5.735' } });
  eq('state live after hello', store.getStream().state, 'live');
  es1.emit('snapshot', snap(100));
  es1.emit('user', { sid: 1, rev: 101, user: user(3, 1, 'carol'), cause: 'connected' });
  es1.emit('user', { sid: 1, rev: 100, user: user(3, 0, 'carol'), cause: 'state' }); // stale
  eq('events dispatched in order; stale one dropped', store.getSid(1)?.users.get(3)?.channel, 1);
  eq('rev 101', store.getSid(1)?.rev, 101);

  // Network drop.
  es1.fail();
  check('first source closed on error', es1.closed);
  eq('state connecting after error', store.getStream().state, 'connecting');
  eq('sids marked not live after error', store.getSid(1)?.live, false);
  await until(() => FakeES.instances.length === 2, 1000);
  eq('reconnected with a new EventSource after backoff', FakeES.instances.length, 2);
  const es2 = FakeES.instances[1];
  es2.open();
  es2.emit('hello', { protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: '1.5.735' } });
  // A new backend process: rev restarts lower. The snapshot must still win.
  es2.emit('snapshot', snap(7, { users: [user(1, 0, 'alice')] }));
  eq('snapshot after reconnect replaces state', store.getSid(1)?.users.size, 1);
  eq('snapshot after reconnect sets the lower rev', store.getSid(1)?.rev, 7);
  eq('live again after snapshot', store.getSid(1)?.live, true);
  es2.emit('user', { sid: 1, rev: 8, user: user(6, 0, 'frank'), cause: 'connected' });
  eq('events after reconnect apply on the new rev', store.getSid(1)?.users.has(6), true);
  eq('stream live after reconnect', store.getStream().state, 'live');
  eq('failure count reset by hello', store.getStream().failures, 0);

  // Keep-alive frames reset the watchdog; silence trips it.
  for (let i = 0; i < 4; i++) {
    await sleep(150);
    es2.emit('ka', {});
  }
  eq('ka frames keep the stream alive past the watchdog period', FakeES.instances.length, 2);
  await until(() => FakeES.instances.length === 3, 1500);
  eq('watchdog reconnects after silence', FakeES.instances.length, 3);
  check('watchdog closed the silent source', es2.closed);

  // The watchdog trip counted as failure 1; a hello resets the count.
  const es3 = FakeES.instances[2];
  es3.open();
  es3.emit('hello', { protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: '1.5.735' } });
  eq('hello after the watchdog reconnect resets failures', store.getStream().failures, 0);

  // Three failures in a row -> /me probe; unreachable -> down.
  probeResult = 'unreachable';
  es3.fail();
  await until(() => FakeES.instances.length === 4, 1000);
  FakeES.instances[3].fail();
  await until(() => FakeES.instances.length === 5, 1000);
  eq('no probe before 3 consecutive failures', probes, 0);
  FakeES.instances[4].fail();
  await until(() => store.getStream().state === 'down', 1000);
  eq('probe after 3 consecutive failures', probes, 1);
  eq('state down when /me is unreachable', store.getStream().state, 'down');
  await until(() => FakeES.instances.length === 6, 1000);
  const es6 = FakeES.instances[5];
  es6.open();
  es6.emit('hello', { protocol: 1, role: 'admin', servers: [1], daemon: { ice_connected: true, version: '1.5.735' } });
  eq('recovers to live', store.getStream().state, 'live');
  es6.emit('snapshot', snap(50));

  // Resume (visibilitychange -> visible): a "live" stream silent past resumeStaleMs reopens.
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  eq('resume right after a frame keeps the stream', FakeES.instances.length, 6);
  await sleep(250);
  document.dispatchEvent(new Event('visibilitychange'));
  delete (/** @type {any} */ (document)).visibilityState;
  eq('resume after 250 ms of silence reopens the stream', FakeES.instances.length, 7);
  check('the silent source was closed', es6.closed);
  eq('sids not live until the new snapshot', store.getSid(1)?.live, false);
  disconnect();
  check('disconnect closes the source', FakeES.instances[6].closed);
}

// ---------------------------------------------------------------- C. mock end to end

/** @type {any} */
let mock = null;

async function testMockStream() {
  group('C. mock backend + events.js + store, end to end');
  store._resetForTests();
  const m = await import('../js/mock/index.js');
  mock = m.installMock({ role: 'admin', latencyMs: 5, dropEveryMs: 0, emitter: true });
  mock.pause(); // drive the emitter by hand
  const world = mock.world;

  connect({ backoffMs: [50] });
  const ok = await until(() => store.getSid(1)?.rev != null && store.getSid(2) != null, 3000);
  check('snapshots for both servers arrive', ok);
  const s1 = store.getSid(1);
  const s2 = store.getSid(2);
  eq('stream live', store.getStream().state, 'live');
  check('server 1 running with ~30 users', !!s1 && s1.server.running && s1.users.size >= 24 && s1.users.size <= 36, s1?.users.size);
  check('server 1 has ~15 nested channels', !!s1 && s1.channels.size >= 15, s1?.channels.size);
  check('channels nest at least 4 deep', (() => {
    if (!s1) return false;
    let max = 0;
    for (const c of s1.channels.values()) {
      let d = 0;
      let x = c;
      while (x && x.parent >= 0) {
        d++;
        x = /** @type {any} */ (s1.channels.get(x.parent));
      }
      max = Math.max(max, d);
    }
    return max >= 3;
  })());
  eq('server 2 is stopped', s2?.server.running, false);
  eq('stopped server has no users', s2?.users.size, 0);
  check('admin fields present for admin role', s1 ? [...s1.users.values()].every((u) => 'address' in u && 'has_comment' in u) : false);

  const rev0 = /** @type {number} */ (store.getSid(1)?.rev);
  const did = [];
  for (let i = 0; i < 12; i++) did.push(mock.step());
  await until(() => (store.getSid(1)?.rev || 0) >= rev0 + 12, 2000);
  check('scripted steps arrive as events (rev advanced)', (store.getSid(1)?.rev || 0) >= rev0 + 12, { rev0, rev: store.getSid(1)?.rev, did });
  const sameUsers = () => {
    const st = store.getSid(1);
    const w = world.servers.get(1);
    if (!st || !w) return false;
    if (st.users.size !== w.users.size) return false;
    for (const u of w.users.values()) {
      const s = st.users.get(u.session);
      if (!s || s.channel !== u.channel || s.self_mute !== u.self_mute || s.self_deaf !== u.self_deaf || s.mute !== u.mute) return false;
    }
    return true;
  };
  check('store mirrors the mock world after events', await until(sameUsers, 1000));
  check('the scripted steps include connects/disconnects/moves/mutes', did.some((d) => /^(connect|disconnect|move|self_mute|self_deaf|mute)/.test(d)), did);

  // Drop the stream; events.js must close, back off, reconnect and resnapshot.
  const before = store.getStream();
  mock.dropStream();
  eq('drop -> connecting', store.getStream().state, 'connecting');
  eq('drop -> sid not live', store.getSid(1)?.live, false);
  for (let i = 0; i < 3; i++) mock.step(); // changes while disconnected
  const back = await until(() => store.getStream().state === 'live' && store.getSid(1)?.live === true, 3000);
  check('reconnects and resnapshots after a drop', back);
  check('changes made while disconnected are in the new snapshot', await until(sameUsers, 1000));
  check('stream state object changed (subscribers notified)', store.getStream() !== before);

  // A mutation through the API applies immediately and its echo is dropped as stale.
  const target = [...world.servers.get(1).users.values()][0];
  const { data } = await api.patch(`/servers/1/sessions/${target.session}`, { body: { mute: true } });
  eq('mutation applies via applyMutation (or already via the echo)', ['applied', 'stale'].includes(store.applyMutation(1, data)), true);
  check('store shows the mutation', await until(() => store.getSid(1)?.users.get(target.session)?.mute === true, 1000));
  disconnect();
}

// ---------------------------------------------------------------- D. mock endpoint smoke test

async function testMockEndpoints() {
  group('D. mock serves every section-D endpoint');
  /**
   * @param {string} name
   * @param {() => Promise<any>} fn
   * @param {(r: any) => boolean} [pred]
   */
  const call = async (name, fn, pred = () => true) => {
    try {
      const r = await fn();
      check(name, pred(r), r && r.data !== undefined ? r.data : r);
      return r;
    } catch (e) {
      check(name, false, e instanceof ApiError ? `${e.status} ${e.code}: ${e.message}` : String(e));
      return null;
    }
  };
  /**
   * Expect an ApiError with this status/code.
   * @param {string} name
   * @param {() => Promise<any>} fn
   * @param {number} status
   * @param {string} code
   */
  const expectErr = async (name, fn, status, code) => {
    try {
      await fn();
      check(name, false, 'no error');
    } catch (e) {
      check(name, e instanceof ApiError && e.status === status && e.code === code, e instanceof ApiError ? `${e.status} ${e.code}` : String(e));
    }
  };

  // D.3
  await call('GET /me', () => api.get('/me'), (r) => r.data.role === 'admin');
  await call('GET /sessions', () => api.get('/sessions'), (r) => r.data.sessions.length === 2);
  const key = await call('POST /keys', () => api.post('/keys', { body: { name: 't', level: 'read', servers: '*', expires_at: null } }), (r) => r.status === 201 && r.data.secret.startsWith('mpa_'));
  await call('GET /keys', () => api.get('/keys'), (r) => r.data.keys.length === 3);
  await call('DELETE /keys/:id', () => api.del(`/keys/${key?.data.key.id}`), (r) => r.status === 204);
  await call('DELETE /sessions/others', () => api.del('/sessions/others'), (r) => r.status === 204);
  // D.4
  await call('GET /daemon', () => api.get('/daemon'), (r) => r.data.version.text === '1.5.735');
  await call('GET /servers', () => api.get('/servers'), (r) => r.data.servers.length === 2 && r.data.servers.some((s) => !s.running));
  await call('GET /servers/port-suggestion', () => api.get('/servers/port-suggestion'), (r) => r.data.port === 64740);
  await call('GET /servers/:sid', () => api.get('/servers/1'), (r) => r.data.name === 'Gecko Main');
  await expectErr('GET /servers/99 -> 404 not_found', () => api.get('/servers/99'), 404, 'not_found');
  const created = await call('POST /servers', () => api.post('/servers', { body: { name: 'Smoke', port: null, welcometext: null, superuser_password: null, start: true, boot: true } }), (r) => r.status === 201 && r.data.server.running && r.data.superuser_password);
  const nsid = created?.data.server.sid;
  await expectErr('DELETE running server without stop_first -> 409', () => api.del(`/servers/${nsid}`), 409, 'server_running');
  await call('POST /servers/:sid/stop', () => api.post(`/servers/${nsid}/stop`, { body: { message: 'bye', set_boot_false: true } }), (r) => r.data.running === false && r.data.boot === false);
  await call('POST /servers/:sid/start', () => api.post(`/servers/${nsid}/start`, { body: { set_boot: true } }), (r) => r.data.running && r.data.boot);
  await call('POST /servers/:sid/restart', () => api.post(`/servers/${nsid}/restart`, { body: { message: null } }), (r) => r.data.running);
  await call('POST /servers/:sid/superuser-password', () => api.post(`/servers/${nsid}/superuser-password`, { body: { password: null } }), (r) => r.data.password.length >= 8);
  await call('POST /servers/:sid/message', () => api.post('/servers/1/message', { body: { text: 'hi', channel: 0, tree: true } }), (r) => r.status === 204);
  await call('DELETE /servers/:sid?stop_first=true', () => api.del(`/servers/${nsid}`, { query: { stop_first: true } }), (r) => r.status === 204);
  // D.5
  const tree = await call('GET /servers/:sid/tree', () => api.get('/servers/1/tree'), (r) => r.data.users.length > 0 && r.data.channels.length >= 15);
  await call('GET /servers/2/tree (stopped: empty)', () => api.get('/servers/2/tree'), (r) => r.data.users.length === 0 && r.data.channels.length === 0);
  const sess = tree?.data.users.find((u) => u.userid === -1)?.session;
  const sessReg = tree?.data.users.find((u) => u.userid >= 0)?.session;
  await call('GET /sessions/:session', () => api.get(`/servers/1/sessions/${sess}`), (r) => typeof r.data.idle_secs === 'number' && 'cert' in r.data);
  await call('PATCH /sessions/:session deaf forces mute', () => api.patch(`/servers/1/sessions/${sess}`, { body: { deaf: true } }), (r) => r.data.user.deaf && r.data.user.mute && typeof r.data.rev === 'number');
  await call('PATCH /sessions/:session mute=false clears deaf', () => api.patch(`/servers/1/sessions/${sess}`, { body: { mute: false } }), (r) => !r.data.user.deaf && !r.data.user.mute);
  await call('PATCH /sessions/:session move', () => api.patch(`/servers/1/sessions/${sess}`, { body: { channel: 13 } }), (r) => r.data.user.channel === 13);
  await call('POST /sessions/:session/message', () => api.post(`/servers/1/sessions/${sess}/message`, { body: { text: 'hello' } }), (r) => r.status === 204);
  const certless = (await api.get('/servers/1/tree')).data.users;
  let regTarget = null;
  for (const u of certless) {
    if (u.userid !== -1) continue;
    const d = (await api.get(`/servers/1/sessions/${u.session}`)).data;
    if (d.cert) { regTarget = u.session; break; }
  }
  await call('POST /sessions/:session/register', () => api.post(`/servers/1/sessions/${regTarget}/register`, { body: { name: 'smoke_reg' } }), (r) => r.status === 201 && r.data.uid > 0);
  await expectErr('register with taken name -> 422 invalid_input', () => api.post(`/servers/1/sessions/${regTarget}/register`, { body: { name: 'alice' } }), 422, 'invalid_input');
  await call('POST /sessions/:session/ban', () => api.post(`/servers/1/sessions/${sessReg}/ban`, { body: { by_address: true, address_prefix: null, by_cert: true, name: 'x', reason: 'smoke', duration: 3600, kick: false } }), (r) => r.status === 201 && r.data.ban.id && r.data.etag);
  await call('POST /sessions/:session/kick', () => api.post(`/servers/1/sessions/${sess}/kick`, { body: { reason: 'smoke' } }), (r) => r.status === 204);
  await expectErr('kicked session is gone -> 404', () => api.get(`/servers/1/sessions/${sess}`), 404, 'not_found');
  await expectErr('session op on a stopped server -> 409 server_stopped', () => api.get('/servers/2/sessions/1'), 409, 'server_stopped');
  // D.6
  await call('GET /channels/:cid', () => api.get('/servers/1/channels/14'), (r) => r.data.password_set === true && r.data.acl_etag);
  const newCh = await call('POST /channels', () => api.post('/servers/1/channels', { body: { parent: 8, name: 'Smoke room', description: null, position: null } }), (r) => r.status === 201 && r.data.channel.id > 0);
  const cid = newCh?.data.channel.id;
  await call('PATCH /channels/:cid', () => api.patch(`/servers/1/channels/${cid}`, { body: { name: 'Smoke room 2', position: 3 } }), (r) => r.data.channel.name === 'Smoke room 2');
  await expectErr('PATCH parent into own subtree -> 422 invalid_channel', () => api.patch('/servers/1/channels/8', { body: { parent: cid } }), 422, 'invalid_channel');
  await call('PUT /channels/:cid/links', () => api.put(`/servers/1/channels/${cid}/links`, { body: { links: [1, 7] } }), (r) => r.data.channel.links.length === 2);
  await call('PUT /channels/:cid/password', () => api.put(`/servers/1/channels/${cid}/password`, { body: { password: 's3' } }), (r) => r.data.password_set === true);
  await call('POST /channels/:cid/message', () => api.post(`/servers/1/channels/${cid}/message`, { body: { text: 'x', tree: false } }), (r) => r.status === 204);
  const acl = await call('GET /channels/:cid/acl', () => api.get('/servers/1/channels/6/acl'), (r) => r.etag && r.data.acls.some((a) => a.inherited) && r.data.groups.length > 0);
  check('root ACL has exactly 3 rules and groups', await (async () => {
    const d = (await api.get('/servers/1/channels/0/acl')).data;
    return d.acls.length === 3 && d.groups.length >= 2;
  })());
  check('ACL fixture preserves an unknown bit and a both-allowed-and-denied bit', !!acl && acl.data.acls.some((a) => !a.inherited && (a.allow & 0x4000000) && (a.allow & a.deny)));
  await expectErr('PUT /acl without If-Match -> 428', () => api.put('/servers/1/channels/6/acl', { body: { inherit_acls: true, acls: [], groups: [] } }), 428, 'precondition_required');
  await expectErr('PUT /acl with a stale etag -> 412 stale', () => api.put('/servers/1/channels/6/acl', { body: { inherit_acls: true, acls: [], groups: [] }, ifMatch: '"nope"' }), 412, 'stale');
  const own = acl ? acl.data.acls.filter((a) => !a.inherited).map(({ inherited, inherited_from, is_password, ...r }) => r) : [];
  await call('PUT /acl with If-Match round-trips', () => api.put('/servers/1/channels/6/acl', { body: { inherit_acls: acl?.data.inherit_acls, acls: own, groups: acl?.data.groups.filter((g) => !g.inherited) }, ifMatch: acl?.etag }), (r) => JSON.stringify(r.data.acls) === JSON.stringify(acl?.data.acls));
  await call('GET /channels/:cid/permissions', () => api.get('/servers/1/channels/1/permissions', { query: { session: sessReg } }), (r) => Array.isArray(r.data.granted) && r.data.granted.includes('enter'));
  await call('DELETE /channels/:cid', () => api.del(`/servers/1/channels/${cid}`), (r) => r.status === 204);
  await expectErr('DELETE root -> 422 invalid_channel', () => api.del('/servers/1/channels/0'), 422, 'invalid_channel');
  // D.7
  await call('GET /registrations', () => api.get('/servers/1/registrations'), (r) => r.data.count >= 1284 && r.data.users.length === r.data.count);
  const reg = await call('POST /registrations', () => api.post('/servers/1/registrations', { body: { name: 'smoke_user', password: 'pw', email: null, comment: null } }), (r) => r.status === 201);
  const uid = reg?.data.uid;
  await call('GET /registrations/:uid', () => api.get(`/servers/1/registrations/${uid}`), (r) => r.data.name === 'smoke_user' && !('password' in r.data));
  await call('PATCH /registrations/:uid', () => api.patch(`/servers/1/registrations/${uid}`, { body: { email: 'a@b.c', comment: '<b>x</b>' } }), (r) => r.data.email === 'a@b.c');
  await expectErr('PATCH uid 0 password -> 422', () => api.patch('/servers/1/registrations/0', { body: { password: 'x' } }), 422, 'invalid_input');
  await call('GET /registrations/:uid/avatar', () => api.get('/servers/1/registrations/42/avatar'), (r) => r.data instanceof Blob && r.data.type === 'image/png' && r.data.size > 0);
  await expectErr('avatar missing -> 404', () => api.get(`/servers/1/registrations/${uid}/avatar`), 404, 'not_found');
  await call('DELETE /registrations/:uid/avatar', () => api.del('/servers/1/registrations/43/avatar'), (r) => r.status === 204);
  await call('DELETE /registrations/:uid', () => api.del(`/servers/1/registrations/${uid}`), (r) => r.status === 204);
  await expectErr('DELETE uid 0 -> 422', () => api.del('/servers/1/registrations/0'), 422, 'invalid_input');
  // D.8 bans
  const bans = await call('GET /bans', () => api.get('/servers/1/bans'), (r) => r.data.bans.length >= 5 && r.etag && r.data.bans.some((b) => b.expired) && r.data.bans.some((b) => b.address === null));
  await expectErr('POST /bans without If-Match -> 428', () => api.post('/servers/1/bans', { body: { address: '192.0.2.0/24', name: '', hash: '', reason: '', start: null, duration: 0 } }), 428, 'precondition_required');
  await expectErr('POST /bans /0 -> 422', () => api.post('/servers/1/bans', { body: { address: '0.0.0.0/0', name: '', hash: '', reason: '', start: null, duration: 0 }, ifMatch: bans?.etag }), 422, 'invalid_input');
  await expectErr('POST /bans with neither address nor hash -> 422', () => api.post('/servers/1/bans', { body: { address: null, name: 'n', hash: '', reason: '', start: null, duration: 0 }, ifMatch: bans?.etag }), 422, 'invalid_input');
  const nb = await call('POST /bans', () => api.post('/servers/1/bans', { body: { address: '2001:db8::/32', name: '', hash: '', reason: 'smoke', start: null, duration: 0 }, ifMatch: bans?.etag }), (r) => r.status === 201 && r.data.ban.address === '2001:db8::/32');
  await expectErr('PUT /bans/:id with the old etag -> 412', () => api.put(`/servers/1/bans/${nb?.data.ban.id}`, { body: { address: '2001:db8::/33', name: '', hash: '', reason: '', start: null, duration: 0 }, ifMatch: bans?.etag }), 412, 'stale');
  const pb = await call('PUT /bans/:id', () => api.put(`/servers/1/bans/${nb?.data.ban.id}`, { body: { address: '2001:db8::/33', name: '', hash: '', reason: 'edited', start: null, duration: 60 }, ifMatch: nb?.data.etag }), (r) => r.data.ban.reason === 'edited' && r.data.ban.id !== nb?.data.ban.id);
  await call('DELETE /bans/:id', () => api.del(`/servers/1/bans/${pb?.data.ban.id}`, { ifMatch: pb?.data.etag }), (r) => typeof r.data.etag === 'string');
  // D.8 config
  const cfg = await call('GET /config', () => api.get('/servers/1/config'), (r) => r.data.keys.length > 30 && r.data.other.some((o) => o.key === 'PMA_permitConnection') && r.data.global.length > 5);
  const types = new Set((cfg?.data.keys || []).map((k) => k.type));
  check('catalog covers every editor type', ['int', 'bool', 'tribool', 'string', 'secret', 'regex', 'html', 'channel', 'port'].every((t) => types.has(t)), [...types]);
  await call('PUT /config/:key (restart class -> pending)', () => api.put('/servers/1/config/bandwidth', { body: { value: '80000' } }), (r) => r.data.effective === '80000');
  await call('PUT /config/port marks pending restart', () => api.put('/servers/1/config/port', { body: { value: '64750' } }), (r) => r.data.pending_restart === true);
  await expectErr('PUT /config/:key empty -> 422', () => api.put('/servers/1/config/users', { body: { value: ' ' } }), 422, 'invalid_input');
  await call('DELETE /config/:key resets to default', () => api.del('/servers/1/config/port'), (r) => r.data.source === 'default' && r.data.effective === '64738');
  await call('GET /config on a stopped server works', () => api.get('/servers/2/config'), (r) => r.data.running === false);
  // D.8 certificate
  await call('GET /certificate', () => api.get('/servers/1/certificate'), (r) => r.data.source === 'server' && r.data.sha256.length === 64);
  await expectErr('PUT /certificate garbage -> 422 invalid_certificate', () => api.put('/servers/1/certificate', { body: { cert_pem: 'x', key_pem: 'y', passphrase: '' } }), 422, 'invalid_certificate');
  await call('PUT /certificate', () => api.put('/servers/1/certificate', { body: { cert_pem: '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----', key_pem: '-----BEGIN PRIVATE KEY-----\nBB\n-----END PRIVATE KEY-----', passphrase: '' } }), (r) => r.data.source === 'server');
  await call('DELETE /certificate', () => api.del('/servers/1/certificate'), (r) => r.data.source === 'default' && r.data.pending_restart === true);
  // D.8 log
  const lg = await call('GET /log', () => api.get('/servers/1/log', { query: { limit: 200 } }), (r) => r.data.entries.length === 200 && r.data.total >= 200);
  check('log has actors and several kinds', !!lg && lg.data.entries.some((e) => e.actor) && new Set(lg.data.entries.map((e) => e.kind)).size >= 8);
  const filtered = await call('GET /log filtered + paged', () => api.get('/servers/1/log', { query: { limit: 10, exclude: 'connect,auth,crypt,codec,version' } }), (r) => r.data.entries.every((e) => !['connect', 'auth'].includes(e.kind)) && r.data.next);
  await call('GET /log next page', () => api.get('/servers/1/log', { query: { limit: 10, exclude: 'connect,auth,crypt,codec,version', cursor: filtered?.data.next } }), (r) => r.data.entries.length > 0 && r.data.entries[0].ts <= filtered?.data.entries[9].ts);
  await call('GET /log?after=<total>', () => api.get('/servers/1/log', { query: { after: lg?.data.total } }), (r) => Array.isArray(r.data.entries));
  // D.10 legacy
  const legacy = await fetch('/servers').then((r) => r.json());
  eq('legacy GET /servers lists running sids', legacy, { servers: [1] });
  const lt = await fetch('/1');
  const etag = lt.headers.get('ETag');
  const ltree = await lt.json();
  check('legacy GET /1 tree shape', ltree.name === 'Gecko Main' && Array.isArray(ltree.root.channels) && ltree.root.users.every((u) => 'selfMute' in u && 'onlinesecs' in u), ltree);
  const lt304 = await fetch('/1', { headers: { 'If-None-Match': etag || '' } });
  eq('legacy GET /1 honours If-None-Match with 304', lt304.status, 304);
  eq('legacy GET /2 (stopped) -> 404', (await fetch('/2')).status, 404);
  const firstTree = await new Promise((resolve) => {
    const es = new EventSource('/listen/1');
    es.onmessage = (e) => {
      es.close();
      resolve(JSON.parse(e.data));
    };
    setTimeout(() => {
      es.close();
      resolve(null);
    }, 2000);
  });
  check('legacy /listen/1 sends an unnamed message with the full tree', !!firstTree && /** @type {any} */ (firstTree).root.id === 0);
  // CSRF
  const csrf = await fetch('/api/v1/servers/1/message', { method: 'POST', body: '{"text":"x"}', headers: { 'Content-Type': 'application/json' } });
  eq('mutation without X-Requested-With -> 403', csrf.status, 403);
}

// ---------------------------------------------------------------- run

async function run() {
  const sections = [testStore, testReconnect, testMockStream, testMockEndpoints];
  for (const fn of sections) {
    try {
      await fn();
    } catch (e) {
      check(`${fn.name} threw`, false, String(e && /** @type {any} */ (e).stack || e));
    }
  }
  if (mock) mock.uninstall();
  const ok = failed === 0;
  summary.className = 'summary ' + (ok ? 'pass' : 'fail');
  summary.textContent = `${ok ? 'PASS' : 'FAIL'}: ${passed} passed, ${failed} failed`;
  document.body.dataset.result = ok ? 'pass' : 'fail';
  document.title = `${ok ? 'PASS' : 'FAIL'} · Store self-test`;
  console.info(summary.textContent);
}

run();
