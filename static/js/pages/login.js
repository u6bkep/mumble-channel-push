// @ts-check
/**
 * Sign-in chooser (/login, public, rendered without the app shell).
 *
 * Offers "Sign in with Authentik" -> /auth/login?next=<next>. On mount it probes
 * /auth/login with redirect: 'manual': a redirect means OIDC is configured, a
 * 501 means it is not, and then the page says so instead of offering a dead
 * button. It also probes /api/v1/me so an already signed-in browser gets a
 * "Continue" link. There is no local password login yet.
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

/** @param {{query: URLSearchParams}} props */
export default function LoginPage({ query }) {
  const next = safeNext(query.get('next'));
  const loginHref = '/auth/login' + (next === '/' ? '' : '?next=' + encodeURIComponent(next));
  const [oidc, setOidc] = useState(/** @type {'checking'|'ok'|'off'|'error'} */ ('checking'));
  const [offText, setOffText] = useState('');
  const [me, setMe] = useState(/** @type {import('../lib/types.js').Me|null} */ (null));

  useEffect(() => {
    document.title = 'Sign in · Mumble';
    let cancelled = false;
    fetch(loginHref, { redirect: 'manual', credentials: 'same-origin' }).then(
      async (r) => {
        if (cancelled) return;
        if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) setOidc('ok');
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
  }, [loginHref]);

  return html`<main id="main" class="st-login">
    <div class="st-login-card">
      <h1>Mumble admin</h1>
      ${me
        ? html`<p>You are signed in as <strong>${me.principal.name}</strong> (${me.role}).</p>
            <${Button} variant="primary" href=${next}>Continue</${Button}>`
        : html`<p class="muted">Sign in to see who is online and manage the servers.</p>`}
      ${oidc === 'off'
        ? html`<div class="error-state state-card is-compact" role="alert">
            <p class="state-title">Sign-in is not configured</p>
            <div class="state-body">This panel has no OIDC provider set up${offText ? html` (the server says: “${offText}”)` : ''}.
              The operator needs to set <code>CVP_AUTHENTIK_URL</code> and the <code>CVP_OIDC_*</code> settings.
              Kiosk links (built under Settings) still work without it.</div>
          </div>`
        : !me
          ? html`<${Button} variant="primary" href=${loginHref}>Sign in with Authentik</${Button}>`
          : null}
      ${oidc === 'error' && !me
        ? html`<p class="st-note">Could not check the sign-in service; the button may still work.</p>`
        : null}
    </div>
  </main>`;
}
