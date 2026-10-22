// @ts-check
/**
 * Pure formatting helpers. No DOM, no state. All times are unix seconds (D.1).
 */

/** Current unix time in whole seconds. */
export function nowSecs() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Compact duration: "45s", "3m 10s", "1h 12m", "2d 4h". Negative input is clamped to 0.
 * @param {number} secs
 */
export function formatDuration(secs) {
  let s = Math.max(0, Math.floor(secs || 0));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/**
 * Duration from a unix timestamp until now (online duration from connected_at).
 * @param {number} since
 * @param {number} [now]
 */
export function formatSince(since, now = nowSecs()) {
  return formatDuration(now - since);
}

/** @param {number} unix */
function toDate(unix) {
  return new Date(unix * 1000);
}

/** Local time "14:02:11". @param {number} unix */
export function formatTime(unix) {
  return toDate(unix).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** Local time without seconds, "14:02". @param {number} unix */
export function formatTimeShort(unix) {
  return toDate(unix).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** Local date "2026-10-20" (ISO order, unambiguous). @param {number} unix */
export function formatDate(unix) {
  const d = toDate(unix);
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local "2026-10-20 21:14". @param {number} unix */
export function formatDateTime(unix) {
  return `${formatDate(unix)} ${formatTimeShort(unix)}`;
}

/**
 * Full absolute timestamp for a title/tooltip: "2026-10-20 21:14:03 (UTC+02:00)".
 * @param {number} unix
 */
export function formatAbsolute(unix) {
  const d = toDate(unix);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  const tz = `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  return `${formatDate(unix)} ${formatTime(unix)} (${tz})`;
}

/**
 * Smart timestamp for lists: time only if today, otherwise date and time.
 * @param {number} unix
 * @param {number} [now]
 */
export function formatWhen(unix, now = nowSecs()) {
  return formatDate(unix) === formatDate(now) ? formatTime(unix) : formatDateTime(unix);
}

/**
 * Relative time: "just now", "3 min ago", "2h ago", "in 2d 4h", "5d ago".
 * @param {number} unix
 * @param {number} [now]
 */
export function formatRelative(unix, now = nowSecs()) {
  const diff = unix - now;
  const a = Math.abs(diff);
  if (a < 10) return 'just now';
  let txt;
  if (a < 60) txt = `${a}s`;
  else if (a < 3600) txt = `${Math.floor(a / 60)} min`;
  else txt = formatDuration(a);
  return diff > 0 ? `in ${txt}` : `${txt} ago`;
}

/**
 * Bytes per second, SI units as the spec mockups show: "41 kB/s".
 * @param {number} n
 */
export function formatBytesPerSec(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} B/s`;
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)} kB/s`;
  return `${(n / 1e6).toFixed(1)} MB/s`;
}

/** Integer with grouping: "1,284". @param {number} n */
export function formatCount(n) {
  return Number(n).toLocaleString('en-US');
}

/** Milliseconds with one decimal: "23.1 ms". @param {number} ms */
export function formatMs(ms) {
  return Number.isFinite(ms) ? `${ms.toFixed(1)} ms` : '—';
}

const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,3}))?$/i;

/**
 * Display an address: IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is shown as dotted IPv4. A CIDR
 * suffix on a mapped address is converted to IPv4 terms (/120 -> /24). The backend already
 * does this (D.1); this is a defensive second pass.
 * @param {string|null|undefined} addr
 */
export function formatAddress(addr) {
  if (!addr) return '';
  const m = MAPPED_V4.exec(addr);
  if (!m) return addr;
  if (m[2] === undefined) return m[1];
  const bits = Number(m[2]);
  return bits >= 96 ? `${m[1]}/${bits - 96}` : addr;
}

/**
 * Shorten a hex hash for display: "ab12…ef". Hashes of 12 chars or less are returned as-is.
 * @param {string|null|undefined} hash
 * @param {number} [head]
 * @param {number} [tail]
 */
export function shortHash(hash, head = 4, tail = 2) {
  if (!hash) return '';
  if (hash.length <= head + tail + 6) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}

/**
 * Colon-separated hex for fingerprints: "4f:a1:…".
 * @param {string} hex
 */
export function colonHex(hex) {
  return (hex || '').replace(/[^0-9a-f]/gi, '').replace(/(..)(?=.)/g, '$1:');
}

/**
 * Plural helper: plural(1, 'user') -> "1 user", plural(3, 'user') -> "3 users".
 * @param {number} n
 * @param {string} one
 * @param {string} [many]
 */
export function plural(n, one, many = one + 's') {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}
