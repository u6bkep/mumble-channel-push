// @ts-check
/**
 * API keys page (/settings/keys, B.13) and the pieces Settings shares with it:
 * the page stylesheet, CopyBox, the server-scope picker, and the kiosk link
 * builder parts (kiosk links need a key secret, which exists only in the
 * create-key result, so both pages build them).
 *
 * API (D.3): GET /keys, POST /keys {name, level, servers, expires_at} -> 201
 * {key, secret}, DELETE /keys/:id. All three are [S][A]: a browser-session (or
 * dev) admin. Bearer principals get 403 and see a note instead.
 *
 * Kiosk links: GET /auth/kiosk?key=<secret>&next=<path> mints a long-lived
 * viewer session scoped to the key's servers and redirects to `next`.
 */

import { html, useState, useEffect, useMemo, useRef } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServers } from '../lib/store.js';
import { formatDate, formatRelative, formatAbsolute, nowSecs } from '../lib/format.js';
import { Button } from '../components/Button.js';
import { Badge } from '../components/Badge.js';
import { Sheet } from '../components/Sheet.js';
import { TextInput } from '../components/TextInput.js';
import { Segmented } from '../components/Segmented.js';
import { Select } from '../components/Select.js';
import { Switch } from '../components/Switch.js';
import { Checkbox } from '../components/Checkbox.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { confirm } from '../components/ConfirmDialog.js';
import { toast } from '../components/Toast.js';
import { copyText } from '../components/PasswordField.js';

/** @typedef {import('../lib/types.js').ApiKey} ApiKey */
/** @typedef {import('../lib/types.js').Me} Me */
/** @typedef {import('../lib/types.js').ServerScope} ServerScope */
/** @typedef {{sid: number, name: string}} ServerChoice */

// ---------------------------------------------------------------- page stylesheet

/**
 * css/settings.css, loaded once and awaited at module evaluation (top-level await)
 * so the page never renders unstyled. Settings, activity and login import this module.
 */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/settings.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="settings"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'settings');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;

// ---------------------------------------------------------------- small helpers

/** @param {ServerScope} servers */
export function formatScope(servers) {
  if (servers === '*') return 'all servers';
  if (!servers.length) return 'no servers';
  return (servers.length === 1 ? 'server ' : 'servers: ') + servers.join(', ');
}

/** Permitted servers from the live store, as {sid, name}. @returns {ServerChoice[]} */
export function useServerChoices() {
  const servers = useServers();
  return useMemo(() => servers.map((s) => ({ sid: s.sid, name: s.server.name })), [servers]);
}

/** @param {Me|null|undefined} me */
export function originOf(me) {
  return ((me && me.public_origin) || location.origin).replace(/\/+$/, '');
}

/** Whether this principal may call the [S] endpoints (sessions, keys). @param {Me|null|undefined} me */
export function isBrowserPrincipal(me) {
  const k = me && me.principal ? me.principal.kind : '';
  return k === 'session' || /** @type {string} */ (k) === 'dev';
}

const EXPIRY_OPTIONS = [
  { value: 0, label: 'Never' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 365, label: '1 year' },
];

/** @param {number} days */
function expiryFromDays(days) {
  return days > 0 ? nowSecs() + days * 86400 : null;
}

/**
 * Field errors from a 422 invalid_input, or null after showing a toast.
 * @param {any} e
 * @param {string} what  e.g. 'Create key'
 * @returns {Object<string,string>|null}
 */
function fieldErrorsOrToast(e, what) {
  if (e && e.code === 'invalid_input' && e.fields && Object.keys(e.fields).length) return e.fields;
  const d = describeError(e);
  toast(`${what} failed: ${d.message || d.title}`, { kind: 'error' });
  return null;
}

// ---------------------------------------------------------------- CopyBox

/**
 * A labelled, selectable monospace value with a Copy button.
 * @param {{label?: any, value: string, help?: any, copyLabel?: string}} p
 */
export function CopyBox({ label = null, value, help = null, copyLabel = 'Copy' }) {
  const [copied, setCopied] = useState(/** @type {null|boolean} */ (null));
  useEffect(() => setCopied(null), [value]);
  useEffect(() => {
    if (copied === null) return undefined;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return html`<div class="st-copy">
    ${label ? html`<span class="st-copy-label">${label}</span>` : null}
    <div class="st-copy-row">
      <pre class="st-copy-value">${value}</pre>
      <${Button} variant="secondary" onClick=${async () => setCopied(await copyText(value))}
        aria-label=${`${copyLabel}${typeof label === 'string' ? ': ' + label : ''}`}>
        ${copied === true ? 'Copied ✓' : copied === false ? 'Copy failed' : copyLabel}
      </${Button}>
    </div>
    ${help ? html`<span class="field-help">${help}</span>` : null}
  </div>`;
}

// ---------------------------------------------------------------- server scope picker

/**
 * "All" or an explicit list of servers.
 * @param {{label: string, value: ServerScope, onChange: (v: ServerScope) => void,
 *   choices: ServerChoice[], allowAll?: boolean, allLabel?: string, help?: any, error?: any}} p
 */
export function ServerScopePicker({ label, value, onChange, choices, allowAll = true, allLabel = 'All servers', help = null, error = null }) {
  const some = value !== '*';
  const list = value === '*' ? [] : value;
  const toggle = (/** @type {number} */ sid, /** @type {boolean} */ on) => {
    const next = on ? [...new Set([...list, sid])] : list.filter((x) => x !== sid);
    onChange(next.sort((a, b) => a - b));
  };
  return html`<div class="field">
    ${allowAll
      ? html`<${Segmented} label=${label} value=${some ? 'some' : 'all'}
          options=${[{ value: 'all', label: allLabel }, { value: 'some', label: 'Choose…' }]}
          onChange=${(v) => onChange(v === 'all' ? '*' : choices.map((c) => c.sid))} />`
      : html`<span class="field-label">${label}</span>`}
    ${some
      ? html`<div class="st-checks" role="group" aria-label=${label}>
          ${choices.length === 0 ? html`<span class="st-note">No servers available.</span>` : null}
          ${choices.map((c) => html`<${Checkbox} key=${c.sid} label=${`${c.name} (${c.sid})`}
            checked=${list.includes(c.sid)} onChange=${(on) => toggle(c.sid, on)} />`)}
        </div>`
      : null}
    ${help ? html`<span class="field-help">${help}</span>` : null}
    ${error ? html`<span class="field-error" role="alert">${error}</span>` : null}
  </div>`;
}

// ---------------------------------------------------------------- kiosk links

/**
 * @typedef {Object} KioskOpts
 * @property {ServerScope} servers   '*' = everything the key can see (no servers= param)
 * @property {''|'light'|'dark'|'monochrome'} theme   '' = the display's own preference
 * @property {boolean} minimal
 */

/** @returns {KioskOpts} */
export function defaultKioskOpts() {
  return { servers: '*', theme: '', minimal: true };
}

/**
 * The Home URL path a display opens: '/?servers=1,2&theme=dark&minimal=true' (A.4).
 * @param {KioskOpts} o
 */
export function kioskTargetPath(o) {
  const parts = [];
  if (o.servers !== '*' && o.servers.length) parts.push('servers=' + o.servers.join(','));
  if (o.theme) parts.push('theme=' + o.theme);
  if (o.minimal) parts.push('minimal=true');
  return '/' + (parts.length ? '?' + parts.join('&') : '');
}

/**
 * Full kiosk link: <origin>/auth/kiosk?key=<secret>&next=<encoded target>.
 * @param {string} origin @param {string} secret @param {KioskOpts} o
 */
export function kioskUrl(origin, secret, o) {
  return `${origin}/auth/kiosk?key=${encodeURIComponent(secret)}&next=${encodeURIComponent(kioskTargetPath(o))}`;
}

const KIOSK_THEMES = [
  { value: '', label: 'Default', title: "The display's own setting (system light/dark)" },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'monochrome', label: 'Mono', title: 'Monochrome, for e-ink' },
];

/**
 * Display options of a kiosk link.
 * @param {{value: KioskOpts, onChange: (v: KioskOpts) => void, choices: ServerChoice[], allLabel?: string}} p
 */
export function KioskOptions({ value, onChange, choices, allLabel = 'All the key can see' }) {
  return html`<div class="stack">
    <${ServerScopePicker} label="Servers shown" value=${value.servers} choices=${choices} allLabel=${allLabel}
      error=${value.servers !== '*' && value.servers.length === 0 ? 'Pick at least one server' : null}
      onChange=${(s) => onChange({ ...value, servers: s })} />
    <${Segmented} label="Theme" value=${value.theme} options=${KIOSK_THEMES}
      onChange=${(t) => onChange({ ...value, theme: t })} />
    <${Switch} label="Kiosk mode" checked=${value.minimal}
      help="Hides the top bar and menus (minimal=true). A double-click or double-tap on the display exits it."
      onChange=${(m) => onChange({ ...value, minimal: m })} />
  </div>`;
}

/**
 * Choices limited to a key's scope.
 * @param {ServerChoice[]} choices @param {ServerScope} scope
 */
export function choicesInScope(choices, scope) {
  if (scope === '*') return choices;
  const known = new Map(choices.map((c) => [c.sid, c]));
  return scope.map((sid) => known.get(sid) || { sid, name: `Server ${sid}` });
}

/** Kiosk options valid for output? @param {KioskOpts} o */
export function kioskOptsValid(o) {
  return o.servers === '*' || o.servers.length > 0;
}

// ---------------------------------------------------------------- create key

/**
 * New key form (sheet). Calls onCreated({key, secret}) on 201.
 * @param {{open: boolean, onClose: () => void, me: Me|null, onCreated: (r: {key: ApiKey, secret: string}) => void,
 *   onAfterClose?: () => void}} p
 */
export function NewKeySheet({ open, onClose, me, onCreated, onAfterClose = undefined }) {
  const choices = useServerChoices();
  const allowAll = !!me && me.servers === '*';
  const blank = () => ({ name: '', level: /** @type {'read'|'admin'} */ ('read'), servers: /** @type {ServerScope} */ (allowAll ? '*' : choices.map((c) => c.sid)), expiry: 0 });
  const [form, setForm] = useState(blank);
  const [errors, setErrors] = useState(/** @type {Object<string,string>} */ ({}));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setForm(blank());
      setErrors({});
    }
  }, [open]);

  /** @param {Partial<ReturnType<typeof blank>>} patch */
  const set = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    setErrors((e) => {
      const n = { ...e };
      for (const k of Object.keys(patch)) delete n[k];
      return n;
    });
  };

  const submit = async (/** @type {Event} */ ev) => {
    ev.preventDefault();
    /** @type {Object<string,string>} */
    const errs = {};
    const name = form.name.trim();
    if (!name) errs.name = 'Name is required';
    else if (name.length > 64) errs.name = '1-64 characters';
    if (form.servers !== '*' && form.servers.length === 0) errs.servers = 'Pick at least one server';
    if (Object.keys(errs).length) {
      setErrors(errs);
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.post('/keys', {
        body: { name, level: form.level, servers: form.servers, expires_at: expiryFromDays(form.expiry) },
      });
      onCreated(data);
    } catch (e) {
      const f = fieldErrorsOrToast(e, 'Create key');
      if (f) setErrors(f);
    } finally {
      setBusy(false);
    }
  };

  return html`<${Sheet} open=${open} onClose=${busy ? undefined : onClose} onAfterClose=${onAfterClose} title="New API key"
    footer=${html`<${Button} variant="ghost" onClick=${onClose} disabled=${busy}>Cancel</${Button}>
      <${Button} variant="primary" type="submit" form="new-key-form" busy=${busy}>Create key</${Button}>`}>
    <form id="new-key-form" class="stack" onSubmit=${submit} novalidate>
      <${TextInput} label="Name" required value=${form.name} maxLength=${64} autocomplete="off" autofocus
        placeholder="e.g. grafana-dashboard" help="Shown in this list and in Panel activity."
        error=${errors.name} onChange=${(v) => set({ name: v })} />
      <${Segmented} label="Level" value=${form.level} error=${errors.level}
        options=${[{ value: 'read', label: 'Read' }, { value: 'admin', label: 'Admin' }]}
        help=${form.level === 'read'
          ? 'Viewer access: the live tree and server list. Can also back a kiosk display link.'
          : 'Full admin access to the chosen servers: kick, ban, config, delete. Keep it secret.'}
        onChange=${(v) => set({ level: v })} />
      <${ServerScopePicker} label="Servers" value=${form.servers} choices=${choices} allowAll=${allowAll}
        allLabel="All (including future servers)" error=${errors.servers}
        onChange=${(v) => set({ servers: v })} />
      <${Select} label="Expiry" value=${form.expiry} options=${EXPIRY_OPTIONS} error=${errors.expires_at}
        onChange=${(v) => set({ expiry: v })} />
    </form>
  </${Sheet}>`;
}

/**
 * The one-time secret, plus (for read keys) a kiosk link builder. Cannot be
 * dismissed until "I've copied it" is ticked.
 * @param {{created: {key: ApiKey, secret: string}|null, me: Me|null, onDone: () => void}} p
 */
export function KeyCreatedSheet({ created, me, onDone }) {
  const [ack, setAck] = useState(false);
  const [kiosk, setKiosk] = useState(defaultKioskOpts);
  const choices = useServerChoices();
  useEffect(() => {
    setAck(false);
    setKiosk(defaultKioskOpts());
  }, [created]);
  if (!created) return null;
  const { key, secret } = created;
  const origin = originOf(me);
  const scoped = choicesInScope(choices, key.servers);
  return html`<${Sheet} open=${true} title=${`Key “${key.name}” created`}
    footer=${html`<${Checkbox} label="I've copied it" checked=${ack} onChange=${setAck} />
      <span class="grow"></span>
      <${Button} variant="primary" disabled=${!ack} onClick=${onDone}>Done</${Button}>`}>
    <div class="stack">
      <div class="st-callout" role="note">
        <p><strong>This is the only time it is shown.</strong> The panel stores only a hash of the secret.
          Copy it now; if it is lost, revoke the key and create a new one.</p>
      </div>
      <${CopyBox} label="Secret" value=${secret} />
      <p class="st-note">${key.level === 'read' ? 'Read' : 'Admin'} key for ${formatScope(key.servers)}${key.expires_at ? `, expires ${formatDate(key.expires_at)}` : ', never expires'}.</p>
      <${CopyBox} label="Example" value=${`curl -H 'Authorization: Bearer ${secret}' ${origin}/api/v1/servers`} />
      ${key.level === 'read'
        ? html`<div class="st-subpanel">
            <h3 class="st-sub">Kiosk display link (optional)</h3>
            <p class="st-note">Opening this link on a display signs it in as a read-only viewer with this key and
              shows Home. The link contains the secret, so treat it like the key. Revoking the key signs the display out.</p>
            <${KioskOptions} value=${kiosk} onChange=${setKiosk} choices=${scoped} />
            ${kioskOptsValid(kiosk) ? html`<${CopyBox} label="Kiosk link" value=${kioskUrl(origin, secret, kiosk)} />` : null}
          </div>`
        : null}
    </div>
  </${Sheet}>`;
}

// ---------------------------------------------------------------- key list

/**
 * @param {{k: ApiKey, onRevoke: (k: ApiKey) => void, busy: boolean}} p
 */
function KeyRow({ k, onRevoke, busy }) {
  const now = nowSecs();
  const expired = k.expires_at != null && k.expires_at <= now;
  return html`<li class="st-item">
    <div class="st-item-main">
      <span class="st-item-title">
        ${k.name}
        <${Badge} kind=${k.level === 'admin' ? 'warn' : 'neutral'}>${k.level}</${Badge}>
        ${expired ? html`<${Badge} kind="danger">expired</${Badge}>` : null}
        <span class="st-item-meta">${formatScope(k.servers)}</span>
      </span>
      <span class="st-item-meta">
        <code>${k.prefix}…</code>
        <span title=${formatAbsolute(k.created_at)}> · created ${formatDate(k.created_at)}</span>
        <span title=${k.last_used_at ? formatAbsolute(k.last_used_at) : undefined}> · ${k.last_used_at ? `last used ${formatRelative(k.last_used_at, now)}` : 'never used'}</span>
        ${k.expires_at != null
          ? html`<span title=${formatAbsolute(k.expires_at)}> · ${expired ? 'expired' : 'expires'} ${formatDate(k.expires_at)}</span>`
          : null}
      </span>
    </div>
    <div class="st-item-actions">
      <${Button} variant="danger" busy=${busy} onClick=${() => onRevoke(k)} aria-label=${`Revoke ${k.name}`}>Revoke…</${Button}>
    </div>
  </li>`;
}

/**
 * Loads GET /keys. `forbidden` is set (and keys stay null) for bearer principals.
 */
export function useKeys() {
  const [state, setState] = useState(/** @type {{keys: ApiKey[]|null, error: any, loading: boolean}} */ ({ keys: null, error: null, loading: true }));
  const load = async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const { data } = await api.get('/keys');
      setState({ keys: data.keys || [], error: null, loading: false });
    } catch (e) {
      setState({ keys: null, error: e, loading: false });
    }
  };
  useEffect(() => {
    load();
  }, []);
  /** @param {(keys: ApiKey[]) => ApiKey[]} fn */
  const update = (fn) => setState((s) => ({ ...s, keys: s.keys ? fn(s.keys) : s.keys }));
  return { ...state, reload: load, update };
}

/** @param {{me: Me|null}} props */
export default function KeysPage({ me }) {
  const { keys, error, loading, reload, update } = useKeys();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(/** @type {{key: ApiKey, secret: string}|null} */ (null));
  // The result sheet opens only after the form sheet has closed and popped its history entry.
  const pending = useRef(/** @type {{key: ApiKey, secret: string}|null} */ (null));
  const [revoking, setRevoking] = useState(/** @type {string|null} */ (null));

  const revoke = async (/** @type {ApiKey} */ k) => {
    const ok = await confirm({
      title: `Revoke “${k.name}”?`,
      body: k.level === 'read'
        ? 'Anything using it stops working immediately, and kiosk displays signed in with it are signed out.'
        : 'Anything using it stops working immediately.',
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (!ok) return;
    setRevoking(k.id);
    try {
      await api.del(`/keys/${encodeURIComponent(k.id)}`);
      update((list) => list.filter((x) => x.id !== k.id));
      toast(`Revoked ${k.name}`, { kind: 'success' });
    } catch (e) {
      if (/** @type {any} */ (e).code === 'not_found') {
        update((list) => list.filter((x) => x.id !== k.id));
        toast(`${k.name} was already revoked`);
      } else {
        const d = describeError(e);
        toast(`Revoke failed: ${d.message || d.title}`, { kind: 'error' });
      }
    } finally {
      setRevoking(null);
    }
  };

  const forbidden = error && /** @type {any} */ (error).status === 403;
  const canCreate = !!keys;

  let body;
  if (loading && !keys) body = html`<${Skeleton} variant="rows" rows=${3} label="Loading API keys" />`;
  else if (forbidden) {
    body = html`<${EmptyState} icon="🔒" title="API keys need a browser sign-in">
      You are signed in ${me && me.principal.kind === 'api_key' ? 'with an API key' : 'with a bearer token'}.
      Keys can only be created and revoked from a browser session (an API key cannot mint keys).
    </${EmptyState}>`;
  } else if (error) body = html`<${ErrorState} error=${error} onRetry=${reload} retrying=${loading} />`;
  else if (keys && keys.length === 0) {
    body = html`<${EmptyState} icon="🔑" title="No API keys"
      action=${html`<${Button} variant="primary" icon="+" onClick=${() => setCreating(true)}>New key</${Button}>`}>
      Keys let scripts and dashboards read (or administer) the servers you choose.
    </${EmptyState}>`;
  } else if (keys) {
    const sorted = [...keys].sort((a, b) => b.created_at - a.created_at);
    body = html`<section class="st-section" aria-label="API keys">
      <ul class="st-list">
        ${sorted.map((k) => html`<${KeyRow} key=${k.id} k=${k} onRevoke=${revoke} busy=${revoking === k.id} />`)}
      </ul>
    </section>`;
  }

  return html`<div class="st-page">
    <a class="st-crumb" href="/settings">‹ Settings</a>
    <div class="st-head">
      <h1>API keys</h1>
      ${canCreate ? html`<${Button} variant="primary" icon="+" onClick=${() => setCreating(true)}>New key</${Button}>` : null}
    </div>
    <p class="st-lead">Send a key as <code>Authorization: Bearer mpa_…</code>. Read keys see the live tree;
      admin keys can do anything an admin can on their servers. A read key can also sign in a kiosk display.</p>
    ${body}
    <${NewKeySheet} open=${creating} me=${me} onClose=${() => setCreating(false)}
      onCreated=${(r) => {
        pending.current = r;
        update((list) => [...list.filter((x) => x.id !== r.key.id), r.key]);
        setCreating(false);
      }}
      onAfterClose=${() => {
        if (pending.current) setCreated(pending.current);
        pending.current = null;
      }} />
    <${KeyCreatedSheet} created=${created} me=${me} onDone=${() => setCreated(null)} />
  </div>`;
}
