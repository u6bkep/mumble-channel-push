// @ts-check
/**
 * Scripted activity for the mock: every 2-4 s one change on a running server (connect,
 * disconnect, move, self-mute/deaf toggle, occasionally a server mute, priority or recording
 * toggle), each producing the D.9 event and a log line. Every 60 s the stream drops.
 * The user count stays between 24 and 36.
 */

import { prng, nowSecs, hexDigest } from './util.js';
import { actorPrefix } from './log.js';

const NEW_NAMES = ['quinn', 'remy', 'sasha', 'toby', 'uma', 'vera', 'wade', 'xavi', 'yara', 'zed', 'Björn', 'Chloé', 'kenji', 'lars', 'mona'];

/**
 * @param {import('./fixtures.js').World} world
 * @param {ReturnType<typeof import('./backend.js').createBackend>} backend
 * @param {import('./stream.js').Hub} hub
 * @param {{dropEveryMs?: number, minDelayMs?: number, maxDelayMs?: number}} [opts]
 */
export function startEmitter(world, backend, hub, { dropEveryMs = 60_000, minDelayMs = 2000, maxDelayMs = 4000 } = {}) {
  const r = prng(0xc0ffee);
  let paused = false;
  /** @type {any} */
  let stepTimer = null;
  let nameIdx = 0;

  function running() {
    return [...world.servers.values()].filter((s) => s.running && s.channels.size > 0);
  }

  /** One scripted change. Returns a description (for the console / tests). */
  function step() {
    if (!world.daemon.ice_connected) return 'daemon down';
    const servers = running();
    if (!servers.length) return 'no running server';
    const s = r.pick(servers);
    const users = [...s.users.values()];
    const channels = [...s.channels.keys()];
    const roll = r.next();

    if ((roll < 0.18 && users.length < 36) || users.length < 24) {
      const name = NEW_NAMES[nameIdx++ % NEW_NAMES.length] + (nameIdx > NEW_NAMES.length ? String(nameIdx) : '');
      const session = world.nextSession++;
      const reg = [...s.registrations.values()].find((x) => x.name === name);
      /** @type {import('./fixtures.js').UserRec} */
      const u = {
        session, userid: reg ? reg.uid : -1, name, channel: Number(backend.conf(s, 'defaultchannel')) || 0,
        mute: false, deaf: false, suppress: false, self_mute: r.chance(0.3), self_deaf: false,
        priority_speaker: false, recording: false, connected_at: nowSecs(),
        address: `198.51.100.${r.int(2, 250)}`, release: '1.5.735', version: '1.5.735', os: 'Linux', os_version: '6.8',
        tcp_only: false, comment: '', cert: r.chance(0.8) ? { sha1: hexDigest('c' + name, 40), subject: `CN=${name}`, issuer: `CN=${name}`, self_signed: true, not_after: nowSecs() + 10 * 365 * 86400 } : null,
        idle_since: nowSecs(),
      };
      if (!s.channels.has(u.channel)) u.channel = 0;
      s.users.set(session, u);
      backend.log(s, `${actorPrefix(u)}New connection: ${u.address}:${r.int(30000, 65000)}`);
      backend.log(s, `${actorPrefix(u)}Authenticated`);
      backend.emitUser(s, u, 'connected');
      return `connect ${name}`;
    }
    const u = r.pick(users);
    if (roll < 0.34 && users.length > 24) {
      s.users.delete(u.session);
      backend.log(s, `${actorPrefix(u)}Connection closed: The remote host closed the connection [1]`);
      backend.emitUserRemoved(s, u.session);
      return `disconnect ${u.name}`;
    }
    if (roll < 0.62) {
      const to = r.pick(channels.filter((c) => c !== u.channel));
      if (to === undefined) return 'no move target';
      u.channel = to;
      backend.log(s, `${actorPrefix(u)}Moved ${u.name}:${u.session}(${u.userid}) to ${s.channels.get(to)?.name}[${to}:0]`);
      backend.emitUser(s, u, 'state');
      return `move ${u.name} -> ${to}`;
    }
    if (roll < 0.8) {
      u.self_mute = !u.self_mute;
      if (!u.self_mute) u.self_deaf = false;
      backend.emitUser(s, u, 'state');
      return `self_mute ${u.name}=${u.self_mute}`;
    }
    if (roll < 0.9) {
      u.self_deaf = !u.self_deaf;
      if (u.self_deaf) u.self_mute = true;
      backend.emitUser(s, u, 'state');
      return `self_deaf ${u.name}=${u.self_deaf}`;
    }
    if (roll < 0.95) {
      u.mute = !u.mute;
      if (!u.mute) u.deaf = false;
      backend.emitUser(s, u, 'state');
      return `mute ${u.name}=${u.mute}`;
    }
    if (roll < 0.98) {
      u.priority_speaker = !u.priority_speaker;
      backend.emitUser(s, u, 'state');
      return `priority ${u.name}=${u.priority_speaker}`;
    }
    u.recording = !u.recording;
    backend.emitUser(s, u, 'state');
    return `recording ${u.name}=${u.recording}`;
  }

  function schedule() {
    clearTimeout(stepTimer);
    stepTimer = setTimeout(() => {
      if (!paused) step();
      schedule();
    }, r.int(minDelayMs, maxDelayMs));
  }
  schedule();

  const dropTimer = dropEveryMs > 0 ? setInterval(() => {
    if (!paused) hub.drop();
  }, dropEveryMs) : null;

  return {
    step,
    pause() { paused = true; },
    resume() { paused = false; },
    get paused() { return paused; },
    stop() {
      clearTimeout(stepTimer);
      if (dropTimer) clearInterval(dropTimer);
    },
  };
}
