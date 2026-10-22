// @ts-check
/**
 * ErrorState (spec C.20, B "Error" convention): an inline card with a message
 * mapped from the API error code (D.1) and a Retry button.
 *
 *   <ErrorState error=${err} onRetry=${reload} retrying=${busy}>
 *     ${isAdmin && err.code === 'server_stopped' ? html`<Button ...>Start</Button>` : null}
 *   </ErrorState>
 *   <ErrorState title="Custom" message="Text" />
 *
 * `error` is an ApiError-like {status, code, message, details} or any Error.
 * Children are extra actions shown next to Retry. describeError(err) is
 * exported for toasts: it returns {title, message}.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

/** @type {Record<string, string>} */
const TITLES = {
  unauthenticated: 'Signed out',
  forbidden: 'Not permitted / not found',
  not_found: 'Not permitted / not found',
  csrf: 'Request blocked',
  server_stopped: 'This needs the server to be running',
  server_running: 'This needs the server to be stopped',
  stale: 'Changed elsewhere',
  precondition_required: 'Changed elsewhere',
  invalid_input: 'Invalid input',
  nesting_limit: 'Nesting limit reached',
  invalid_channel: 'Invalid channel',
  invalid_certificate: 'Invalid certificate',
  no_certificate: 'User has no certificate',
  server_failure: 'The server failed to start',
  ice_error: 'Mumble server error',
  daemon_unavailable: 'Mumble server unreachable',
  ice_timeout: 'Mumble server timed out',
  bad_request: 'Bad request',
  network: 'Network error',
};

/**
 * @param {any} err
 * @returns {{title: string, message: string}}
 */
export function describeError(err) {
  if (!err) return { title: 'Something went wrong', message: '' };
  let code = err.code;
  if (!code && typeof err.status === 'number') {
    code = { 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 412: 'stale', 503: 'daemon_unavailable', 504: 'ice_timeout' }[err.status];
  }
  if (!code && (err.name === 'TypeError' || err.status === 0)) code = 'network';
  const title = (code && TITLES[code]) || 'Something went wrong';
  let message = err.message || '';
  if (code === 'stale') message = message || 'Someone else changed this since it was loaded. Reload to see their version.';
  if (code === 'network') message = 'Could not reach the panel. Check the connection and retry.';
  if (message === title) message = '';
  return { title, message };
}

export function ErrorState({
  error = null, title = null, message = null, onRetry = undefined, retrying = false, compact = false,
  class: cls = '', children = null,
}) {
  const d = describeError(error);
  const t = title ?? d.title;
  const m = message ?? d.message;
  return html`<div class=${cx('state-card', 'error-state', compact && 'is-compact', cls)} role="alert">
    <div class="state-glyph" aria-hidden="true">⚠</div>
    <p class="state-title">${t}</p>
    ${m ? html`<div class="state-body">${m}</div>` : null}
    ${onRetry || children
      ? html`<div class="state-actions">
          ${onRetry
            ? html`<button type="button" class=${cx('btn', 'btn-secondary', retrying && 'is-busy')} disabled=${retrying}
                aria-busy=${retrying ? 'true' : undefined} onClick=${onRetry}>
                ${retrying ? html`<span class="spinner" aria-hidden="true"></span>` : null}<span class="btn-label">Retry</span></button>`
            : null}
          ${children}
        </div>`
      : null}
  </div>`;
}

export default ErrorState;
