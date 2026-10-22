// @ts-check
/**
 * Mock murmur log: line generation, D.8.3 classification and the GET /log query.
 *
 * Cursor semantics (the mock's reading of D.8; see the F0a report):
 *   - `cursor`/`next` is opaque: base64 of {t: total_at_first_query, o: offset_from_newest}.
 *     If the log grew by d since, the offset is shifted by d so pages do not shift.
 *   - `head` (first pages and follow responses; null on older pages) is the cursor of the
 *     newest entry, {t: total, o: 0}. `after=<head>` returns only entries newer than it,
 *     newest first, with a fresh `head`; `exhausted: false` means more than `limit` are
 *     newer. This matches the real backend (src/api/log.rs).
 *   - `kinds=` keeps only the listed kinds (like the backend's include filter).
 */

/** Murmur's actor prefix: "<session:name(userid)> text". */
const ACTOR_RE = /^<(\d+):(.*?)\((-?\d+)\)> (.*)$/s;

/** @type {[import('../lib/types.js').LogKind, RegExp][]} */
const KINDS = [
  ['connect', /^(New connection: |Connection closed: |Timeout|Disconnecting ghost)/],
  ['auth', /^(Authenticated|Strong certificate for )/],
  ['version', /^Client version /],
  ['crypt', /^(Requesting crypt-nonce resync|Requested crypt-nonce resync)/],
  ['codec', /^CELT codec switch/],
  ['speak', /^Changed speak-state of /],
  ['channel', /^(Added channel |Moved channel |Renamed channel |Removed channel )/],
  ['move', /^Moved /],
  ['listen', /(is now listening to|is no longer listening to)/],
  ['denied', / not allowed to /],
  ['ban', /^(Kicked |Kickbanned |Ignoring connection: |Certificate hash is banned|New ban:|Removed ban:|Updated banlist|Rejected connection from )/],
  ['acl', /^(Updating ACL in channel |Updated ACL in channel |Group )/],
  ['registration', /^(Unregistered user |Renamed user )/],
  ['server', /^(Server listening on|Stopped|Starting voice thread|Ending voice thread|Binding to address|Registering zeroconf|Unregistering zeroconf|Failed to |SSL Error)/],
];

/**
 * @param {string} text  log text with the actor prefix removed
 * @returns {import('../lib/types.js').LogKind}
 */
export function classify(text) {
  for (const [kind, re] of KINDS) if (re.test(text)) return kind;
  return 'other';
}

/**
 * @param {{ts: number, raw: string}} line
 * @returns {import('../lib/types.js').LogEntry}
 */
export function toEntry(line) {
  const m = ACTOR_RE.exec(line.raw);
  const actor = m ? { session: Number(m[1]), name: m[2], userid: Number(m[3]) } : null;
  const text = m ? m[4] : line.raw;
  return { ts: line.ts, text, raw: line.raw, actor, kind: classify(text) };
}

/** @param {{session: number, name: string, userid: number}} u */
export function actorPrefix(u) {
  return `<${u.session}:${u.name}(${u.userid})> `;
}

/**
 * One plausible murmur log line about user `u`.
 * @param {ReturnType<import('./util.js').prng>} r
 * @param {{session: number, name: string, userid: number, address: string, channel: number}} u
 * @param {{channels: Map<number, {name: string}>}} s
 * @param {number} i
 */
export function makeLogLine(r, u, s, i) {
  const p = actorPrefix(u);
  const chans = [...s.channels.values()];
  const ch = r.pick(chans).name;
  const other = r.pick(['bob', 'troll', 'carol', 'zoe']);
  const templates = [
    () => `${p}New connection: ${u.address}:${r.int(30000, 65000)}`,
    () => `${p}Connection closed: The remote host closed the connection [1]`,
    () => `${p}Authenticated`,
    () => `${p}Client version 1.5.735 (Linux: 6.8.0)`,
    () => `${p}Strong certificate for ${u.name} <${u.name}@example.com> (signed by Let's Encrypt)`,
    () => `${p}Requesting crypt-nonce resync`,
    () => `${p}Moved ${u.name}:${u.session}(${u.userid}) to ${ch}[${r.int(1, 16)}:0]`,
    () => `${p}Changed speak-state of ${u.name}:${u.session}(${u.userid}) (0 0 1 0 0 0)`,
    () => `${p}${u.name} is now listening to ${ch}`,
    () => `${p}${u.name} not allowed to enter Raid`,
    () => `${p}Kicked ${other}:${r.int(20, 99)}(-1) for "spam"`,
    () => `${p}Added channel ${ch} under Root`,
    () => `${p}Updated ACL in channel ${ch}[${r.int(1, 16)}]`,
    () => `Server listening on 0.0.0.0:64738`,
    () => `Rejected connection from 203.0.113.${r.int(1, 254)}:${r.int(30000, 65000)}: Invalid server password`,
    () => `${p}Timeout`,
    () => `CELT codec switch 8000000b 0 (prefer 8000000b) (Opus 1)`,
    () => `${p}Renamed user ${other} to ${other}2`,
    () => `Some unrecognised line #${i}`,
  ];
  return r.pick(templates)();
}

/** @param {string} s */
function decodeCursor(s) {
  try {
    const v = JSON.parse(atob(s));
    if (typeof v.t === 'number' && typeof v.o === 'number') return v;
  } catch {
    /* fall through */
  }
  return null;
}

/** @param {{t: number, o: number}} c */
function encodeCursor(c) {
  return btoa(JSON.stringify(c));
}

const SCAN_CHUNK = 500;
const SCAN_MAX = 10_000;

/**
 * GET /servers/:sid/log
 * @param {{ts: number, raw: string}[]} log  oldest first
 * @param {URLSearchParams} q
 * @returns {import('../lib/types.js').LogPage}
 */
export function queryLog(log, q) {
  const total = log.length;
  const limit = Math.max(1, Math.min(1000, Number(q.get('limit')) || 200));
  const needle = (q.get('q') || '').toLowerCase();
  const exclude = new Set((q.get('exclude') || '').split(',').filter(Boolean));
  const include = new Set((q.get('kinds') || '').split(',').filter(Boolean));
  /** @param {import('../lib/types.js').LogEntry} e */
  const keep = (e) => !exclude.has(e.kind) && (!include.size || include.has(e.kind)) &&
    (!needle || e.text.toLowerCase().includes(needle) || e.raw.toLowerCase().includes(needle));
  const head = encodeCursor({ t: total, o: 0 });

  const after = q.get('after');
  if (after) {
    const c = decodeCursor(after);
    const newer = c ? Math.max(0, Math.min(total, c.o + Math.max(0, total - c.t))) : 0;
    const fresh = log.slice(total - newer).reverse().map(toEntry);
    /** @type {import('../lib/types.js').LogEntry[]} */
    const entries = [];
    let scanned = 0;
    for (const e of fresh) {
      if (entries.length >= limit) break;
      scanned++;
      if (keep(e)) entries.push(e);
    }
    return { total, entries, next: null, head, scanned, exhausted: scanned >= fresh.length };
  }

  let offset = 0;
  const cur = q.get('cursor');
  if (cur) {
    const c = decodeCursor(cur);
    if (c) offset = c.o + (total - c.t);
  }
  /** @type {import('../lib/types.js').LogEntry[]} */
  const entries = [];
  let scanned = 0;
  let pos = offset; // offset from newest
  while (entries.length < limit && pos < total && scanned < SCAN_MAX) {
    const chunkEnd = Math.min(total, pos + SCAN_CHUNK);
    for (; pos < chunkEnd && entries.length < limit; pos++) {
      const e = toEntry(log[total - 1 - pos]);
      scanned++;
      if (keep(e)) entries.push(e);
    }
  }
  const exhausted = pos >= total;
  return { total, entries, next: exhausted ? null : encodeCursor({ t: total, o: pos }), head: cur ? null : head, scanned, exhausted };
}
