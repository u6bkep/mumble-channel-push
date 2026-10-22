// @ts-check
/**
 * Mock fixtures: builds the initial in-memory world. Deterministic (seeded PRNG), with
 * timestamps relative to load time.
 *
 * Server 1 "Gecko Main": running, 16 channels nested up to 4 deep, ~30 users, 1,284
 *   registrations, 5 bans (one expired, one cert-only, one IPv6), a 3-rule root ACL with
 *   groups plus channel-level rules (password convention, inherit off, a "Both" bit and an
 *   unknown bit), a custom certificate, 200 log lines, an unknown config key.
 * Server 2 "Test": stopped, a small tree, 4 registrations, no bans, default certificate.
 */

import { prng, hexDigest, nowSecs } from './util.js';
import { PERM, CHANNEL_PASSWORD_MASK } from '../lib/perms.js';
import { makeLogLine } from './log.js';

/**
 * @typedef {Object} ChannelRec
 * @property {number} id
 * @property {number} parent
 * @property {string} name
 * @property {number} position
 * @property {number[]} links
 * @property {boolean} temporary
 * @property {string} description
 */

/**
 * @typedef {Object} UserRec
 * @property {number} session
 * @property {number} userid
 * @property {string} name
 * @property {number} channel
 * @property {boolean} mute
 * @property {boolean} deaf
 * @property {boolean} suppress
 * @property {boolean} self_mute
 * @property {boolean} self_deaf
 * @property {boolean} priority_speaker
 * @property {boolean} recording
 * @property {number} connected_at
 * @property {string} address
 * @property {string} release
 * @property {string} version
 * @property {string} os
 * @property {string} os_version
 * @property {boolean} tcp_only
 * @property {string} comment
 * @property {{sha1: string, subject: string, issuer: string, self_signed: boolean, not_after: number}|null} cert
 * @property {number} idle_since
 */

/**
 * @typedef {Object} RegistrationRec
 * @property {number} uid
 * @property {string} name
 * @property {string} email
 * @property {string} comment
 * @property {string} cert_hash
 * @property {number|null} last_active
 * @property {boolean} has_avatar
 * @property {string} [password]
 */

/**
 * @typedef {Object} BanRec
 * @property {string|null} address
 * @property {string} name
 * @property {string} hash
 * @property {string} reason
 * @property {number} start
 * @property {number} duration
 */

/**
 * @typedef {Object} AclOwn
 * @property {boolean} inherit_acls
 * @property {import('../lib/types.js').AclRule[]} acls
 * @property {import('../lib/types.js').AclGroup[]} groups
 */

/**
 * @typedef {Object} ServerRec
 * @property {number} sid
 * @property {boolean} running
 * @property {number|null} startedAt
 * @property {number} rev
 * @property {Map<string, string>} conf            per-server overrides
 * @property {Set<string>} restartPending
 * @property {Map<number, ChannelRec>} channels    kept while stopped (murmur keeps them in the DB)
 * @property {number} nextChannelId
 * @property {Map<number, AclOwn>} acl
 * @property {Map<number, UserRec>} users
 * @property {Map<number, RegistrationRec>} registrations
 * @property {number} nextUid
 * @property {BanRec[]} bans
 * @property {import('../lib/types.js').CertificateInfo} cert
 * @property {{ts: number, raw: string}[]} log      oldest first
 */

/**
 * @typedef {Object} World
 * @property {{ice_connected: boolean, started_at: number}} daemon
 * @property {'admin'|'viewer'} role
 * @property {import('../lib/types.js').LoginSession[]} loginSessions
 * @property {{key: import('../lib/types.js').ApiKey}[]} keys
 * @property {number} nextSession
 * @property {Map<number, ServerRec>} servers
 * @property {number} now                          load time
 */

const FIRST = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'ivan', 'judy', 'mallory', 'niaj', 'olivia', 'peggy', 'rupert', 'sybil', 'trent', 'victor', 'walter', 'xena', 'yusuf', 'zoe', 'Ångström', 'li.wei', 'MaxPower', 'n00bslayer', 'Kåre', 'DJ_Tonic', 'sam', 'Tess'];
const ADJ = ['quick', 'lazy', 'brave', 'calm', 'eager', 'fuzzy', 'gentle', 'happy', 'jolly', 'kind', 'lucky', 'mighty', 'nice', 'proud', 'silly', 'witty', 'zany', 'bold', 'cool', 'daring'];
const NOUN = ['otter', 'gecko', 'falcon', 'badger', 'lynx', 'heron', 'moose', 'panda', 'raven', 'tiger', 'walrus', 'yak', 'koala', 'lemur', 'newt', 'orca', 'puffin', 'quail', 'shrike', 'tapir'];
const OSES = [['Linux', '6.8.0-45-generic'], ['Windows', '10.0.22631'], ['macOS', '14.6'], ['Android', '14'], ['iOS', '17.6']];

/**
 * @param {number} sid
 * @param {Object<string,string>} conf
 * @returns {ServerRec}
 */
function emptyServer(sid, conf) {
  return {
    sid,
    running: false,
    startedAt: null,
    rev: 1000 * sid,
    conf: new Map(Object.entries(conf)),
    restartPending: new Set(),
    channels: new Map(),
    nextChannelId: 1,
    acl: new Map(),
    users: new Map(),
    registrations: new Map(),
    nextUid: 1,
    bans: [],
    cert: /** @type {any} */ (null),
    log: [],
  };
}

/**
 * @param {ServerRec} s
 * @param {number} id
 * @param {number} parent
 * @param {string} name
 * @param {number} position
 * @param {Partial<ChannelRec>} [extra]
 */
function addChannel(s, id, parent, name, position, extra = {}) {
  s.channels.set(id, { id, parent, name, position, links: [], temporary: false, description: '', ...extra });
  s.nextChannelId = Math.max(s.nextChannelId, id + 1);
}

/** @param {ServerRec} s @param {number} a @param {number} b */
function link(s, a, b) {
  /** @type {ChannelRec} */ (s.channels.get(a)).links.push(b);
  /** @type {ChannelRec} */ (s.channels.get(b)).links.push(a);
}

/** @param {number} now */
export function buildWorld(now = nowSecs()) {
  const r = prng(0x6d756d62); // "mumb"

  /** @type {World} */
  const world = {
    daemon: { ice_connected: true, started_at: now - 9 * 86400 },
    role: 'admin',
    loginSessions: [
      { id: 's_8f3a21', current: true, created_at: now - 3 * 86400, last_seen_at: now, user_agent: 'Firefox 131 on Linux', ip: '192.0.2.10' },
      { id: 's_77b0c4', current: false, created_at: now - 20 * 86400, last_seen_at: now - 5400, user_agent: 'Chrome 129 on Android', ip: '198.51.100.4' },
    ],
    keys: [
      { key: { id: 'k_7Hq2', name: 'grafana-dashboard', level: 'read', servers: [1, 2], created_at: now - 20 * 86400, last_used_at: now - 180, expires_at: null, prefix: 'mpa_k_7Hq2' } },
      { key: { id: 'k_Zp9x', name: 'backup-script', level: 'admin', servers: '*', created_at: now - 60 * 86400, last_used_at: null, expires_at: now + 30 * 86400, prefix: 'mpa_k_Zp9x' } },
    ],
    nextSession: 1,
    servers: new Map(),
    now,
  };

  // ------------------------------------------------------------ server 1
  const s1 = emptyServer(1, {
    registername: 'Gecko Main',
    welcometext: '<b>Welcome</b> to Gecko Main. Be nice.',
    users: '100', // explicit override equal to the default: "custom (same as default)"
    password: 'hunter2',
    defaultchannel: '1',
    bandwidth: '72000',
    registerhostname: 'mumble.example.com',
    boot: 'true',
    PMA_permitConnection: 'true', // left behind by PMA: an "other" key
  });
  s1.running = true;
  s1.startedAt = now - 4 * 86400 - 3 * 3600;
  addChannel(s1, 0, -1, 'Root', 0);
  addChannel(s1, 1, 0, 'Lobby', 0, { description: '<p>Say hi!</p>' });
  addChannel(s1, 2, 0, 'Gaming', 10);
  addChannel(s1, 3, 2, 'Squad A', 0);
  addChannel(s1, 4, 2, 'Squad B', 1);
  addChannel(s1, 5, 2, 'Raid', 2, { description: 'Raid nights: <i>Thursday</i>' });
  addChannel(s1, 6, 5, 'Raid Leaders', 0);
  addChannel(s1, 7, 0, 'Music', 20, { description: '<b>Now playing</b>: lo-fi' });
  addChannel(s1, 8, 0, 'Meetings', 30);
  addChannel(s1, 9, 8, 'Standup', 0);
  addChannel(s1, 10, 8, 'Planning', 1);
  addChannel(s1, 11, 10, 'Breakout 1', 0);
  addChannel(s1, 12, 10, 'Breakout 2', 1);
  addChannel(s1, 13, 0, 'AFK', 100);
  addChannel(s1, 14, 0, 'Private', 40);
  addChannel(s1, 15, 2, 'carol\'s temp', 50, { temporary: true });
  addChannel(s1, 16, 0, 'alpha', 30); // same position as Meetings: sorts by name (case-insensitive)
  link(s1, 3, 4);
  link(s1, 9, 10);

  // ACLs. Root: exactly 3 rules plus groups.
  const ADMIN_BITS = PERM.WRITE | PERM.MUTE_DEAFEN | PERM.MOVE | PERM.MAKE_CHANNEL | PERM.LINK_CHANNEL | PERM.KICK | PERM.BAN | PERM.REGISTER;
  s1.acl.set(0, {
    inherit_acls: true,
    acls: [
      { apply_here: true, apply_subs: true, userid: -1, group: 'admin', allow: ADMIN_BITS, deny: 0 },
      { apply_here: true, apply_subs: true, userid: -1, group: 'auth', allow: PERM.MAKE_TEMP_CHANNEL | PERM.SELF_REGISTER, deny: 0 },
      { apply_here: true, apply_subs: true, userid: -1, group: 'all', allow: PERM.TRAVERSE | PERM.ENTER | PERM.SPEAK | PERM.WHISPER | PERM.TEXT_MESSAGE | PERM.LISTEN, deny: 0 },
    ],
    groups: [
      { name: 'admin', inherit: true, inheritable: true, add: [1, 42], remove: [] },
      { name: 'mods', inherit: true, inheritable: true, add: [17, 23], remove: [] },
    ],
  });
  s1.acl.set(2, {
    inherit_acls: true,
    acls: [
      { apply_here: true, apply_subs: true, userid: -1, group: 'mods', allow: PERM.MOVE | PERM.MUTE_DEAFEN, deny: 0 },
      { apply_here: true, apply_subs: false, userid: -1, group: '~in', allow: 0, deny: PERM.MAKE_TEMP_CHANNEL },
    ],
    groups: [
      { name: 'squad', inherit: true, inheritable: true, add: [42, 101, 102], remove: [] },
      { name: 'mods', inherit: true, inheritable: true, add: [], remove: [23] }, // override: excludes uid 23 here
    ],
  });
  s1.acl.set(5, {
    inherit_acls: false,
    acls: [
      { apply_here: true, apply_subs: true, userid: -1, group: 'all', allow: PERM.TRAVERSE, deny: PERM.ENTER },
      { apply_here: true, apply_subs: true, userid: -1, group: 'squad', allow: PERM.ENTER | PERM.SPEAK | PERM.WHISPER | PERM.TEXT_MESSAGE, deny: 0 },
      { apply_here: true, apply_subs: false, userid: 42, group: '', allow: PERM.MOVE, deny: 0 },
    ],
    groups: [],
  });
  s1.acl.set(6, {
    inherit_acls: true,
    acls: [
      // Same bit allowed and denied ("Both"), plus an unknown bit 0x4000000 that must survive.
      { apply_here: true, apply_subs: true, userid: -1, group: '!squad', allow: PERM.SPEAK | 0x4000000, deny: PERM.SPEAK },
      { apply_here: false, apply_subs: false, userid: -1, group: 'all', allow: 0, deny: 0 }, // applies nowhere
    ],
    groups: [{ name: 'raidlead', inherit: false, inheritable: false, add: [42, 17], remove: [] }],
  });
  // Channel password convention (B.5): #token allow 0x38C + @all deny 0x38C, here and subs.
  s1.acl.set(14, {
    inherit_acls: true,
    acls: [
      { apply_here: true, apply_subs: true, userid: -1, group: '#s3cret', allow: CHANNEL_PASSWORD_MASK, deny: 0 },
      { apply_here: true, apply_subs: true, userid: -1, group: 'all', allow: 0, deny: CHANNEL_PASSWORD_MASK },
    ],
    groups: [],
  });

  // Registrations: SuperUser, the owner, the online registered users, and filler to 1,284.
  /** @param {ServerRec} s @param {number} uid @param {string} name @param {Partial<RegistrationRec>} [extra] */
  const register = (s, uid, name, extra = {}) => {
    s.registrations.set(uid, {
      uid,
      name,
      email: '',
      comment: '',
      cert_hash: uid === 0 ? '' : hexDigest('cert:' + s.sid + ':' + name, 40),
      last_active: now - r.int(0, 90 * 86400),
      has_avatar: false,
      ...extra,
    });
    s.nextUid = Math.max(s.nextUid, uid + 1);
  };
  register(s1, 0, 'SuperUser', { last_active: now - 40 * 86400 });
  register(s1, 1, 'ben', { email: 'ben@example.com', comment: '<p>Server admin. <b>Ping me</b> for access.</p>', has_avatar: true, last_active: now - 3600 });
  register(s1, 17, 'frank', { email: 'frank@example.com' });
  register(s1, 23, 'heidi', { comment: 'Moderator' });
  register(s1, 42, 'alice', { email: 'alice@example.com', comment: '<p>Hi, I am <i>alice</i>.</p>', has_avatar: true });
  register(s1, 43, 'carol', { has_avatar: true });
  register(s1, 44, 'grace');
  register(s1, 45, 'olivia', { email: 'olivia@example.org' });
  register(s1, 46, 'Ångström');
  register(s1, 47, 'DJ_Tonic', { comment: 'Taking requests in <b>Music</b>' });
  register(s1, 101, 'ivan');
  register(s1, 102, 'judy');
  register(s1, 103, 'victor', { last_active: null, last_active_raw: '0000-00-00 00:00:00' });
  let uid = 200;
  while (s1.registrations.size < 1284) {
    const name = `${r.pick(ADJ)}_${r.pick(NOUN)}${r.int(1, 999)}`;
    if ([...s1.registrations.values()].some((x) => x.name === name)) continue;
    register(s1, uid++, name, r.chance(0.3) ? { email: `${name}@example.net` } : {});
  }

  // Online users, ~30. Channel weights put people in a few places and leave some empty.
  const placement = [1, 1, 1, 1, 1, 1, 3, 3, 3, 4, 4, 5, 5, 6, 7, 7, 9, 9, 9, 10, 11, 13, 13, 13, 15, 2, 1, 3, 9, 13];
  const regByName = new Map([...s1.registrations.values()].map((x) => [x.name, x.uid]));
  FIRST.forEach((name, i) => {
    const session = world.nextSession++;
    const [os, osv] = OSES[i % OSES.length];
    const userid = regByName.get(name) ?? -1;
    const v6 = i % 7 === 3;
    s1.users.set(session, {
      session,
      userid,
      name,
      channel: placement[i % placement.length],
      mute: i === 8,
      deaf: i === 14,
      suppress: i === 20 || i === 13,
      self_mute: i % 5 === 1 || i === 14,
      self_deaf: i % 9 === 4,
      priority_speaker: name === 'DJ_Tonic' || name === 'carol',
      recording: name === 'peggy',
      connected_at: now - r.int(60, 6 * 3600),
      address: v6 ? `2001:db8:${(i * 37).toString(16)}::${(i + 10).toString(16)}` : `203.0.113.${10 + i * 3}`,
      release: i % 6 === 5 ? '1.4.287' : '1.5.735',
      version: i % 6 === 5 ? '1.4.287' : '1.5.735',
      os,
      os_version: osv,
      tcp_only: i % 11 === 7,
      comment: userid >= 0 ? (/** @type {RegistrationRec} */ (s1.registrations.get(userid)).comment) : (i % 8 === 2 ? `<p>${name}'s comment</p>` : ''),
      cert: i % 10 === 9 ? null : { sha1: hexDigest('cert:1:' + name, 40), subject: `CN=${name}`, issuer: `CN=${name}`, self_signed: true, not_after: now + 365 * 86400 * 15 },
      idle_since: now - r.int(0, 1200),
    });
  });

  // Bans: IPv4 /24 permanent, cert-only, IPv6 /48, expired /32 + cert, short /32.
  s1.bans = [
    { address: '203.0.113.0/24', name: 'spammer', hash: '', reason: 'spam bots', start: now - 20 * 86400, duration: 0 },
    { address: null, name: 'troll', hash: hexDigest('troll', 40), reason: 'harassment', start: now - 3 * 86400, duration: 7 * 86400 },
    { address: '2001:db8:dead::/48', name: '', hash: '', reason: 'abuse from range', start: now - 2 * 86400, duration: 30 * 86400 },
    { address: '198.51.100.23/32', name: 'griefer', hash: hexDigest('griefer', 40), reason: 'griefing', start: now - 3 * 86400, duration: 86400 },
    { address: '192.0.2.77/32', name: 'flooder', hash: '', reason: 'flooding', start: now - 600, duration: 3600 },
  ];

  s1.cert = {
    source: 'server',
    subject: 'CN=mumble.example.com',
    issuer: "CN=R11, O=Let's Encrypt, C=US",
    not_before: now - 50 * 86400,
    not_after: now + 40 * 86400,
    sans: ['mumble.example.com'],
    sha256: hexDigest('s1cert256', 64),
    sha1: hexDigest('s1cert1', 40),
    pending_restart: false,
  };

  // 200 log lines over the last ~2 days.
  const userNames = [...s1.users.values()];
  let ts = now - 2 * 86400;
  for (let i = 0; i < 200; i++) {
    ts += r.int(60, 1500);
    if (ts > now - 30) ts = now - 30;
    const u = r.pick(userNames);
    s1.log.push({ ts, raw: makeLogLine(r, u, s1, i) });
  }

  // ------------------------------------------------------------ server 2 (stopped)
  const s2 = emptyServer(2, { registername: 'Test', users: '50', boot: 'false' });
  addChannel(s2, 0, -1, 'Root', 0);
  addChannel(s2, 1, 0, 'Lobby', 0);
  addChannel(s2, 2, 0, 'Dev', 10);
  addChannel(s2, 3, 2, 'Testing', 0);
  s2.acl.set(0, {
    inherit_acls: true,
    acls: [{ apply_here: true, apply_subs: true, userid: -1, group: 'admin', allow: ADMIN_BITS, deny: 0 }],
    groups: [{ name: 'admin', inherit: true, inheritable: true, add: [1], remove: [] }],
  });
  register(s2, 0, 'SuperUser', { last_active: null });
  register(s2, 1, 'ben', { email: 'ben@example.com' });
  register(s2, 2, 'tester1');
  register(s2, 3, 'tester2');
  s2.cert = {
    source: 'default',
    subject: 'CN=Murmur Autogenerated Certificate v2',
    issuer: 'CN=Murmur Autogenerated Certificate v2',
    not_before: now - 400 * 86400,
    not_after: now + 19 * 365 * 86400,
    sans: [],
    sha256: hexDigest('defcert256', 64),
    sha1: hexDigest('defcert1', 40),
    pending_restart: false,
  };
  s2.log.push({ ts: now - 5 * 86400, raw: 'Server listening on 0.0.0.0:64739' });
  s2.log.push({ ts: now - 5 * 86400 + 3600, raw: 'Stopped' });

  world.servers.set(1, s1);
  world.servers.set(2, s2);
  return world;
}
