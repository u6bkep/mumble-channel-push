// @ts-check
/**
 * REST client for /api/v1 (D.1).
 *
 *   const { data, etag } = await api.get('/servers');
 *   await api.put(`/servers/${sid}/bans/${id}`, { body, ifMatch: etag });
 *
 * Paths are relative to API_BASE. Every call resolves to {data, etag} (data is null for
 * 204) or throws ApiError. 401 redirects to the login flow before throwing.
 * Mutations carry `X-Requested-With: mpa` (the CSRF check in D.1).
 */

export const API_BASE = '/api/v1';

/** @typedef {import('./types.js').ErrorCode} ErrorCode */

export class ApiError extends Error {
  /**
   * @param {number} status  HTTP status, 0 for a network failure or abort
   * @param {ErrorCode|string} code
   * @param {string} message
   * @param {Object<string, any>} [details]
   */
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details || {};
  }

  /** Field errors for 422 invalid_input: {field: message}. */
  get fields() {
    return /** @type {Object<string,string>} */ (this.details.fields || {});
  }
}

let redirecting = false;

/**
 * Send the browser to the BFF login, coming back to the current URL afterwards.
 * Idempotent: concurrent 401s redirect once.
 */
export function redirectToLogin() {
  if (redirecting) return;
  redirecting = true;
  const next = location.pathname + location.search;
  location.assign('/auth/login?next=' + encodeURIComponent(next));
}

/**
 * Fallback error code when a response carries no usable error body.
 * @param {number} status
 */
function statusCode(status) {
  /** @type {Object<number, string>} */
  const m = { 400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 412: 'stale', 428: 'precondition_required', 422: 'invalid_input', 502: 'ice_error', 503: 'daemon_unavailable', 504: 'ice_timeout' };
  return m[status] || 'unknown';
}

/**
 * @typedef {Object} RequestOptions
 * @property {any} [body]                     JSON-encoded unless it is FormData/Blob/string
 * @property {string} [ifMatch]               sets If-Match; pass '*' to force
 * @property {AbortSignal} [signal]
 * @property {Object<string, string|number|boolean|null|undefined|Array<string|number>>} [query]
 *   appended as a query string; null/undefined values are skipped, arrays are comma-joined
 * @property {Object<string, string>} [headers]
 * @property {boolean} [noLoginRedirect]      do not redirect on 401 (used by the events probe)
 */

/**
 * @param {string} path
 * @param {RequestOptions['query']} [query]
 */
export function apiUrl(path, query) {
  let url = API_BASE + (path.startsWith('/') ? path : '/' + path);
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }
  return url;
}

/**
 * @param {string} method
 * @param {string} path
 * @param {RequestOptions} [opts]
 * @returns {Promise<{data: any, etag: string|null, status: number}>}
 */
export async function request(method, path, opts = {}) {
  const headers = new Headers({ Accept: 'application/json', 'X-Requested-With': 'mpa' });
  let body;
  if (opts.body !== undefined) {
    const b = opts.body;
    if (typeof FormData !== 'undefined' && b instanceof FormData) body = b;
    else if (typeof Blob !== 'undefined' && b instanceof Blob) body = b;
    else {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(b);
    }
  }
  if (opts.ifMatch) headers.set('If-Match', opts.ifMatch);
  for (const [k, v] of Object.entries(opts.headers || {})) headers.set(k, v);

  let res;
  try {
    res = await fetch(apiUrl(path, opts.query), {
      method,
      headers,
      body,
      signal: opts.signal,
      credentials: 'same-origin',
    });
  } catch (e) {
    const err = /** @type {any} */ (e);
    if (err && err.name === 'AbortError') throw new ApiError(0, 'aborted', 'Request aborted');
    throw new ApiError(0, 'network', 'Network error: the panel backend is unreachable');
  }

  const etag = res.headers.get('ETag');
  if (res.status === 204 || res.status === 304) return { data: null, etag, status: res.status };

  const type = res.headers.get('Content-Type') || '';
  let data = null;
  if (type.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else if (res.ok) {
    data = await res.blob();
  }

  if (res.ok) {
    // Whole-document resources also carry `etag` in the body (D.1); prefer the header.
    return { data, etag: etag || (data && typeof data.etag === 'string' ? data.etag : null), status: res.status };
  }

  const e = data && data.error;
  const err = new ApiError(
    res.status,
    (e && e.code) || statusCode(res.status),
    (e && e.message) || `${res.status} ${res.statusText || 'error'}`,
    (e && e.details) || {},
  );
  if (res.status === 401 && !opts.noLoginRedirect) redirectToLogin();
  throw err;
}

export const api = {
  /** @param {string} path @param {RequestOptions} [o] */
  get: (path, o) => request('GET', path, o),
  /** @param {string} path @param {RequestOptions} [o] */
  post: (path, o) => request('POST', path, o),
  /** @param {string} path @param {RequestOptions} [o] */
  put: (path, o) => request('PUT', path, o),
  /** @param {string} path @param {RequestOptions} [o] */
  patch: (path, o) => request('PATCH', path, o),
  /** @param {string} path @param {RequestOptions} [o] */
  del: (path, o) => request('DELETE', path, o),
};

export default api;
