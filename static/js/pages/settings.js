// @ts-check
/**
 * Settings (/settings, B.13): theme, Home display options, who is signed in and
 * sign-out, the principal's login sessions, and (admins) links to API keys and
 * Panel activity plus the kiosk link builder.
 *
 * API (D.3): GET /sessions, DELETE /sessions/:id|others ([S]: browser sessions
 * only; 403 for dev and bearer principals, which hides the section with a note),
 * POST /auth/logout. Kiosk links need a read key's secret: see keys.js.
 */

import { html, useState, useEffect } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { getPref, setPref, getThemePref, setThemePref, getThemeOverride } from '../lib/prefs.js';
import { formatAbsolute, formatDate, formatRelative, formatDateTime, nowSecs } from '../lib/format.js';
import { Button } from '../components/Button.js';
import { Badge } from '../components/Badge.js';
import { Segmented } from '../components/Segmented.js';
import { Switch } from '../components/Switch.js';
import { Select } from '../components/Select.js';
import { TextInput } from '../components/TextInput.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { confirm } from '../components/ConfirmDialog.js';
import { toast } from '../components/Toast.js';
import {
  CopyBox, KioskOptions, defaultKioskOpts, kioskUrl, kioskTargetPath, kioskOptsValid, choicesInScope,
  useServerChoices, useKeys, originOf, isBrowserPrincipal, formatScope,
} from './keys.js';

/** @typedef {import('../lib/types.js').Me} Me */
/** @typedef {import('../lib/types.js').LoginSession} LoginSession */
/** @typedef {import('../lib/types.js').ApiKey} ApiKey */
/** @typedef {import('./keys.js').KioskOpts} KioskOpts */

// ---------------------------------------------------------------- sign out

/**
 * POST /auth/logout, then the sign-in page. The backend answers 204 or a
 * redirect; either way the cookie is gone, so the redirect is not followed.
 */
export async function signOut() {
  try {
    await fetch('/auth/logout', {
      method: 'POST',
      headers: { 'X-Requested-With': 'mpa' },
      credentials: 'same-origin',
      redirect: 'manual',
    });
  } catch {
    toast('Sign out failed: the panel is unreachable', { kind: 'error' });
    return;
  }
  location.assign('/login');
}

/** @param {Me} me */
function signInMethod(me) {
  const p = me.principal;
  switch (/** @type {string} */ (p.kind)) {
    case 'session':
      return p.sub && p.sub.startsWith('key:') ? 'Kiosk link (read API key)' : 'Authentik (browser session)';
    case 'api_key': return 'API key';
    case 'jwt': return 'Authentik bearer token';
    case 'dev': return 'Development mode (CVP_DEV_INSECURE_ADMIN)';
    default: return String(p.kind);
  }
}

// ---------------------------------------------------------------- user agents

/**
 * "Firefox 131 on Linux" from a raw User-Agent; non-browser strings are returned as-is.
 * @param {string} ua
 */
export function summarizeUserAgent(ua) {
  if (!ua) return 'Unknown device';
  if (!/Mozilla\/|AppleWebKit|Gecko\//.test(ua)) return ua.length > 60 ? ua.slice(0, 57) + '…' : ua;
  /** @type {[RegExp, string][]} */
  const browsers = [
    [/Edg(?:e|A|iOS)?\/(\d+)/, 'Edge'],
    [/OPR\/(\d+)/, 'Opera'],
    [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
    [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'],
    [/(?:Chrome|CriOS)\/(\d+)/, 'Chrome'],
    [/Version\/(\d+)[\d.]* (?:Mobile\/\S+ )?Safari/, 'Safari'],
  ];
  let browser = 'Browser';
  for (const [re, name] of browsers) {
    const m = re.exec(ua);
    if (m) {
      browser = `${name} ${m[1]}`;
      break;
    }
  }
  let os = '';
  if (/Android/.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux/.test(ua)) os = 'Linux';
  return os ? `${browser} on ${os}` : browser;
}

// ---------------------------------------------------------------- sections

const THEME_OPTIONS = [
  { value: 'auto', label: 'Auto', title: 'Follow the system light/dark setting' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'monochrome', label: 'Mono', title: 'Monochrome, for e-ink displays' },
];

function AppearanceSection() {
  const [theme, setTheme] = useState(getThemePref);
  const [override, setOverride] = useState(getThemeOverride);
  const [hideEmpty, setHideEmpty] = useState(() => getPref('home.hideEmpty', true) !== false);
  const [showDuration, setShowDuration] = useState(() => getPref('home.showDuration', false) === true);
  return html`<section class="st-section" aria-labelledby="st-appearance">
    <h2 id="st-appearance">Appearance</h2>
    <${Segmented} label="Theme" value=${theme} options=${THEME_OPTIONS}
      help=${override
        ? `This page was opened with ?theme=${override}; choosing a theme here replaces it.`
        : 'Saved in this browser. Mono is the monochrome theme for e-ink displays.'}
      onChange=${(v) => {
        setThemePref(v);
        setTheme(v);
        setOverride(null);
      }} />
    <${Switch} label="Home: hide empty channels" checked=${hideEmpty}
      onChange=${(v) => {
        setPref('home.hideEmpty', v);
        setHideEmpty(v);
      }} />
    <${Switch} label="Show online duration on Home" checked=${showDuration}
      onChange=${(v) => {
        setPref('home.showDuration', v);
        setShowDuration(v);
      }} />
  </section>`;
}

/** @param {{me: Me}} p */
function AccountSection({ me }) {
  const [busy, setBusy] = useState(false);
  const kind = /** @type {string} */ (me.principal.kind);
  const canSignOut = kind === 'session';
  return html`<section class="st-section" aria-labelledby="st-account">
    <h2 id="st-account">Signed in</h2>
    <dl class="st-kv">
      <dt>Name</dt><dd><strong>${me.principal.name}</strong></dd>
      <dt>Role</dt><dd><${Badge} kind=${me.role === 'admin' ? 'accent' : 'neutral'}>${me.role}</${Badge}></dd>
      <dt>Method</dt><dd>${signInMethod(me)}</dd>
      <dt>Servers</dt><dd>${formatScope(me.servers)}</dd>
      ${me.session_expires_at
        ? html`<dt>Session</dt><dd title=${formatAbsolute(me.session_expires_at)}>expires ${formatDate(me.session_expires_at)} (${formatRelative(me.session_expires_at)})</dd>`
        : null}
    </dl>
    ${canSignOut
      ? html`<div class="row"><${Button} variant="secondary" busy=${busy}
          onClick=${async () => {
            setBusy(true);
            await signOut();
            setBusy(false);
          }}>Sign out</${Button}></div>`
      : html`<p class="st-note">${kind === 'dev'
          ? 'Development mode treats every request as an admin, so there is nothing to sign out of.'
          : 'This browser authenticates with a bearer token, not a session cookie, so there is nothing to sign out of here.'}</p>`}
  </section>`;
}

/** @param {{s: LoginSession, now: number, onSignOut: (s: LoginSession) => void, busy: boolean}} p */
function SessionRow({ s, now, onSignOut, busy }) {
  /** expires_at is sent by the backend but not (yet) in types.js LoginSession */
  const exp = /** @type {number|null|undefined} */ (/** @type {any} */ (s).expires_at);
  return html`<li class="st-item">
    <div class="st-item-main">
      <span class="st-item-title" title=${s.user_agent}>
        ${summarizeUserAgent(s.user_agent)}
        ${s.current ? html`<${Badge} kind="ok" icon="✓">this device</${Badge}>` : null}
      </span>
      <span class="st-item-meta">
        ${s.ip || 'unknown address'}
        <span title=${formatAbsolute(s.last_seen_at)}> · last seen ${formatRelative(s.last_seen_at, now)}</span>
        <span title=${formatAbsolute(s.created_at)}> · signed in ${formatDateTime(s.created_at)}</span>
        ${exp ? html`<span title=${formatAbsolute(exp)}> · expires ${formatDate(exp)}</span>` : null}
      </span>
    </div>
    <div class="st-item-actions">
      <${Button} variant=${s.current ? 'secondary' : 'danger'} busy=${busy} onClick=${() => onSignOut(s)}
        aria-label=${s.current ? 'Sign out this device' : `Sign out ${summarizeUserAgent(s.user_agent)} (${s.ip})`}>Sign out</${Button}>
    </div>
  </li>`;
}

function SessionsSection() {
  const [st, setSt] = useState(/** @type {{sessions: LoginSession[]|null, error: any, loading: boolean}} */ ({ sessions: null, error: null, loading: true }));
  const [busy, setBusy] = useState(/** @type {string|null} */ (null));
  const load = async () => {
    setSt((s) => ({ ...s, loading: true, error: null }));
    try {
      const { data } = await api.get('/sessions');
      setSt({ sessions: data.sessions || [], error: null, loading: false });
    } catch (e) {
      setSt({ sessions: null, error: e, loading: false });
    }
  };
  useEffect(() => {
    load();
  }, []);

  const signOutOne = async (/** @type {LoginSession} */ s) => {
    const name = summarizeUserAgent(s.user_agent);
    const ok = await confirm(s.current
      ? { title: 'Sign out of this device?', body: 'You will need to sign in again to use the panel here.', confirmLabel: 'Sign out', danger: true }
      : { title: `Sign out ${name}?`, body: `The session from ${s.ip || 'an unknown address'} ends immediately; that browser will have to sign in again.`, confirmLabel: 'Sign out', danger: true });
    if (!ok) return;
    if (s.current) {
      setBusy(s.id);
      await signOut();
      setBusy(null);
      return;
    }
    setBusy(s.id);
    try {
      await api.del(`/sessions/${encodeURIComponent(s.id)}`);
      setSt((x) => ({ ...x, sessions: (x.sessions || []).filter((y) => y.id !== s.id) }));
      toast(`Signed out ${name}`, { kind: 'success' });
    } catch (e) {
      const d = describeError(e);
      toast(`Sign out failed: ${d.message || d.title}`, { kind: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const signOutOthers = async () => {
    const n = (st.sessions || []).filter((s) => !s.current).length;
    const ok = await confirm({
      title: 'Sign out all other sessions?',
      body: `${n === 1 ? '1 other session ends' : `${n} other sessions end`} immediately. This device stays signed in.`,
      confirmLabel: 'Sign out others',
      danger: true,
    });
    if (!ok) return;
    setBusy('others');
    try {
      await api.del('/sessions/others');
      setSt((x) => ({ ...x, sessions: (x.sessions || []).filter((y) => y.current) }));
      toast('Signed out all other sessions', { kind: 'success' });
    } catch (e) {
      const d = describeError(e);
      toast(`Sign out failed: ${d.message || d.title}`, { kind: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const forbidden = st.error && st.error.status === 403;
  let body;
  if (st.loading && !st.sessions) body = html`<${Skeleton} variant="rows" rows=${2} label="Loading sessions" />`;
  else if (forbidden) {
    body = html`<p class="st-note">Sessions are listed only for browser sign-ins. This request was not made with a
      session cookie (development mode or a bearer token), so there are none to show.</p>`;
  } else if (st.error) body = html`<${ErrorState} compact error=${st.error} onRetry=${load} retrying=${st.loading} />`;
  else if (st.sessions) {
    const now = nowSecs();
    const sorted = [...st.sessions].sort((a, b) => (a.current === b.current ? b.last_seen_at - a.last_seen_at : a.current ? -1 : 1));
    const others = sorted.filter((s) => !s.current).length;
    body = html`
      ${sorted.length === 0 ? html`<p class="st-note">No sessions.</p>` : null}
      <ul class="st-list">
        ${sorted.map((s) => html`<${SessionRow} key=${s.id} s=${s} now=${now} onSignOut=${signOutOne} busy=${busy === s.id} />`)}
      </ul>
      ${others > 0
        ? html`<div class="row"><${Button} variant="danger" busy=${busy === 'others'} onClick=${signOutOthers}>Sign out all other sessions</${Button}></div>`
        : null}`;
  }
  return html`<section class="st-section" aria-labelledby="st-sessions">
    <div class="spread">
      <h2 id="st-sessions">Sessions</h2>
      ${st.sessions ? html`<${Button} variant="ghost" onClick=${load} busy=${st.loading} aria-label="Refresh sessions">↻</${Button}>` : null}
    </div>
    ${body}
  </section>`;
}

function AdminLinks() {
  return html`<section class="st-section" aria-labelledby="st-admin">
    <h2 id="st-admin">Administration</h2>
    <ul class="st-list">
      <li><a class="st-nav-link" href="/settings/keys">
        <span class="st-item-main"><span class="st-nav-label">API keys</span>
          <span class="st-item-meta">Keys for scripts, dashboards and kiosk displays</span></span>
        <span class="st-chevron" aria-hidden="true">›</span></a></li>
      <li><a class="st-nav-link" href="/activity">
        <span class="st-item-main"><span class="st-nav-label">Panel activity</span>
          <span class="st-item-meta">Who did what through this panel or its API</span></span>
        <span class="st-chevron" aria-hidden="true">›</span></a></li>
    </ul>
  </section>`;
}

// ---------------------------------------------------------------- kiosk link builder

const KIOSK_EXPIRY = [
  { value: 0, label: 'Never' },
  { value: 90, label: '90 days' },
  { value: 365, label: '1 year' },
];

/** @param {{me: Me}} p */
function KioskBuilder({ me }) {
  const origin = originOf(me);
  const choices = useServerChoices();
  const canKeys = isBrowserPrincipal(me);
  const [mode, setMode] = useState(/** @type {'new'|'existing'} */ ('new'));
  const [opts, setOpts] = useState(defaultKioskOpts);
  const [name, setName] = useState('kiosk display');
  const [expiry, setExpiry] = useState(0);
  const [nameError, setNameError] = useState(/** @type {string|null} */ (null));
  const [creating, setCreating] = useState(false);
  /** a key created here: its secret lives only in this component's state */
  const [made, setMade] = useState(/** @type {{key: ApiKey, secret: string}|null} */ (null));
  const [keyId, setKeyId] = useState(/** @type {string|null} */ (null));
  const [pasted, setPasted] = useState('');

  const keys = useKeys();
  const readKeys = (keys.keys || []).filter((k) => k.level === 'read' && !(k.expires_at != null && k.expires_at <= nowSecs()));
  const chosen = readKeys.find((k) => k.id === keyId) || null;

  // The display can only show what its key can see.
  const scope = mode === 'new' ? (made ? made.key.servers : '*') : chosen ? chosen.servers : '*';
  const scoped = choicesInScope(choices, scope);
  useEffect(() => {
    if (opts.servers === '*' || scope === '*') return;
    const inScope = opts.servers.filter((s) => scope.includes(s));
    if (inScope.length !== opts.servers.length) setOpts((o) => ({ ...o, servers: inScope.length ? inScope : '*' }));
  }, [scope]);

  /** Validation of a pasted secret against the chosen key. */
  let pasteError = null;
  const secret = pasted.trim();
  if (mode === 'existing' && secret) {
    const adminMatch = (keys.keys || []).find((k) => k.level === 'admin' && secret.startsWith(k.prefix + '_'));
    if (adminMatch) pasteError = `That is the secret of the admin key “${adminMatch.name}”. Kiosk links must use a read key.`;
    else if (!/^mpa_\S+$/.test(secret)) pasteError = 'This does not look like a key secret (mpa_k_…).';
    else if (chosen && !secret.startsWith(chosen.prefix + '_')) pasteError = `This secret does not belong to “${chosen.name}” (its secret starts with ${chosen.prefix}_).`;
  }

  const create = async () => {
    const n = name.trim();
    if (!n) {
      setNameError('Name is required');
      return;
    }
    setCreating(true);
    try {
      const { data } = await api.post('/keys', {
        body: { name: n, level: 'read', servers: opts.servers, expires_at: expiry ? nowSecs() + expiry * 86400 : null },
      });
      setMade(data);
      keys.update((list) => [...list, data.key]);
      toast(`Created read key ${data.key.name}`, { kind: 'success' });
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err.code === 'invalid_input' && err.fields && err.fields.name) setNameError(err.fields.name);
      else {
        const d = describeError(e);
        toast(`Create key failed: ${d.message || d.title}`, { kind: 'error' });
      }
    } finally {
      setCreating(false);
    }
  };

  const valid = kioskOptsValid(opts);
  let link = null;
  if (valid && mode === 'new' && made) link = kioskUrl(origin, made.secret, opts);
  if (valid && mode === 'existing' && secret && !pasteError) link = kioskUrl(origin, secret, opts);

  return html`<section class="st-section" aria-labelledby="st-kiosk">
    <h2 id="st-kiosk">Kiosk link builder</h2>
    <p class="st-note">A kiosk link signs an unattended display in as a read-only viewer using a <strong>read</strong> API key,
      then opens Home with the options below. The display stays signed in until the key is revoked.
      Key secrets are shown only once, so the link is built either right after creating a key here, or from a
      secret you saved earlier.</p>
    <${KioskOptions} value=${opts} onChange=${setOpts} choices=${scoped}
      allLabel=${mode === 'new' && !made ? 'All permitted servers' : 'All the key can see'} />

    <div class="st-subpanel">
      ${canKeys
        ? html`<${Segmented} label="Key" value=${mode}
            options=${[{ value: 'new', label: 'New read key' }, { value: 'existing', label: 'Saved secret' }]}
            onChange=${(v) => setMode(v)} />`
        : html`<p class="st-note">Creating or checking keys needs a browser session, so only the plain link is available.</p>`}

      ${canKeys && mode === 'new' && !made
        ? html`<div class="stack">
            <${TextInput} label="Key name" value=${name} maxLength=${64} error=${nameError}
              help=${`A read key for ${opts.servers === '*' ? 'all permitted servers' : formatScope(opts.servers)}, listed under API keys.`}
              onChange=${(v) => {
                setName(v);
                setNameError(null);
              }} />
            <${Select} label="Key expiry" value=${expiry} options=${KIOSK_EXPIRY} onChange=${setExpiry} />
            <div class="row"><${Button} variant="primary" busy=${creating} disabled=${!valid} onClick=${create}>Create key and build link</${Button}></div>
          </div>`
        : null}

      ${canKeys && mode === 'new' && made
        ? html`<div class="st-callout" role="note">
            <p><strong>Copy this link now.</strong> It contains the secret of “${made.key.name}”, which is shown only
              once and is forgotten when you leave this page.</p>
          </div>`
        : null}

      ${canKeys && mode === 'existing'
        ? html`<div class="stack">
            ${keys.loading && !keys.keys ? html`<${Skeleton} variant="text" rows=${1} label="Loading keys" />` : null}
            ${keys.error ? html`<${ErrorState} compact error=${keys.error} onRetry=${keys.reload} />` : null}
            ${keys.keys
              ? readKeys.length
                ? html`<${Select} label="Read key" value=${keyId} placeholder="Choose a key (optional)…"
                    help="Choosing the key lets the builder check the secret and limit the servers to the key's."
                    options=${readKeys.map((k) => ({ value: k.id, label: `${k.name} (${k.prefix}…, ${formatScope(k.servers)})` }))}
                    onChange=${setKeyId} />`
                : html`<p class="st-note">There are no read keys. Create one instead.</p>`
              : null}
            <${TextInput} label="Key secret" mono value=${pasted} autocomplete="off" spellcheck=${false}
              autocapitalize="off" placeholder="mpa_k_…" error=${pasteError}
              help="The full secret shown when the key was created. It is not stored or sent anywhere by this page."
              onChange=${setPasted} />
          </div>`
        : null}

      ${link
        ? html`<${CopyBox} label="Kiosk link" value=${link}
            help="Open it once on the display. It then redirects to Home and remembers the sign-in." />`
        : null}
      ${made && mode === 'new'
        ? html`<div class="row"><${Button} variant="ghost" onClick=${() => setMade(null)}>Build a link for another new key</${Button}></div>`
        : null}
    </div>

    <div class="st-subpanel">
      ${valid
        ? html`<${CopyBox} label="Link without a key" value=${origin + kioskTargetPath(opts)}
            help="For a browser that is already signed in. It does not sign anything in." />`
        : null}
    </div>
  </section>`;
}

// ---------------------------------------------------------------- page

/** @param {{me: Me|null}} props */
export default function SettingsPage({ me }) {
  if (!me) return html`<div class="st-page"><${Skeleton} variant="rows" rows=${4} label="Loading settings" /></div>`;
  const admin = me.role === 'admin';
  return html`<div class="st-page">
    <h1>Settings</h1>
    <${AppearanceSection} />
    <${AccountSection} me=${me} />
    <${SessionsSection} />
    ${admin ? html`<${AdminLinks} />` : null}
    ${admin ? html`<${KioskBuilder} me=${me} />` : null}
  </div>`;
}
