// @ts-check
/**
 * The live store: the only global mutable state besides prefs.js (E.3).
 *
 * Per server (sid) it keeps an immutable SidState that is REPLACED on every change:
 *   { sid, server: ServerSummary, channels: Map<cid, LiveChannel>, users: Map<session, LiveUser>,
 *     rev: number|null, live: boolean, updatedAt: number|null }
 * The channels/users Maps are also copy-on-write, and individual LiveChannel/LiveUser objects
 * keep their identity until that object changes. Components can therefore memoise on
 * identity (or on `rev`) and the hooks re-render only when what they selected changed.
 *
 * Rev rules (D.9):
 *   - `snapshot` replaces the sid's state and sets rev (even if lower: a new backend process).
 *   - An incremental event (channel, channel_removed, user, user_removed) applies only if
 *     ev.rev > state.rev; then state.rev = ev.rev. A gap is not an error. An event arriving
 *     before the sid's first snapshot is ignored (the snapshot will carry it).
 *   - Mutation responses {rev, user|channel} go through applyMutation(): the entity is applied
 *     when rev > state.rev, but state.rev is NOT advanced (the stream echo does that).
 *
 * Server set: a `hello` prunes the sids its stream covers but does not list (with a
 * `servers=` filter only sids inside the filter are judged). The store remembers that scope,
 * updated by `server` / `server_removed`, so a late GET /servers response (seedServers)
 * cannot re-create a server the stream has already ruled out.
 *
 * Besides the per-sid state the store holds `me` (GET /api/v1/me), the stream state written
 * by events.js, a small `ui` slice (kiosk mode, server filter) and a registrations cache.
 */

import { useState, useEffect, useRef } from '../../vendor/preact-htm.mjs';
import { api } from './api.js';

/** @typedef {import('./types.js').ServerSummary} ServerSummary */
/** @typedef {import('./types.js').LiveChannel} LiveChannel */
/** @typedef {import('./types.js').LiveUser} LiveUser */
/** @typedef {import('./types.js').Snapshot} Snapshot */
/** @typedef {import('./types.js').Me} Me */
/** @typedef {import('./types.js').StreamEvent} StreamEvent */
/** @typedef {import('./types.js').InvalidateEvent} InvalidateEvent */
/** @typedef {import('./types.js').RegistrationList} RegistrationList */

/**
 * @typedef {Object} SidState
 * @property {number} sid
 * @property {ServerSummary} server
 * @property {Map<number, LiveChannel>} channels
 * @property {Map<number, LiveUser>} users
 * @property {number|null} rev        null until the first snapshot
 * @property {boolean} live           false while the stream is down or before the snapshot
 * @property {number|null} updatedAt  ms timestamp of the last applied change
 */

/**
 * @typedef {Object} StreamState
 * @property {'connecting'|'live'|'down'} state
 *   connecting: opening or reconnecting (amber); live: hello received (green);
 *   down: repeated failures and /me unreachable (red)
 * @property {{ice_connected: boolean, version?: string}} daemon
 * @property {import('./types.js').Role|null} role    from hello
 * @property {number[]|null} servers                  sids in this stream, from hello
 * @property {number} failures                        consecutive connection failures
 * @property {number|null} since                      ms timestamp of the current state
 */

/**
 * @typedef {Object} MeState
 * @property {'idle'|'loading'|'ok'|'error'} status
 * @property {Me|null} me
 * @property {any} error
 */

/**
 * @typedef {Object} UiState
 * @property {boolean} minimal            kiosk mode (A.4 `minimal=true`)
 * @property {number[]|null} serversFilter A.4 `servers=1,3`, or null
 */

/** @type {Map<number, SidState>} */
let sids = new Map();
/** @type {SidState[]} sorted by sid; recomputed lazily */
let serverList = [];
let serverListDirty = true;
/** @type {MeState} */
let meState = { status: 'idle', me: null, error: null };
/** @type {StreamState} */
let streamState = { state: 'connecting', daemon: { ice_connected: true }, role: null, servers: null, failures: 0, since: null };
/** @type {UiState} */
let uiState = { minimal: false, serversFilter: null };
/**
 * What the latest hello said about the server set: `filter` is the stream's `servers=` (null
 * = every in-scope server) and `sids` the servers that exist inside it, kept current by
 * `server` / `server_removed`. null before the first hello.
 * @type {{filter: Set<number>|null, sids: Set<number>}|null}
 */
let streamScope = null;

/** @type {Map<string, Set<() => void>>} */
const listeners = new Map();
/** @type {Set<(ev: InvalidateEvent) => void>} */
const invalidateListeners = new Set();
/** @type {Map<number, {at: number, promise: Promise<RegistrationList>}>} */
const registrationsCache = new Map();

// ---------------------------------------------------------------- pub/sub

/**
 * Subscribe to a topic: 'servers' (any server change), `sid:<n>`, 'me', 'stream', 'ui'.
 * @param {string} topic
 * @param {() => void} fn
 * @returns {() => void} unsubscribe
 */
export function subscribe(topic, fn) {
  let set = listeners.get(topic);
  if (!set) listeners.set(topic, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

/** @param {string} topic */
function emit(topic) {
  const set = listeners.get(topic);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn();
    } catch (e) {
      console.error('store listener failed', e);
    }
  }
}

/** @param {number} sid */
function emitSid(sid) {
  serverListDirty = true;
  emit('sid:' + sid);
  emit('servers');
}

// ---------------------------------------------------------------- getters

/** @param {number} sid @returns {SidState|undefined} */
export function getSid(sid) {
  return sids.get(sid);
}

/** All known servers sorted by sid. Stable identity until something changes. */
export function getServers() {
  if (serverListDirty) {
    serverList = [...sids.values()].sort((a, b) => a.sid - b.sid);
    serverListDirty = false;
  }
  return serverList;
}

export function getMe() { return meState; }
export function getStream() { return streamState; }
export function getUi() { return uiState; }

/** @param {MeState} m */
export function isAdmin(m = meState) {
  return !!(m.me && m.me.role === 'admin');
}

/**
 * Online count: the user map size once a snapshot arrived, else the summary's number.
 * @param {SidState|undefined} st
 */
export function onlineCount(st) {
  if (!st) return 0;
  if (!st.server.running) return 0;
  return st.rev != null ? st.users.size : st.server.online;
}

// ---------------------------------------------------------------- state construction

/**
 * @param {number} sid
 * @param {ServerSummary} server
 * @returns {SidState}
 */
function emptyState(sid, server) {
  return { sid, server, channels: new Map(), users: new Map(), rev: null, live: false, updatedAt: null };
}

/**
 * @param {SidState} st
 * @param {Partial<SidState>} patch
 * @returns {SidState}
 */
function withPatch(st, patch) {
  return { ...st, ...patch, updatedAt: Date.now() };
}

/** @param {SidState} st @param {Map<number, LiveUser>} users */
function withUsers(st, users) {
  const server = st.server.online === users.size ? st.server : { ...st.server, online: users.size };
  return { users, server };
}

// ---------------------------------------------------------------- event application

/**
 * Apply one stream event. Returns what happened, which the self-test asserts on:
 *   'applied'  state changed (or was replaced)
 *   'stale'    incremental event with rev <= store rev, dropped
 *   'ignored'  nothing to do (unknown sid, event before snapshot, unknown type, ...)
 * @param {StreamEvent} ev
 * @returns {'applied'|'stale'|'ignored'}
 */
export function applyEvent(ev) {
  const d = ev.data;
  switch (ev.type) {
    case 'snapshot':
      return applySnapshot(d);
    case 'server':
      if (streamScope) streamScope.sids.add(d.sid);
      return applyServer(d.sid, d.server);
    case 'server_removed': {
      if (streamScope) streamScope.sids.delete(d.sid);
      if (!sids.has(d.sid)) return 'ignored';
      sids.delete(d.sid);
      registrationsCache.delete(d.sid);
      emitSid(d.sid);
      return 'applied';
    }
    case 'channel':
    case 'channel_removed':
    case 'user':
    case 'user_removed':
      return applyIncremental(ev.type, d);
    case 'invalidate':
      applyInvalidate(d);
      return 'applied';
    case 'daemon':
      setStream({ daemon: { ...streamState.daemon, ice_connected: !!d.ice_connected } });
      if (!d.ice_connected) markAllNotLive();
      return 'applied';
    case 'hello':
      // events.js calls resetForHello() itself with the stream's real filter.
      resetForHello(d, { filter: null });
      return 'applied';
    default:
      return 'ignored';
  }
}

/** @param {Snapshot} snap */
function applySnapshot(snap) {
  const channels = new Map();
  const users = new Map();
  if (snap.server.running) {
    for (const c of snap.channels || []) channels.set(c.id, c);
    for (const u of snap.users || []) users.set(u.session, u);
  }
  const server = snap.server.running ? { ...snap.server, online: users.size } : snap.server;
  sids.set(snap.sid, { sid: snap.sid, server, channels, users, rev: snap.rev, live: true, updatedAt: Date.now() });
  emitSid(snap.sid);
  return 'applied';
}

/**
 * @param {number} sid
 * @param {ServerSummary} server
 */
function applyServer(sid, server) {
  const st = sids.get(sid);
  if (!st) {
    // A server we have not seen (created, or started for a viewer). Its snapshot follows.
    sids.set(sid, { ...emptyState(sid, server), live: streamState.state === 'live' });
    emitSid(sid);
    return 'applied';
  }
  if (!server.running) {
    // On a stop the client clears that sid's channels and users (D.9). Keep rev.
    sids.set(sid, withPatch(st, { server: { ...server, online: 0 }, channels: new Map(), users: new Map() }));
  } else if (st.server.running && st.rev != null) {
    // Running server: keep our live online count, take everything else.
    sids.set(sid, withPatch(st, { server: { ...server, online: st.users.size } }));
  } else {
    sids.set(sid, withPatch(st, { server }));
  }
  emitSid(sid);
  return 'applied';
}

/**
 * @param {'channel'|'channel_removed'|'user'|'user_removed'} type
 * @param {any} d
 */
function applyIncremental(type, d) {
  const st = sids.get(d.sid);
  if (!st || st.rev == null) return 'ignored';
  if (!(d.rev > st.rev)) return 'stale';
  /** @type {SidState} */
  let next;
  switch (type) {
    case 'channel': {
      const channels = new Map(st.channels);
      channels.set(d.channel.id, d.channel);
      next = withPatch(st, { channels, rev: d.rev });
      break;
    }
    case 'channel_removed': {
      if (!st.channels.has(d.id)) {
        next = withPatch(st, { rev: d.rev });
        break;
      }
      const channels = new Map(st.channels);
      channels.delete(d.id);
      next = withPatch(st, { channels, rev: d.rev });
      break;
    }
    case 'user': {
      const users = new Map(st.users);
      users.set(d.user.session, d.user);
      next = withPatch(st, { ...withUsers(st, users), rev: d.rev });
      break;
    }
    case 'user_removed': {
      const users = new Map(st.users);
      users.delete(d.session);
      next = withPatch(st, { ...withUsers(st, users), rev: d.rev });
      break;
    }
  }
  sids.set(d.sid, next);
  emitSid(d.sid);
  return 'applied';
}

/**
 * Apply a mutation response ({rev, user} or {rev, channel}) by the same rev rule, so the UI
 * updates before the stream echo arrives (D.9).
 * @param {number} sid
 * @param {{rev: number, user?: LiveUser, channel?: LiveChannel}} result
 */
export function applyMutation(sid, result) {
  if (!result || typeof result.rev !== 'number') return 'ignored';
  // The response travels out of band from the stream: events with lower revs
  // for OTHER entities may still be in flight. So apply this entity if the
  // stream has not already shown something newer, but never advance
  // state.rev from a mutation response; the stream's own echo does that.
  const st = sids.get(sid);
  if (!st || st.rev == null) return 'ignored';
  if (!(result.rev > st.rev)) return 'stale';
  let next;
  if (result.user) {
    const users = new Map(st.users);
    users.set(result.user.session, result.user);
    next = withPatch(st, withUsers(st, users));
  } else if (result.channel) {
    const channels = new Map(st.channels);
    channels.set(result.channel.id, result.channel);
    next = withPatch(st, { channels });
  } else {
    return 'ignored';
  }
  sids.set(sid, next);
  emitSid(sid);
  return 'applied';
}

/** @param {InvalidateEvent} d */
function applyInvalidate(d) {
  if (d.resource === 'registrations') registrationsCache.delete(d.sid);
  for (const fn of [...invalidateListeners]) {
    try {
      fn(d);
    } catch (e) {
      console.error('invalidate listener failed', e);
    }
  }
}

/**
 * hello starts a new stream generation. Records role/daemon and forgets sids the stream
 * covers but no longer lists (deleted or out of scope while we were disconnected): every
 * unlisted sid when the stream is unfiltered, else only unlisted sids inside `filter`.
 * @param {import('./types.js').HelloEvent} hello
 * @param {{filter: number[]|null}} opts   the stream's `servers=` filter, null for none
 */
export function resetForHello(hello, { filter }) {
  if (Array.isArray(hello.servers)) {
    const keep = new Set(hello.servers);
    const judged = filter && filter.length ? new Set(filter) : null;
    streamScope = { filter: judged, sids: new Set(keep) };
    for (const sid of [...sids.keys()]) {
      if (!keep.has(sid) && (!judged || judged.has(sid))) {
        sids.delete(sid);
        registrationsCache.delete(sid);
        emitSid(sid);
      }
    }
  }
  setStream({
    role: hello.role || null,
    servers: hello.servers || null,
    daemon: { ...(hello.daemon || { ice_connected: true }) },
  });
}

/** Mark every sid not live (stream dropped or Ice down). Snapshots restore it. */
export function markAllNotLive() {
  for (const st of sids.values()) {
    if (st.live) {
      sids.set(st.sid, { ...st, live: false });
      emitSid(st.sid);
    }
  }
}

/**
 * Seed summaries from GET /api/v1/servers. Never overrides a sid that already has a
 * snapshot (the stream is fresher), and never re-creates a sid the latest hello (or a later
 * server_removed) ruled out: the response may predate them.
 * @param {ServerSummary[]} list
 */
export function seedServers(list) {
  for (const s of list) {
    if (streamScope && (!streamScope.filter || streamScope.filter.has(s.sid)) && !streamScope.sids.has(s.sid)) continue;
    const st = sids.get(s.sid);
    if (!st) {
      sids.set(s.sid, emptyState(s.sid, s));
      emitSid(s.sid);
    } else if (st.rev == null) {
      sids.set(s.sid, { ...st, server: s });
      emitSid(s.sid);
    }
  }
}

/** @param {Partial<StreamState>} patch */
export function setStream(patch) {
  const next = { ...streamState, ...patch };
  if (patch.state && patch.state !== streamState.state) next.since = Date.now();
  streamState = next;
  emit('stream');
}

/** @param {Partial<UiState>} patch */
export function setUi(patch) {
  uiState = { ...uiState, ...patch };
  emit('ui');
}

// ---------------------------------------------------------------- me

/** @type {Promise<MeState>|null} */
let mePromise = null;

/**
 * Load GET /api/v1/me once (or again with force). 401 redirects to login inside api.js.
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<MeState>}
 */
export function loadMe({ force = false } = {}) {
  if (mePromise && !force) return mePromise;
  meState = { ...meState, status: 'loading' };
  emit('me');
  mePromise = api.get('/me').then(
    ({ data }) => {
      meState = { status: 'ok', me: data, error: null };
      emit('me');
      return meState;
    },
    (error) => {
      meState = { status: 'error', me: null, error };
      emit('me');
      return meState;
    },
  );
  return mePromise;
}

// ---------------------------------------------------------------- invalidate

/**
 * Listen for `invalidate` events (D.9), e.g. to refetch an on-demand page.
 * @param {(ev: InvalidateEvent) => void} fn
 * @returns {() => void}
 */
export function onInvalidate(fn) {
  invalidateListeners.add(fn);
  return () => {
    invalidateListeners.delete(fn);
  };
}

// ---------------------------------------------------------------- registrations cache (C.12)

const REG_TTL_MS = 60_000;

/**
 * GET /servers/:sid/registrations, cached per sid for 60 s and dropped on
 * `invalidate {resource: "registrations"}`.
 * @param {number} sid
 * @param {{force?: boolean, maxAgeMs?: number}} [opts]
 * @returns {Promise<RegistrationList>}
 */
export function getRegistrations(sid, { force = false, maxAgeMs = REG_TTL_MS } = {}) {
  const hit = registrationsCache.get(sid);
  if (hit && !force && Date.now() - hit.at < maxAgeMs) return hit.promise;
  const promise = api.get(`/servers/${sid}/registrations`).then(({ data }) => data);
  const entry = { at: Date.now(), promise };
  registrationsCache.set(sid, entry);
  promise.catch(() => {
    if (registrationsCache.get(sid) === entry) registrationsCache.delete(sid);
  });
  return promise;
}

/** @param {number} sid */
export function invalidateRegistrations(sid) {
  registrationsCache.delete(sid);
}

// ---------------------------------------------------------------- hooks

/**
 * Subscribe a component to `topic` and re-render when `get()` returns a different value
 * (Object.is). `get` may close over props; the latest one is always used.
 * @template T
 * @param {string} topic
 * @param {() => T} get
 * @returns {T}
 */
export function useStoreValue(topic, get) {
  const [, force] = useState(0);
  const getRef = useRef(get);
  getRef.current = get;
  const value = get();
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    const check = () => {
      if (!Object.is(getRef.current(), valueRef.current)) force((n) => n + 1);
    };
    const off = subscribe(topic, check);
    check(); // catch changes between render and subscribe
    return off;
  }, [topic]);
  return value;
}

/** All servers, sorted by sid. @returns {SidState[]} */
export function useServers() {
  return useStoreValue('servers', getServers);
}

/** @param {number} sid @returns {SidState|undefined} */
export function useServer(sid) {
  return useStoreValue('sid:' + sid, () => sids.get(sid));
}

/** @param {number} sid @returns {Map<number, LiveChannel>|undefined} */
export function useChannels(sid) {
  return useStoreValue('sid:' + sid, () => sids.get(sid)?.channels);
}

/** @param {number} sid @returns {Map<number, LiveUser>|undefined} */
export function useUsers(sid) {
  return useStoreValue('sid:' + sid, () => sids.get(sid)?.users);
}

/** @param {number} sid @param {number} cid @returns {LiveChannel|undefined} */
export function useChannel(sid, cid) {
  return useStoreValue('sid:' + sid, () => sids.get(sid)?.channels.get(cid));
}

/** @param {number} sid @param {number} session @returns {LiveUser|undefined} */
export function useUser(sid, session) {
  return useStoreValue('sid:' + sid, () => sids.get(sid)?.users.get(session));
}

/** @returns {MeState} */
export function useMe() {
  return useStoreValue('me', getMe);
}

/** @returns {StreamState} */
export function useStream() {
  return useStoreValue('stream', getStream);
}

/** @returns {UiState} */
export function useUi() {
  return useStoreValue('ui', getUi);
}

/**
 * Run `fn` when an invalidate event names this sid and resource (and id, when given).
 * @param {number} sid
 * @param {InvalidateEvent['resource']} resource
 * @param {number|null|undefined} id   undefined = any id
 * @param {(ev: InvalidateEvent) => void} fn
 */
export function useInvalidate(sid, resource, id, fn) {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(
    () =>
      onInvalidate((ev) => {
        if (ev.sid !== sid || ev.resource !== resource) return;
        if (id !== undefined && ev.id != null && ev.id !== id) return;
        fnRef.current(ev);
      }),
    [sid, resource, id],
  );
}

// ---------------------------------------------------------------- testing

/** Reset everything. For dev/store-test.html only. */
export function _resetForTests() {
  sids = new Map();
  serverList = [];
  serverListDirty = true;
  meState = { status: 'idle', me: null, error: null };
  mePromise = null;
  streamState = { state: 'connecting', daemon: { ice_connected: true }, role: null, servers: null, failures: 0, since: null };
  uiState = { minimal: false, serversFilter: null };
  streamScope = null;
  registrationsCache.clear();
  for (const t of ['servers', 'me', 'stream', 'ui']) emit(t);
}
