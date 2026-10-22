// @ts-check
/**
 * Small helpers shared by the mock backend. Dev only; excluded from release embedding.
 */

/**
 * Deterministic PRNG (mulberry32) so fixtures are identical on every load.
 * @param {number} seed
 */
export function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** integer in [lo, hi] */
    int: (/** @type {number} */ lo, /** @type {number} */ hi) => lo + Math.floor(next() * (hi - lo + 1)),
    /** @template T @param {T[]} arr @returns {T} */
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    chance: (/** @type {number} */ p) => next() < p,
  };
}

/**
 * FNV-1a 32-bit over a string, as 8 hex chars. Used for etags and content ids.
 * @param {string} s
 */
export function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Pseudo hex digest of a given length (cert hashes etc.), deterministic in `s`.
 * @param {string} s
 * @param {number} len
 */
export function hexDigest(s, len) {
  let out = '';
  let i = 0;
  while (out.length < len) out += hash32(s + ':' + i++);
  return out.slice(0, len);
}

export function nowSecs() {
  return Math.floor(Date.now() / 1000);
}

/** @param {any} v */
export function clone(v) {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

/**
 * A mock HTTP result.
 * @typedef {Object} MockResult
 * @property {number} status
 * @property {any} [body]            JSON-encoded unless `blob` is set
 * @property {Blob} [blob]
 * @property {Object<string,string>} [headers]
 */

/**
 * @param {number} status
 * @param {any} [body]
 * @param {Object<string,string>} [headers]
 * @returns {MockResult}
 */
export function json(status, body, headers) {
  return { status, body, headers };
}

/** @returns {MockResult} */
export function noContent() {
  return { status: 204 };
}

/**
 * D.1 error body.
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Object<string, any>} [details]
 * @returns {MockResult}
 */
export function error(status, code, message, details = {}) {
  return { status, body: { error: { code, message, details } } };
}

/** @param {string} resource @param {string|number} id */
export function notFound(resource, id) {
  return error(404, 'not_found', `${resource[0].toUpperCase()}${resource.slice(1)} ${id} not found`, { resource });
}

/** @param {Object<string,string>} fields */
export function invalid(fields, message = 'Invalid input') {
  return error(422, 'invalid_input', message, { fields });
}

/** Thrown inside handlers to short-circuit with an error result. */
export class MockHttpError extends Error {
  /** @param {MockResult} result */
  constructor(result) {
    super(result.body?.error?.message || 'mock error');
    this.result = result;
  }
}

/** @param {MockResult} result @returns {never} */
export function fail(result) {
  throw new MockHttpError(result);
}

/** Random-looking password from crypto when available. @param {number} [n] */
export function genPassword(n = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(n);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
