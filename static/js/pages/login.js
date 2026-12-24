// @ts-check
/**
 * Sign-in chooser (/login, public, rendered without the app shell).
 *
 * Offers "Sign in with Authentik" -> /auth/login?next=<next>. On mount it asks
 * /auth/login?check=1 whether OIDC is configured (204) or not (501), and if not
 * the page says so instead of offering a dead button. It also probes /api/v1/me so an already signed-in browser gets a
 * "Continue" link. There is no local password login yet.
 *
 * A sign-in that fails at /auth/callback comes back here as ?error=<code>
 * (with ?next= preserved), so the reason is explained next to the button
 * that retries it.
 */

import { html, useState, useEffect } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { Button } from '../components/Button.js';
import { cssReady } from './keys.js';

void cssReady;

/**
 * Only same-site paths, never back to /login itself (mirrors the backend's sanitize_next).
 * @param {string|null} next
 */
export function safeNext(next) {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (next.length > 2048 || !/^[\x21-\x7e]+$/.test(next)) return '/';
  if (next === '/login' || next.startsWith('/login?') || next.startsWith('/auth/')) return '/';
  return next;
}

/**
 * Why a sign-in did not complete, keyed by the backend's LoginError codes.
 * `retry: false` means signing in again with the same account cannot help.
 * @type {Record<string, {title: string, body: string, retry?: boolean}>}
 */
const LOGIN_ERRORS = {
  denied: { title: 'Sign-in was declined', body: 'Authentik did not grant access. If you cancelled by mistake, sign in again.' },
  provider: { title: 'Authentik reported an error', body: 'The sign-in service could not complete the request. Try again; if it keeps happening, tell the operator.' },
  expired: { title: 'That sign-in attempt expired', body: 'It took too long or its link was already used. Sign in again.' },
  exchange: { title: 'Sign-in could not be completed', body: 'Authentik and this panel could not finish the sign-in. Try again; if it keeps happening, tell the operator.' },
  forbidden: {
    title: 'This account is not allowed here',
    body: 'You are signed in to Authentik, but your account is not in a group that may use this panel. Ask the operator for access, or sign out of Authentik and use a different account.',
    retry: false,
  },
  server: { title: 'Sign-in could not be saved', body: 'The panel could not store your session. Try again; if it keeps happening, tell the operator.' },
};

/** @param {{query: URLSearchParams}} props */
export default function LoginPage({ query }) {
  const next = safeNext(query.get('next'));
  const loginHref = '/auth/login' + (next === '/' ? '' : '?next=' + encodeURIComponent(next));
  const errorCode = query.get('error');
  const failure = errorCode ? (Object.hasOwn(LOGIN_ERRORS, errorCode) ? LOGIN_ERRORS[errorCode] : LOGIN_ERRORS.exchange) : null;
  const [oidc, setOidc] = useState(/** @type {'checking'|'ok'|'off'|'error'} */ ('checking'));
  const [offText, setOffText] = useState('');
  const [me, setMe] = useState(/** @type {import('../lib/types.js').Me|null} */ (null));

  useEffect(() => {
    document.title = 'Sign in · Mumble';
    let cancelled = false;
    fetch('/auth/login?check=1', { credentials: 'same-origin' }).then(
      async (r) => {
        if (cancelled) return;
        if (r.status === 204) setOidc('ok');
        else if (r.status === 501) {
          setOffText(((await r.text().catch(() => '')) || '').trim());
          setOidc('off');
        } else setOidc('error');
      },
      () => !cancelled && setOidc('error'),
    );
    api.get('/me', { noLoginRedirect: true }).then(
      ({ data }) => !cancelled && setMe(data),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return html`<main id="main" class="st-login">
    <div class="st-login-card">
      <h1>Mumble admin</h1>
      ${me
        ? html`<p>You are signed in as <strong>${me.principal.name}</strong> (${me.role}).</p>
            <${Button} variant="primary" href=${next}>Continue</${Button}>`
        : failure
          ? html`<div class="error-state state-card is-compact" role="alert">
              <p class="state-title">${failure.title}</p>
              <div class="state-body">${failure.body}</div>
            </div>`
          : html`<p class="muted">Sign in to see who is online and manage the servers.</p>`}
      ${oidc === 'off'
        ? html`<div class="error-state state-card is-compact" role="alert">
            <p class="state-title">Sign-in is not configured</p>
            <div class="state-body">This panel has no OIDC provider set up${offText ? html` (the server says: “${offText}”)` : ''}.
              The operator needs to set <code>CVP_AUTHENTIK_URL</code> and the <code>CVP_OIDC_*</code> settings.
              Kiosk links (built under Settings) still work without it.</div>
          </div>`
        : !me
          ? html`<${Button} variant=${failure && failure.retry === false ? 'secondary' : 'primary'} href=${loginHref}>
              ${failure ? 'Try again with Authentik' : 'Sign in with Authentik'}
            </${Button}>`
          : null}
      ${oidc === 'error' && !me
        ? html`<p class="st-note">Could not check the sign-in service; the button may still work.</p>`
        : null}
    </div>
  </main>`;
}
