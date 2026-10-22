// @ts-check
/**
 * Create virtual server (spec B.12, `/servers/new`, [A*]; routes.js gates adminAll).
 *
 *   Name, Port (prefilled from GET /servers/port-suggestion), Welcome text,
 *   SuperUser password (Generate on the server | Set), Start now, Start on daemon boot.
 *
 * POST /api/v1/servers. The result screen shows "Server #N created" and the SuperUser
 * password ONCE with a copy button. A failed start (Ice cannot tell a port collision before
 * start) still returns 201 with `start_error`: the server exists but is stopped, and the
 * screen says so and still shows the password. The new server reaches Home through the
 * stream's `server` event; the response is also applied to the store right away.
 */
import { html, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { applyEvent } from '../lib/store.js';
import { Button } from '../components/Button.js';
import { TextInput } from '../components/TextInput.js';
import { NumberInput } from '../components/NumberInput.js';
import { Textarea } from '../components/Textarea.js';
import { Segmented } from '../components/Segmented.js';
import { Checkbox } from '../components/Checkbox.js';
import { PasswordField } from '../components/PasswordField.js';
import { describeError } from '../components/ErrorState.js';
import { toast } from '../components/Toast.js';

/** @typedef {import('../lib/types.js').ServerSummary} ServerSummary */

/** Page stylesheet (css/servers.css), loaded on demand like keys.js's settings.css. */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/servers.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="servers"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'servers');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;

/**
 * @typedef {Object} Created
 * @property {ServerSummary} server
 * @property {string} superuser_password
 * @property {{code: string, message: string}|undefined} start_error
 */

/** @param {{created: Created}} props */
function CreatedView({ created }) {
  const s = created.server;
  const headRef = useRef(/** @type {HTMLHeadingElement|null} */ (null));
  useEffect(() => {
    if (headRef.current) headRef.current.focus();
  }, []);
  const failed = created.start_error;
  return html`<div class="srv-page">
    <h1 tabindex="-1" ref=${headRef}>Server #${s.sid} created</h1>
    ${failed
      ? html`<div class="srv-callout srv-callout-danger" role="alert">
          <strong><span aria-hidden="true">⚠ </span>Created but failed to start (port in use?)</strong>
          <span>${failed.message}</span>
          <span>The server exists but is stopped. Change its port in Config, then start it from Home.</span>
        </div>`
      : null}
    <section class="srv-section" aria-labelledby="srv-created-facts">
      <h2 id="srv-created-facts" class="sr-only">Summary</h2>
      <dl class="srv-kv">
        <dt>Name</dt><dd>${s.name}</dd>
        <dt>Port</dt><dd class="mono">${s.port}</dd>
        <dt>State</dt><dd>${s.running ? 'Running' : 'Stopped'}${s.boot ? ', starts on daemon boot' : ', not on daemon boot'}</dd>
        ${s.connect_url ? html`<dt>Connect</dt><dd><a href=${s.connect_url}>${s.connect_url}</a></dd>` : null}
      </dl>
    </section>
    <section class="srv-section" aria-labelledby="srv-created-pw">
      <h2 id="srv-created-pw">SuperUser password</h2>
      <div class="srv-callout" role="note">
        <strong><span aria-hidden="true">⚠ </span>This is the only time it is shown.</strong>
        <span>Copy it now. It can be reset later, but not displayed again.</span>
      </div>
      <${PasswordField} label="Password for SuperUser" value=${created.superuser_password} readOnly=${true} copy=${true}
        autocomplete="off" />
    </section>
    <div class="srv-actions">
      <${Button} variant="primary" href=${`/s/${s.sid}/live`}>Open server</${Button}>
      <${Button} href="/">Back to Home</${Button}>
    </div>
  </div>`;
}

export default function ServerNewPage() {
  const [name, setName] = useState('');
  const [port, setPort] = useState(/** @type {number|null} */ (null));
  const [suggested, setSuggested] = useState(/** @type {number|null} */ (null));
  const [welcome, setWelcome] = useState('');
  const [pwMode, setPwMode] = useState(/** @type {'generate'|'set'} */ ('generate'));
  const [password, setPassword] = useState('');
  const [start, setStart] = useState(true);
  const [boot, setBoot] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [formError, setFormError] = useState(/** @type {string|null} */ (null));
  const [created, setCreated] = useState(/** @type {Created|null} */ (null));

  useEffect(() => {
    let cancelled = false;
    api.get('/servers/port-suggestion').then(
      ({ data }) => {
        if (cancelled || !data || typeof data.port !== 'number') return;
        setSuggested(data.port);
        setPort((p) => (p == null ? data.port : p));
      },
      (err) => console.warn('mpa: port suggestion failed', err),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  if (created) return html`<${CreatedView} created=${created} />`;

  /** Clears a field's error as soon as it is edited. @param {string} key @param {(v: any) => void} set */
  const edit = (key, set) => (/** @type {any} */ v) => {
    set(v);
    if (errors[key]) setErrors(({ [key]: _, ...rest }) => rest);
  };

  /** @returns {Record<string, string>} */
  const validate = () => {
    /** @type {Record<string, string>} */
    const e = {};
    if (port != null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) e.port = 'A whole number from 1 to 65535.';
    if (pwMode === 'set' && !password) e.superuser_password = 'Enter a password, or choose Generate.';
    return e;
  };

  /** @param {Event} ev */
  const onSubmit = async (ev) => {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    setFormError(null);
    if (Object.keys(e).length) return;
    setBusy(true);
    try {
      const { data } = await api.post('/servers', {
        body: {
          name: name.trim() || null,
          port,
          welcometext: welcome.trim() ? welcome : null,
          superuser_password: pwMode === 'set' ? password : null,
          start,
          boot,
        },
      });
      if (data && data.server) applyEvent({ type: 'server', data: { sid: data.server.sid, server: data.server } });
      setCreated(data);
      toast(`Created server #${data.server.sid}`, { kind: data.start_error ? 'warn' : 'success' });
    } catch (err) {
      const a = /** @type {any} */ (err);
      const d = describeError(a);
      if (a && a.code === 'invalid_input' && a.fields && Object.keys(a.fields).length) setErrors(a.fields);
      setFormError(d.message ? `${d.title}: ${d.message}` : d.title);
      toast(`Could not create the server: ${d.message || d.title}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const portHelp = suggested == null
    ? 'Leave empty to use the daemon’s default for the new server id.'
    : port === suggested
      ? 'Suggested: the next free port after the existing servers.'
      : `Suggested: ${suggested}. Leave empty to use the daemon’s default for the new server id.`;

  return html`<div class="srv-page">
    <div class="srv-head">
      <a class="srv-crumb" href="/">← Home</a>
      <h1>New virtual server</h1>
    </div>
    <form class="srv-section srv-form" onSubmit=${onSubmit} noValidate>
      <${TextInput} label="Name" value=${name} onChange=${edit('name', setName)} placeholder="Server name shown to users"
        help="Saved as registername. Leave empty for “Server <id>”." autocomplete="off" error=${errors.name} />
      <${NumberInput} label="Port" value=${port} min=${1} max=${65535}
        onChange=${edit('port', setPort)}
        placeholder=${suggested != null ? String(suggested) : 'default'} error=${errors.port}
        help=${portHelp} />
      <${Textarea} label="Welcome text (optional)" value=${welcome} onChange=${edit('welcometext', setWelcome)} rows=${3}
        help="Shown to users when they connect. HTML is allowed." error=${errors.welcometext} />
      <${Segmented} label="SuperUser password" value=${pwMode} onChange=${setPwMode}
        options=${[{ value: 'generate', label: 'Generate' }, { value: 'set', label: 'Set' }]}
        help=${pwMode === 'generate' ? 'The server generates one; it is shown once after creating.' : null} />
      ${pwMode === 'set'
        ? html`<${PasswordField} label="Password" value=${password} onChange=${edit('superuser_password', setPassword)} generate=${true}
            required=${true} error=${errors.superuser_password} />`
        : null}
      <div class="srv-checks">
        <${Checkbox} label="Start now" checked=${start} onChange=${setStart} />
        <${Checkbox} label="Start on daemon boot" checked=${boot} onChange=${setBoot} />
      </div>
      ${formError ? html`<div class="srv-callout srv-callout-danger" role="alert">${formError}</div>` : null}
      <div class="srv-actions srv-actions-end">
        <${Button} href="/">Cancel</${Button}>
        <${Button} type="submit" variant="primary" busy=${busy}>Create</${Button}>
      </div>
    </form>
  </div>`;
}
