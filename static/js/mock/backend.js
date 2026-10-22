// @ts-check
/**
 * Mock backend: every endpoint of design-spec section D over the in-memory world from
 * fixtures.js, with the D.1 error shapes, CSRF header check, If-Match/ETag handling and
 * the D.9 events each mutation causes. Dev only.
 */

import { CATALOG, CATALOG_BY_KEY, GLOBAL_KEYS, defaultFor } from './catalog.js';
import { buildAclDoc, effectiveMask, ownAcl, passwordRules } from './acl.js';
import { queryLog, actorPrefix } from './log.js';
import { maskToKeys, CHANNEL_PASSWORD_MASK } from '../lib/perms.js';
import { json, noContent, error, notFound, invalid, fail, hash32, hexDigest, nowSecs, genPassword, MockHttpError } from './util.js';

/** @typedef {import('./fixtures.js').World} World */
/** @typedef {import('./fixtures.js').ServerRec} ServerRec */
/** @typedef {import('./fixtures.js').UserRec} UserRec */
/** @typedef {import('./fixtures.js').ChannelRec} ChannelRec */
/** @typedef {import('./fixtures.js').BanRec} BanRec */
/** @typedef {import('./util.js').MockResult} MockResult */
/** @typedef {import('./stream.js').Hub} Hub */

/**
 * @typedef {Object} Ctx
 * @property {string} method
 * @property {URL} url
 * @property {Headers} headers
 * @property {any} body
 * @property {Object<string, number|string>} p     path params
 */

/**
 * @param {World} world
 * @param {Hub} hub
 */
export function createBackend(world, hub) {
  // ------------------------------------------------------------------ views

  /** @param {ServerRec} s @param {string} key */
  const conf = (s, key) => {
    const v = s.conf.get(key);
    if (v !== undefined) return v;
    const e = CATALOG_BY_KEY.get(key);
    return e ? defaultFor(e, s.sid) : '';
  };
  /** @param {ServerRec} s */
  const serverName = (s) => conf(s, 'registername') || `Server ${s.sid}`;

  /** @param {ServerRec} s @returns {import('../lib/types.js').ServerSummary} */
  function summary(s) {
    const port = Number(conf(s, 'port'));
    const pubHost = conf(s, 'registerhostname');
    return {
      sid: s.sid,
      name: serverName(s),
      running: s.running,
      boot: conf(s, 'boot') === 'true',
      started_at: s.running ? s.startedAt : null,
      online: s.running ? s.users.size : 0,
      max_users: Number(conf(s, 'users')),
      host: conf(s, 'host'),
      port,
      connect_url: pubHost ? `mumble://${pubHost}:${port}/?title=${encodeURIComponent(serverName(s))}&version=1.5.0` : null,
      default_channel: Number(conf(s, 'defaultchannel')),
      restart_pending: [...s.restartPending],
    };
  }

  /** @param {ServerRec} s @param {ChannelRec} c @returns {import('../lib/types.js').LiveChannel} */
  function liveChannel(s, c) {
    return {
      id: c.id,
      parent: c.parent,
      name: c.id === 0 ? serverName(s) : c.name,
      position: c.position,
      links: [...c.links],
      temporary: c.temporary,
      has_description: !!c.description,
    };
  }

  /** @param {UserRec} u @returns {import('../lib/types.js').LiveUser} */
  function liveUser(u) {
    /** @type {import('../lib/types.js').LiveUser} */
    const v = {
      session: u.session,
      userid: u.userid,
      name: u.name,
      channel: u.channel,
      mute: u.mute,
      deaf: u.deaf,
      suppress: u.suppress,
      self_mute: u.self_mute,
      self_deaf: u.self_deaf,
      priority_speaker: u.priority_speaker,
      recording: u.recording,
      connected_at: u.connected_at,
    };
    if (world.role === 'admin') {
      Object.assign(v, {
        address: u.address,
        release: u.release,
        version: u.version,
        os: u.os,
        os_version: u.os_version,
        tcp_only: u.tcp_only,
        has_comment: !!u.comment,
      });
    }
    return v;
  }

  /** @param {ServerRec} s @returns {import('../lib/types.js').Snapshot} */
  function snapshot(s) {
    return {
      sid: s.sid,
      rev: s.rev,
      server: summary(s),
      channels: s.running ? [...s.channels.values()].map((c) => liveChannel(s, c)) : [],
      users: s.running ? [...s.users.values()].map(liveUser) : [],
    };
  }

  /** Legacy tree, sorted like tracker.rs. @param {ServerRec} s */
  function legacyTree(s) {
    const now = nowSecs();
    /** @param {{name: string}} a @param {{name: string}} b */
    const byName = (a, b) => {
      const la = a.name.toLowerCase();
      const lb = b.name.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    };
    /** @param {ChannelRec} c @returns {any} */
    const node = (c) => ({
      id: c.id,
      name: c.id === 0 ? serverName(s) : c.name,
      channels: [...s.channels.values()]
        .filter((x) => x.parent === c.id && x.id !== c.id)
        .sort((a, b) => a.position - b.position || byName(a, b) || a.id - b.id)
        .map(node),
      users: [...s.users.values()]
        .filter((u) => u.channel === c.id)
        .sort((a, b) => byName(a, b) || a.session - b.session)
        .map((u) => ({
          session: u.session, userid: u.userid, channel: u.channel, onlinesecs: now - u.connected_at,
          mute: u.mute, deaf: u.deaf, suppress: u.suppress, selfMute: u.self_mute, selfDeaf: u.self_deaf, name: u.name,
        })),
    });
    const root = s.channels.get(0);
    if (!s.running || !root) return { name: serverName(s), root: { id: 0, name: 'Root', channels: [], users: [] } };
    return { name: serverName(s), root: node(root) };
  }

  // ------------------------------------------------------------------ events

  /** @param {ServerRec} s */
  const bump = (s) => ++s.rev;

  /** @param {ServerRec} s */
  function legacyChanged(s) {
    hub.sendLegacy(s.sid, legacyTree(s));
  }

  /** @param {ServerRec} s */
  function emitServer(s) {
    hub.send('server', { sid: s.sid, server: summary(s) }, s.sid);
  }

  /** @param {ServerRec} s */
  function emitSnapshot(s) {
    if (world.role === 'viewer' && !s.running) return;
    hub.send('snapshot', snapshot(s), s.sid);
  }

  /** @param {ServerRec} s @param {UserRec} u @param {'connected'|'state'} cause */
  function emitUser(s, u, cause) {
    const rev = bump(s);
    const user = liveUser(u);
    hub.send('user', { sid: s.sid, rev, user, cause }, s.sid);
    legacyChanged(s);
    return { rev, user };
  }

  /** @param {ServerRec} s @param {number} session */
  function emitUserRemoved(s, session) {
    const rev = bump(s);
    hub.send('user_removed', { sid: s.sid, rev, session }, s.sid);
    legacyChanged(s);
  }

  /** @param {ServerRec} s @param {ChannelRec} c */
  function emitChannel(s, c) {
    const rev = bump(s);
    const channel = liveChannel(s, c);
    hub.send('channel', { sid: s.sid, rev, channel }, s.sid);
    legacyChanged(s);
    return { rev, channel };
  }

  /** @param {ServerRec} s @param {number} id */
  function emitChannelRemoved(s, id) {
    const rev = bump(s);
    hub.send('channel_removed', { sid: s.sid, rev, id }, s.sid);
    legacyChanged(s);
  }

  /** @param {ServerRec} s @param {'bans'|'registrations'|'config'|'acl'|'certificate'} resource @param {number|null} [id] */
  function invalidate(s, resource, id = null) {
    hub.send('invalidate', { sid: s.sid, resource, id }, s.sid);
  }

  /** @param {ServerRec} s @param {string} raw */
  function log(s, raw) {
    s.log.push({ ts: nowSecs(), raw });
  }

  /** Called by the hub when a stream opens: hello, then one snapshot per server. */
  hub.provider = {
    onOpen(src) {
      if (src.kind === 'legacy') {
        const s = world.servers.get(src.sid);
        src.deliver('message', s ? legacyTree(s) : { name: '', root: { id: 0, name: 'Root', channels: [], users: [] } });
        return;
      }
      const scope = [...world.servers.values()]
        .filter((s) => world.role === 'admin' || s.running)
        .filter((s) => !src.filter || src.filter.includes(s.sid))
        .sort((a, b) => a.sid - b.sid);
      src.deliver('hello', {
        protocol: 1,
        role: world.role,
        servers: scope.map((s) => s.sid),
        daemon: { ice_connected: world.daemon.ice_connected, version: '1.5.735' },
      });
      if (!world.daemon.ice_connected) return;
      for (const s of scope) src.deliver('snapshot', snapshot(s));
    },
  };

  // ------------------------------------------------------------------ guards

  function requireAdmin() {
    if (world.role !== 'admin') fail(error(403, 'forbidden', 'This needs the admin role'));
  }
  function requireAdminAll() {
    requireAdmin(); // the mock admin always has servers "*"
  }
  function requireIce() {
    if (!world.daemon.ice_connected) fail(error(503, 'daemon_unavailable', 'Mumble server unreachable'));
  }
  /** @param {Ctx} ctx @returns {ServerRec} */
  function server(ctx) {
    requireIce();
    const sid = Number(ctx.p.sid);
    const s = world.servers.get(sid);
    if (!s || (world.role === 'viewer' && !s.running)) fail(notFound('server', sid));
    return /** @type {ServerRec} */ (s);
  }
  /** @param {ServerRec} s */
  function requireRunning(s) {
    if (!s.running) fail(error(409, 'server_stopped', `Server ${s.sid} is not running`));
  }
  /** @param {ServerRec} s @param {number} session */
  function sessionOf(s, session) {
    requireRunning(s);
    const u = s.users.get(session);
    if (!u) fail(notFound('session', session));
    return /** @type {UserRec} */ (u);
  }
  /** @param {ServerRec} s @param {number} cid */
  function channelOf(s, cid) {
    requireRunning(s);
    const c = s.channels.get(cid);
    if (!c) fail(notFound('channel', cid));
    return /** @type {ChannelRec} */ (c);
  }
  /**
   * @param {Ctx} ctx
   * @param {string} etag
   */
  function checkIfMatch(ctx, etag) {
    const h = ctx.headers.get('If-Match');
    if (!h) fail(error(428, 'precondition_required', 'This write needs If-Match'));
    if (h !== '*' && h.replace(/^W\//, '').replace(/"/g, '') !== etag) {
      fail(error(412, 'stale', 'The resource changed since you loaded it', { etag }));
    }
  }

  // ------------------------------------------------------------------ helpers

  /** @param {ServerRec} s @param {number} cid */
  function descendants(s, cid) {
    /** @type {number[]} */
    const out = [];
    const walk = (/** @type {number} */ id) => {
      for (const c of s.channels.values()) {
        if (c.parent === id && c.id !== id) {
          walk(c.id);
          out.push(c.id);
        }
      }
    };
    walk(cid);
    return out; // children before parents
  }

  /** @param {ServerRec} s @param {number} cid */
  function depth(s, cid) {
    let d = 0;
    let c = s.channels.get(cid);
    while (c && c.parent >= 0) {
      d++;
      c = s.channels.get(c.parent);
    }
    return d;
  }

  /** @param {ServerRec} s @param {string} key */
  function nameRegex(s, key) {
    const src = conf(s, key);
    try {
      return new RegExp('^(?:' + src.replace(/\\w/g, '[\\p{L}\\p{N}_]') + ')$', 'u');
    } catch {
      return /^.+$/u;
    }
  }

  /** @param {BanRec} b @returns {import('../lib/types.js').Ban} */
  function banView(b) {
    const id = 'b_' + hash32(JSON.stringify([b.address, b.name, b.hash, b.reason, b.start, b.duration]));
    const expires_at = b.duration > 0 ? b.start + b.duration : null;
    return { id, ...b, expires_at, expired: expires_at !== null && expires_at <= nowSecs() };
  }
  /** @param {ServerRec} s */
  const bansEtag = (s) => hash32(s.bans.map((b) => banView(b).id).join(','));
  /** @param {ServerRec} s */
  const bansDoc = (s) => ({ etag: bansEtag(s), bans: s.bans.map(banView) });

  /**
   * Validate a BanInput into a BanRec.
   * @param {any} input
   * @returns {BanRec}
   */
  function parseBan(input) {
    const address = input.address == null || input.address === '' ? null : normCidr(String(input.address));
    const hash = String(input.hash || '').trim().toLowerCase();
    if (!address && !hash) fail(invalid({ address: 'Give an address range or a certificate hash' }));
    if (hash && !/^[0-9a-f]{40}$/.test(hash)) fail(invalid({ hash: 'Certificate hash must be 40 hex characters' }));
    const duration = Math.max(0, Math.floor(Number(input.duration) || 0));
    return {
      address,
      name: String(input.name || ''),
      hash,
      reason: String(input.reason || ''),
      start: input.start == null ? nowSecs() : Math.floor(Number(input.start)),
      duration,
    };
  }

  /** @param {string} raw */
  function normCidr(raw) {
    const [addr, bitsStr] = raw.trim().split('/');
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
    let max;
    if (v4) {
      if (v4.slice(1).some((o) => Number(o) > 255)) fail(invalid({ address: 'Invalid IPv4 address' }));
      max = 32;
    } else {
      try {
        new URL(`http://[${addr}]/`);
      } catch {
        fail(invalid({ address: 'Invalid IP address' }));
      }
      max = 128;
    }
    const bits = bitsStr === undefined ? max : Number(bitsStr);
    if (!Number.isInteger(bits) || bits < 0 || bits > max) fail(invalid({ address: `Prefix must be 1-${max}` }));
    if (bits === 0) fail(invalid({ address: 'This would ban everyone' }));
    return `${addr.toLowerCase()}/${bits}`;
  }

  /** @param {ServerRec} s @param {import('./catalog.js').CatalogEntry|undefined} e @param {string} key */
  function configRow(s, e, key) {
    const value = s.conf.has(key) ? /** @type {string} */ (s.conf.get(key)) : null;
    const def = e ? defaultFor(e, s.sid) : '';
    return {
      key,
      label: e ? e.label : key,
      group: e ? e.group : 'other',
      type: e ? e.type : 'raw',
      min: e?.min ?? null,
      max: e?.max ?? null,
      help: e ? e.help : 'Not in the catalog.',
      value: key === 'certificate' && value ? '(PEM)' : value,
      default: def,
      effective: value ?? def,
      source: value !== null ? 'override' : 'default',
      apply: e ? e.apply : 'live',
      pending_restart: s.restartPending.has(key),
      notes: e?.notes ?? null,
    };
  }

  /** @param {ServerRec} s @param {UserRec} u */
  function sessionDetail(s, u) {
    const now = nowSecs();
    return {
      user: liveUser(u),
      comment: u.comment,
      idle_secs: now - u.idle_since,
      online_secs: now - u.connected_at,
      bytes_per_sec: 2000 + ((u.session * 7919) % 50000),
      udp_ping_ms: u.tcp_only ? 0 : 10 + ((u.session * 31) % 80) + Math.random(),
      tcp_ping_ms: 12 + ((u.session * 17) % 90) + Math.random(),
      cert: u.cert,
      fetched_at: now,
    };
  }

  /** @param {ServerRec} s @param {import('./fixtures.js').RegistrationRec} r */
  function registrationView(s, r) {
    const { password: _pw, ...rest } = r;
    return { ...rest, comment: r.comment, email: r.email };
  }

  /** Start a stopped server: state, events, log. @param {ServerRec} s */
  function startServer(s) {
    s.running = true;
    s.startedAt = nowSecs();
    s.restartPending.clear();
    bump(s);
    log(s, `Server listening on 0.0.0.0:${conf(s, 'port')}`);
    emitServer(s);
    // The real backend sends a snapshot once callbacks are registered.
    setTimeout(() => {
      emitSnapshot(s);
      legacyChanged(s);
    }, 150);
  }

  /** @param {ServerRec} s */
  function stopServer(s) {
    s.running = false;
    s.startedAt = null;
    s.users.clear();
    s.restartPending.clear();
    bump(s);
    log(s, 'Stopped');
    emitServer(s);
    legacyChanged(s);
  }

  /** @param {number} n */
  function avatarPng(n) {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(128, 128) : null;
    if (!canvas) return Promise.resolve(new Blob([], { type: 'image/png' }));
    const g = /** @type {OffscreenCanvasRenderingContext2D} */ (canvas.getContext('2d'));
    g.fillStyle = `hsl(${(n * 67) % 360} 55% 55%)`;
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = '#fff';
    g.font = 'bold 64px sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(n % 100), 64, 68);
    return canvas.convertToBlob({ type: 'image/png' });
  }

  // ------------------------------------------------------------------ routes

  /** @type {[string, RegExp, (ctx: Ctx) => MockResult|Promise<MockResult>][]} */
  const routes = [];
  /**
   * @param {string} method
   * @param {string} pattern  '/servers/:sid/bans/:id' (relative to /api/v1 unless it starts with '!')
   * @param {(ctx: Ctx) => MockResult|Promise<MockResult>} fn
   */
  const route = (method, pattern, fn) => {
    const abs = pattern.startsWith('!') ? pattern.slice(1) : '/api/v1' + pattern;
    const keys = /** @type {string[]} */ ([]);
    const re = new RegExp('^' + abs.replace(/:(\w+)/g, (_, k) => (keys.push(k), k === 'id' || k === 'key' ? '([^/]+)' : '(-?\\d+)')) + '$');
    routes.push([method, re, (ctx) => {
      const m = /** @type {RegExpExecArray} */ (re.exec(ctx.url.pathname));
      keys.forEach((k, i) => {
        const raw = decodeURIComponent(m[i + 1]);
        ctx.p[k] = k === 'id' || k === 'key' ? raw : Number(raw);
      });
      return fn(ctx);
    }]);
  };

  // ---- D.3 auth, me, sessions, keys
  route('POST', '!/auth/logout', () => noContent());
  route('GET', '/me', () =>
    json(200, {
      principal: { kind: 'session', name: 'ben', sub: 'mock-sub-ben', key_id: null },
      role: world.role,
      servers: '*',
      session_expires_at: nowSecs() + 90 * 86400,
      public_origin: location.origin,
    }));
  route('GET', '/sessions', () => json(200, { sessions: world.loginSessions }));
  route('DELETE', '/sessions/:id', (ctx) => {
    if (ctx.p.id === 'others') world.loginSessions = world.loginSessions.filter((x) => x.current);
    else {
      if (!world.loginSessions.some((x) => x.id === ctx.p.id)) return notFound('session_login', ctx.p.id);
      world.loginSessions = world.loginSessions.filter((x) => x.id !== ctx.p.id);
    }
    return noContent();
  });
  route('GET', '/keys', () => {
    requireAdmin();
    return json(200, { keys: world.keys.map((k) => k.key) });
  });
  route('POST', '/keys', (ctx) => {
    requireAdmin();
    const b = ctx.body || {};
    if (!b.name || !String(b.name).trim()) return invalid({ name: 'Name is required' });
    if (b.level !== 'read' && b.level !== 'admin') return invalid({ level: 'Level must be read or admin' });
    const id = 'k_' + genPassword(4);
    const key = {
      id, name: String(b.name), level: b.level, servers: b.servers ?? '*', created_at: nowSecs(),
      last_used_at: null, expires_at: b.expires_at ?? null, prefix: 'mpa_' + id,
    };
    world.keys.push({ key });
    return json(201, { key, secret: `mpa_${id}_${genPassword(32)}` });
  });
  route('DELETE', '/keys/:id', (ctx) => {
    requireAdmin();
    const before = world.keys.length;
    world.keys = world.keys.filter((k) => k.key.id !== ctx.p.id);
    return before === world.keys.length ? notFound('key', ctx.p.id) : noContent();
  });

  // ---- D.4 daemon and servers
  route('GET', '/daemon', () =>
    json(200, { version: { major: 1, minor: 5, patch: 735, text: '1.5.735' }, started_at: world.daemon.started_at, ice_connected: world.daemon.ice_connected }));
  route('GET', '/servers', () => {
    requireIce();
    const list = [...world.servers.values()].filter((s) => world.role === 'admin' || s.running).sort((a, b) => a.sid - b.sid);
    return json(200, { servers: list.map(summary) });
  });
  route('GET', '/servers/port-suggestion', () => {
    requireAdminAll();
    requireIce();
    const ports = [...world.servers.values()].map((s) => Number(conf(s, 'port')));
    return json(200, { port: Math.max(...ports) + 1 });
  });
  route('POST', '/servers', (ctx) => {
    requireAdminAll();
    requireIce();
    const b = ctx.body || {};
    const sid = Math.max(...world.servers.keys()) + 1;
    /** @type {ServerRec} */
    const s = {
      sid, running: false, startedAt: null, rev: 1000 * sid, conf: new Map(), restartPending: new Set(),
      channels: new Map([[0, { id: 0, parent: -1, name: 'Root', position: 0, links: [], temporary: false, description: '' }]]),
      nextChannelId: 1, acl: new Map(), users: new Map(), registrations: new Map(), nextUid: 1, bans: [],
      cert: { ...(/** @type {ServerRec} */ (world.servers.get(2)).cert), source: 'default' }, log: [],
    };
    if (b.name) s.conf.set('registername', String(b.name));
    if (b.port) s.conf.set('port', String(b.port));
    if (b.welcometext) s.conf.set('welcometext', String(b.welcometext));
    s.conf.set('boot', b.boot === false ? 'false' : 'true');
    const pw = b.superuser_password || genPassword(16);
    s.registrations.set(0, { uid: 0, name: 'SuperUser', email: '', comment: '', cert_hash: '', last_active: null, has_avatar: false, password: pw });
    world.servers.set(sid, s);
    emitServer(s);
    /** @type {any} */
    const out = { server: summary(s), superuser_password: pw };
    if (b.start !== false) {
      const port = conf(s, 'port');
      const clash = [...world.servers.values()].some((o) => o !== s && o.running && conf(o, 'port') === port);
      if (clash) out.start_error = { code: 'server_failure', message: 'Created but failed to start (port in use?)' };
      else {
        startServer(s);
        out.server = summary(s);
      }
    }
    return json(201, out);
  });
  route('GET', '/servers/:sid', (ctx) => json(200, summary(server(ctx))));
  route('DELETE', '/servers/:sid', (ctx) => {
    requireAdminAll();
    const s = server(ctx);
    if (s.running) {
      if (ctx.url.searchParams.get('stop_first') !== 'true') return error(409, 'server_running', `Server ${s.sid} is running`);
      stopServer(s);
    }
    world.servers.delete(s.sid);
    hub.send('server_removed', { sid: s.sid }, s.sid);
    return noContent();
  });
  route('POST', '/servers/:sid/start', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    if (ctx.body?.set_boot) s.conf.set('boot', 'true');
    if (!s.running) startServer(s);
    else emitServer(s);
    return json(200, summary(s));
  });
  route('POST', '/servers/:sid/stop', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    if (ctx.body?.set_boot_false) s.conf.set('boot', 'false');
    if (s.running) stopServer(s);
    else emitServer(s);
    return json(200, summary(s));
  });
  route('POST', '/servers/:sid/restart', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    if (s.running) stopServer(s);
    startServer(s);
    return json(200, summary(s));
  });
  route('POST', '/servers/:sid/superuser-password', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const password = ctx.body?.password || genPassword(16);
    const su = s.registrations.get(0);
    if (su) su.password = password;
    return json(200, { password });
  });
  route('POST', '/servers/:sid/message', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    requireRunning(s);
    if (!ctx.body?.text) return invalid({ text: 'Message is empty' });
    return noContent();
  });

  // ---- D.5 live tree and sessions
  route('GET', '/servers/:sid/tree', (ctx) => json(200, snapshot(server(ctx))));
  route('GET', '/servers/:sid/sessions/:session', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    return json(200, sessionDetail(s, sessionOf(s, Number(ctx.p.session))));
  });
  route('PATCH', '/servers/:sid/sessions/:session', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const u = sessionOf(s, Number(ctx.p.session));
    const b = ctx.body || {};
    if (b.channel !== undefined) {
      if (!s.channels.has(b.channel)) return error(422, 'invalid_channel', `No channel ${b.channel}`);
      if (b.channel !== u.channel) log(s, `${actorPrefix({ session: 0, name: 'Server', userid: -1 })}Moved ${u.name}:${u.session}(${u.userid}) to ${s.channels.get(b.channel)?.name}[${b.channel}:0]`);
      u.channel = b.channel;
    }
    if (b.priority_speaker !== undefined) u.priority_speaker = !!b.priority_speaker;
    if (b.mute !== undefined) {
      u.mute = !!b.mute;
      if (!u.mute) u.deaf = false; // mute false clears deaf
    }
    if (b.deaf !== undefined) {
      u.deaf = !!b.deaf;
      if (u.deaf) u.mute = true; // deaf forces mute
    }
    if (b.comment !== undefined) {
      u.comment = String(b.comment);
      const reg = u.userid >= 0 ? s.registrations.get(u.userid) : undefined;
      if (reg) reg.comment = u.comment;
    }
    return json(200, emitUser(s, u, 'state'));
  });
  route('POST', '/servers/:sid/sessions/:session/kick', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const u = sessionOf(s, Number(ctx.p.session));
    s.users.delete(u.session);
    log(s, `<0:SuperUser(0)> Kicked ${u.name}:${u.session}(${u.userid}) for "${ctx.body?.reason || ''}"`);
    emitUserRemoved(s, u.session);
    return noContent();
  });
  route('POST', '/servers/:sid/sessions/:session/message', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    sessionOf(s, Number(ctx.p.session));
    if (!ctx.body?.text) return invalid({ text: 'Message is empty' });
    return noContent();
  });
  route('POST', '/servers/:sid/sessions/:session/register', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const u = sessionOf(s, Number(ctx.p.session));
    if (!u.cert) return error(422, 'no_certificate', 'User has no certificate');
    const name = String(ctx.body?.name || '').trim();
    if (!nameRegex(s, 'username').test(name) || [...s.registrations.values()].some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      return invalid({ name: 'Name invalid or already taken' });
    }
    const uid = s.nextUid++;
    s.registrations.set(uid, { uid, name, email: '', comment: '', cert_hash: u.cert.sha1, last_active: nowSecs(), has_avatar: false });
    invalidate(s, 'registrations', uid);
    return json(201, { uid });
  });
  route('POST', '/servers/:sid/sessions/:session/ban', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const u = sessionOf(s, Number(ctx.p.session));
    const b = ctx.body || {};
    const v6 = u.address.includes(':');
    const address = b.by_address ? normCidr(`${u.address}/${b.address_prefix ?? (v6 ? 128 : 32)}`) : null;
    const hash = b.by_cert && u.cert ? u.cert.sha1 : '';
    if (!address && !hash) return invalid({ by_address: 'Choose IP address and/or certificate' });
    /** @type {BanRec} */
    const rec = { address, name: String(b.name ?? u.name), hash, reason: String(b.reason || ''), start: nowSecs(), duration: Math.max(0, Number(b.duration) || 0) };
    s.bans.push(rec);
    log(s, `<0:SuperUser(0)> New ban: ${address || ''} ${hash} "${rec.reason}"`);
    if (b.kick) {
      s.users.delete(u.session);
      emitUserRemoved(s, u.session);
    }
    invalidate(s, 'bans');
    return json(201, { ban: banView(rec), etag: bansEtag(s) });
  });

  // ---- D.6 channels and ACL
  route('GET', '/servers/:sid/channels/:cid', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const doc = buildAclDoc(s, c.id);
    return json(200, {
      channel: liveChannel(s, c),
      description: c.description,
      is_default: Number(conf(s, 'defaultchannel')) === c.id,
      password_set: !!passwordRules(ownAcl(s, c.id).acls),
      acl_etag: doc.etag,
    });
  });
  route('POST', '/servers/:sid/channels', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    requireRunning(s);
    const b = ctx.body || {};
    const parent = Number(b.parent);
    if (!s.channels.has(parent)) return error(422, 'invalid_channel', `No parent channel ${b.parent}`);
    const name = String(b.name || '').trim();
    if (!name || !nameRegex(s, 'channelname').test(name)) return invalid({ name: 'Invalid channel name' });
    if (depth(s, parent) + 1 > Number(conf(s, 'channelnestinglimit'))) return error(422, 'nesting_limit', 'Nesting limit reached');
    const id = s.nextChannelId++;
    /** @type {ChannelRec} */
    const c = { id, parent, name, position: Number(b.position) || 0, links: [], temporary: false, description: String(b.description || '') };
    s.channels.set(id, c);
    log(s, `<0:SuperUser(0)> Added channel ${name}[${id}] under ${s.channels.get(parent)?.name}[${parent}]`);
    return json(201, emitChannel(s, c));
  });
  route('PATCH', '/servers/:sid/channels/:cid', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const b = ctx.body || {};
    if (b.parent !== undefined && b.parent !== c.parent) {
      if (c.id === 0) return error(422, 'invalid_channel', 'The root channel cannot move');
      if (!s.channels.has(b.parent) || b.parent === c.id || descendants(s, c.id).includes(b.parent)) {
        return error(422, 'invalid_channel', 'That would create a loop');
      }
      const sub = Math.max(0, ...descendants(s, c.id).map((d) => depth(s, d) - depth(s, c.id)));
      if (depth(s, b.parent) + 1 + sub > Number(conf(s, 'channelnestinglimit'))) return error(422, 'nesting_limit', 'Nesting limit reached');
      c.parent = b.parent;
    }
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || !nameRegex(s, 'channelname').test(name)) return invalid({ name: 'Invalid channel name' });
      if (c.id === 0) s.conf.set('registername', name);
      else c.name = name;
    }
    if (b.position !== undefined) c.position = Number(b.position) || 0;
    if (b.description !== undefined) c.description = String(b.description);
    if (c.id === 0 && b.name !== undefined) emitServer(s);
    return json(200, emitChannel(s, c));
  });
  route('DELETE', '/servers/:sid/channels/:cid', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    if (c.id === 0) return error(422, 'invalid_channel', 'The root channel cannot be removed');
    const gone = [...descendants(s, c.id), c.id];
    const goneSet = new Set(gone);
    // Users in the subtree move to the parent (as murmur does).
    for (const u of s.users.values()) {
      if (goneSet.has(u.channel)) {
        u.channel = c.parent;
        emitUser(s, u, 'state');
      }
    }
    for (const id of gone) {
      // Unlink from survivors.
      for (const o of s.channels.values()) {
        if (!goneSet.has(o.id) && o.links.includes(id)) {
          o.links = o.links.filter((x) => x !== id);
          emitChannel(s, o);
        }
      }
      s.channels.delete(id);
      s.acl.delete(id);
      emitChannelRemoved(s, id);
    }
    if (goneSet.has(Number(conf(s, 'defaultchannel')))) {
      s.conf.delete('defaultchannel');
      emitServer(s);
      invalidate(s, 'config');
    }
    log(s, `<0:SuperUser(0)> Removed channel ${c.name}[${c.id}]`);
    return noContent();
  });
  route('PUT', '/servers/:sid/channels/:cid/links', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const want = [...new Set((ctx.body?.links || []).map(Number))].filter((id) => id !== c.id);
    for (const id of want) if (!s.channels.has(id)) return error(422, 'invalid_channel', `No channel ${id}`);
    const before = new Set(c.links);
    const after = new Set(want);
    c.links = want;
    for (const id of new Set([...before, ...after])) {
      const o = /** @type {ChannelRec} */ (s.channels.get(id));
      const should = after.has(id);
      const has = o.links.includes(c.id);
      if (should && !has) o.links.push(c.id);
      if (!should && has) o.links = o.links.filter((x) => x !== c.id);
      if (should !== has) emitChannel(s, o);
    }
    return json(200, emitChannel(s, c));
  });
  route('PUT', '/servers/:sid/channels/:cid/password', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const own = ownAcl(s, c.id);
    const pw = passwordRules(own.acls);
    let acls = pw ? own.acls.filter((a) => a !== pw.tok && a !== pw.all) : [...own.acls];
    const password = String(ctx.body?.password ?? '');
    if (password) {
      acls = [
        ...acls,
        { apply_here: true, apply_subs: true, userid: -1, group: '#' + password, allow: CHANNEL_PASSWORD_MASK, deny: 0 },
        { apply_here: true, apply_subs: true, userid: -1, group: 'all', allow: 0, deny: CHANNEL_PASSWORD_MASK },
      ];
    }
    s.acl.set(c.id, { ...own, acls });
    invalidate(s, 'acl', c.id);
    return json(200, { password_set: !!password, acl_etag: buildAclDoc(s, c.id).etag });
  });
  route('POST', '/servers/:sid/channels/:cid/message', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    channelOf(s, Number(ctx.p.cid));
    if (!ctx.body?.text) return invalid({ text: 'Message is empty' });
    return noContent();
  });
  route('GET', '/servers/:sid/channels/:cid/acl', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const doc = buildAclDoc(s, c.id);
    return json(200, doc, { ETag: `"${doc.etag}"` });
  });
  route('PUT', '/servers/:sid/channels/:cid/acl', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    checkIfMatch(ctx, buildAclDoc(s, c.id).etag);
    const b = ctx.body || {};
    /** @type {Object<string,string>} */
    const errs = {};
    const acls = (b.acls || []).filter((/** @type {any} */ a) => !a.inherited).map((/** @type {any} */ a, /** @type {number} */ i) => {
      const userid = Number(a.userid ?? -1);
      const group = String(a.group || '');
      if ((userid >= 0) === (group !== '')) errs[`acls.${i}`] = 'A rule targets either a user or a group';
      if (!(Number(a.allow) >= 0) || !(Number(a.deny) >= 0)) errs[`acls.${i}`] = 'Masks must be non-negative integers';
      return { apply_here: !!a.apply_here, apply_subs: !!a.apply_subs, userid, group, allow: Number(a.allow) >>> 0, deny: Number(a.deny) >>> 0 };
    });
    const groups = (b.groups || []).filter((/** @type {any} */ g) => !g.inherited).map((/** @type {any} */ g) => ({
      name: String(g.name).toLowerCase(), inherit: !!g.inherit, inheritable: !!g.inheritable,
      add: (g.add || []).map(Number), remove: (g.remove || []).map(Number),
    }));
    if (Object.keys(errs).length) return invalid(errs);
    s.acl.set(c.id, { inherit_acls: b.inherit_acls !== false, acls, groups });
    log(s, `<0:SuperUser(0)> Updated ACL in channel ${c.name}[${c.id}]`);
    invalidate(s, 'acl', c.id);
    const doc = buildAclDoc(s, c.id);
    return json(200, doc, { ETag: `"${doc.etag}"` });
  });
  route('GET', '/servers/:sid/channels/:cid/permissions', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const c = channelOf(s, Number(ctx.p.cid));
    const session = Number(ctx.url.searchParams.get('session'));
    const u = s.users.get(session);
    if (!u) return notFound('session', session);
    const mask = effectiveMask(s, c.id, u);
    return json(200, { session, channel: c.id, mask, granted: maskToKeys(mask) });
  });

  // ---- D.7 registrations
  /** @param {Ctx} ctx */
  const regServer = (ctx) => {
    requireAdmin();
    const s = server(ctx);
    requireRunning(s);
    return s;
  };
  /** @param {ServerRec} s @param {number} uid */
  const regOf = (s, uid) => {
    const r = s.registrations.get(uid);
    if (!r) fail(notFound('registration', uid));
    return /** @type {import('./fixtures.js').RegistrationRec} */ (r);
  };
  route('GET', '/servers/:sid/registrations', (ctx) => {
    const s = regServer(ctx);
    const users = [...s.registrations.values()].map((r) => ({ uid: r.uid, name: r.name }));
    return json(200, { users, count: users.length });
  });
  route('POST', '/servers/:sid/registrations', (ctx) => {
    const s = regServer(ctx);
    const b = ctx.body || {};
    const name = String(b.name || '').trim();
    if (!nameRegex(s, 'username').test(name) || [...s.registrations.values()].some((r) => r.name.toLowerCase() === name.toLowerCase())) {
      return invalid({ name: 'Name invalid or already taken' });
    }
    const uid = s.nextUid++;
    const rec = { uid, name, email: String(b.email || ''), comment: String(b.comment || ''), cert_hash: '', last_active: null, has_avatar: false, password: b.password || undefined };
    s.registrations.set(uid, rec);
    invalidate(s, 'registrations', uid);
    return json(201, registrationView(s, rec));
  });
  route('GET', '/servers/:sid/registrations/:uid', (ctx) => {
    const s = regServer(ctx);
    return json(200, registrationView(s, regOf(s, Number(ctx.p.uid))));
  });
  route('PATCH', '/servers/:sid/registrations/:uid', (ctx) => {
    const s = regServer(ctx);
    const r = regOf(s, Number(ctx.p.uid));
    const b = ctx.body || {};
    if (b.password !== undefined && r.uid === 0) return invalid({ password: 'Use the SuperUser password endpoint' });
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!nameRegex(s, 'username').test(name) || [...s.registrations.values()].some((x) => x !== r && x.name.toLowerCase() === name.toLowerCase())) {
        return invalid({ name: 'Name invalid or already taken' });
      }
      log(s, `<0:SuperUser(0)> Renamed user ${r.name} to ${name}`);
      r.name = name; // 1.5.735: not pushed to the connected user until reconnect
    }
    if (b.email !== undefined) r.email = String(b.email);
    if (b.password !== undefined) r.password = String(b.password);
    if (b.comment !== undefined) {
      r.comment = String(b.comment);
      for (const u of s.users.values()) {
        if (u.userid === r.uid) {
          u.comment = r.comment;
          emitUser(s, u, 'state');
        }
      }
    }
    invalidate(s, 'registrations', r.uid);
    return json(200, registrationView(s, r));
  });
  route('DELETE', '/servers/:sid/registrations/:uid', (ctx) => {
    const s = regServer(ctx);
    const uid = Number(ctx.p.uid);
    if (uid <= 0) return invalid({ uid: 'This registration cannot be deleted' });
    const r = regOf(s, uid);
    s.registrations.delete(uid);
    log(s, `<0:SuperUser(0)> Unregistered user ${r.name}`);
    invalidate(s, 'registrations', uid);
    return noContent();
  });
  route('GET', '/servers/:sid/registrations/:uid/avatar', async (ctx) => {
    const s = regServer(ctx);
    const r = regOf(s, Number(ctx.p.uid));
    if (!r.has_avatar) return notFound('avatar', r.uid);
    return { status: 200, blob: await avatarPng(r.uid), headers: { 'Cache-Control': 'private, max-age=60' } };
  });
  route('DELETE', '/servers/:sid/registrations/:uid/avatar', (ctx) => {
    const s = regServer(ctx);
    const r = regOf(s, Number(ctx.p.uid));
    r.has_avatar = false;
    invalidate(s, 'registrations', r.uid);
    return noContent();
  });

  // ---- D.8 bans
  /** @param {Ctx} ctx */
  const banServer = (ctx) => {
    requireAdmin();
    const s = server(ctx);
    requireRunning(s);
    return s;
  };
  route('GET', '/servers/:sid/bans', (ctx) => {
    const s = banServer(ctx);
    const doc = bansDoc(s);
    return json(200, doc, { ETag: `"${doc.etag}"` });
  });
  route('POST', '/servers/:sid/bans', (ctx) => {
    const s = banServer(ctx);
    checkIfMatch(ctx, bansEtag(s));
    const rec = parseBan(ctx.body || {});
    s.bans.push(rec);
    log(s, `<0:SuperUser(0)> Updated banlist`);
    invalidate(s, 'bans');
    const etag = bansEtag(s);
    return json(201, { etag, ban: banView(rec) }, { ETag: `"${etag}"` });
  });
  route('PUT', '/servers/:sid/bans/:id', (ctx) => {
    const s = banServer(ctx);
    checkIfMatch(ctx, bansEtag(s));
    const i = s.bans.findIndex((b) => banView(b).id === ctx.p.id);
    if (i < 0) return notFound('ban', ctx.p.id);
    const rec = parseBan({ ...ctx.body, start: ctx.body?.start ?? s.bans[i].start });
    s.bans[i] = rec;
    invalidate(s, 'bans');
    const etag = bansEtag(s);
    return json(200, { etag, ban: banView(rec) }, { ETag: `"${etag}"` });
  });
  route('DELETE', '/servers/:sid/bans/:id', (ctx) => {
    const s = banServer(ctx);
    checkIfMatch(ctx, bansEtag(s));
    const i = s.bans.findIndex((b) => banView(b).id === ctx.p.id);
    if (i < 0) return notFound('ban', ctx.p.id);
    s.bans.splice(i, 1);
    invalidate(s, 'bans');
    const etag = bansEtag(s);
    return json(200, { etag }, { ETag: `"${etag}"` });
  });

  // ---- D.8 config (works on stopped servers)
  /** @param {ServerRec} s */
  const configDoc = (s) => ({
    running: s.running,
    keys: CATALOG.map((e) => configRow(s, e, e.key)),
    other: [...s.conf.keys()].filter((k) => !CATALOG_BY_KEY.has(k) && !/secret/i.test(k) && k !== 'ice').map((k) => configRow(s, undefined, k)),
    global: GLOBAL_KEYS.map(([key, value]) => ({ key, value })),
  });
  route('GET', '/servers/:sid/config', (ctx) => {
    requireAdmin();
    return json(200, configDoc(server(ctx)));
  });
  /** @param {ServerRec} s @param {string} key */
  function afterConfigChange(s, key) {
    const e = CATALOG_BY_KEY.get(key);
    if (s.running && e && e.apply === 'restart') s.restartPending.add(key);
    if (['registername', 'users', 'port', 'defaultchannel', 'host', 'registerhostname', 'boot'].includes(key) || (e && e.apply === 'restart')) emitServer(s);
    if (key === 'registername' && s.running && s.channels.has(0)) emitChannel(s, /** @type {ChannelRec} */ (s.channels.get(0)));
    invalidate(s, 'config');
  }
  route('PUT', '/servers/:sid/config/:key', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const key = String(ctx.p.key);
    const e = CATALOG_BY_KEY.get(key);
    const value = ctx.body?.value;
    if (typeof value !== 'string' || !value.trim()) return invalid({ value: 'Empty value: use DELETE to reset to default' });
    if (e && (e.type === 'int' || e.type === 'port')) {
      const n = Number(value);
      if (!Number.isInteger(n) || (e.min != null && n < e.min) || (e.max != null && n > e.max)) return invalid({ value: `Must be an integer${e.min != null ? ` >= ${e.min}` : ''}${e.max != null ? ` <= ${e.max}` : ''}` });
    }
    if (e && e.type === 'bool' && value !== 'true' && value !== 'false') return invalid({ value: 'Must be true or false' });
    if (e && e.type === 'channel' && !s.channels.has(Number(value))) return invalid({ value: 'No such channel' });
    if (e && e.apply === 'read_only') return error(403, 'forbidden', 'Read-only key');
    s.conf.set(key, value);
    afterConfigChange(s, key);
    return json(200, configRow(s, e, key));
  });
  route('DELETE', '/servers/:sid/config/:key', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const key = String(ctx.p.key);
    s.conf.delete(key);
    afterConfigChange(s, key);
    return json(200, configRow(s, CATALOG_BY_KEY.get(key), key));
  });

  // ---- D.8 certificate
  route('GET', '/servers/:sid/certificate', (ctx) => {
    requireAdmin();
    return json(200, server(ctx).cert);
  });
  route('PUT', '/servers/:sid/certificate', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    const b = ctx.body || {};
    const certOk = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(b.cert_pem || '');
    const keyOk = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----/.test(b.key_pem || '');
    if (!certOk || !keyOk) return error(422, 'invalid_certificate', "Certificate or key invalid, or they don't match");
    const now = nowSecs();
    s.cert = {
      source: 'server', subject: 'CN=uploaded.example.com', issuer: 'CN=Uploaded CA', not_before: now, not_after: now + 90 * 86400,
      sans: ['uploaded.example.com'], sha256: hexDigest(b.cert_pem, 64), sha1: hexDigest(b.cert_pem, 40), pending_restart: false,
    };
    invalidate(s, 'certificate');
    return json(200, s.cert);
  });
  route('DELETE', '/servers/:sid/certificate', (ctx) => {
    requireAdmin();
    const s = server(ctx);
    s.cert = { ...(/** @type {ServerRec} */ (world.servers.get(2)).cert), source: 'default', pending_restart: s.running };
    if (s.running) s.restartPending.add('certificate');
    invalidate(s, 'certificate');
    return json(200, s.cert);
  });

  // ---- D.8 log (works on stopped servers)
  route('GET', '/servers/:sid/log', (ctx) => {
    requireAdmin();
    return json(200, queryLog(server(ctx).log, ctx.url.searchParams));
  });

  // ---- D.10 legacy endpoints (non-/api/v1)
  route('GET', '!/servers', () => json(200, { servers: [...world.servers.values()].filter((s) => s.running).map((s) => s.sid).sort((a, b) => a - b) }));
  route('GET', '!/:sid', (ctx) => {
    const s = world.servers.get(Number(ctx.p.sid));
    if (!s || !s.running) return json(404, { error: `Server ${ctx.p.sid} not found` });
    const tree = legacyTree(s);
    const strip = (/** @type {any} */ n) => ({ ...n, users: n.users.map((/** @type {any} */ u) => ({ ...u, onlinesecs: 0 })), channels: n.channels.map(strip) });
    const etag = `"${hash32(JSON.stringify(strip(tree.root)))}"`;
    if (ctx.headers.get('If-None-Match') === etag) return { status: 304, headers: { ETag: etag } };
    return json(200, tree, { ETag: etag });
  });

  // ------------------------------------------------------------------ dispatch

  /**
   * @param {{method: string, url: URL, headers: Headers, body: any}} req
   * @returns {Promise<MockResult|null>}  null when no mock route matches
   */
  async function handle(req) {
    const method = req.method.toUpperCase();
    let pathMatched = false;
    for (const [m, re, fn] of routes) {
      if (!re.test(req.url.pathname)) continue;
      pathMatched = true;
      if (m !== method) continue;
      if (method !== 'GET' && method !== 'HEAD' && req.url.pathname.startsWith('/api/v1/') && req.headers.get('X-Requested-With') !== 'mpa') {
        return error(403, 'csrf', 'Missing X-Requested-With header');
      }
      try {
        return await fn({ method, url: req.url, headers: req.headers, body: req.body, p: {} });
      } catch (e) {
        if (e instanceof MockHttpError) return e.result;
        console.error('mock backend handler failed', e);
        return error(500, 'ice_error', String(e), { exception: 'MockError' });
      }
    }
    if (pathMatched) return error(405, 'bad_request', `${method} not allowed here`);
    if (req.url.pathname.startsWith('/api/v1/')) return error(404, 'not_found', `No mock route for ${method} ${req.url.pathname}`, { resource: 'route' });
    return null;
  }

  return {
    handle,
    // Used by the scripted emitter:
    summary, snapshot, liveUser, emitUser, emitUserRemoved, emitServer, emitSnapshot, legacyChanged, log, conf,
  };
}
