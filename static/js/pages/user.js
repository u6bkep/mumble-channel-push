// @ts-check
/**
 * Registration detail (`/s/:sid/users/:uid`, spec B.7, task F6), plus the pieces the other
 * F6 pages share (users.js renders RegistrationDetail in its desktop pane; user-new.js and
 * channel.js use the name-rule and config helpers):
 *
 *   RegistrationDetail {sid, uid, embedded?, onDeleted?, onClose?}
 *   PasswordSheet      {sid, reg: {uid, name}, open, onClose}   uid 0 -> superuser-password
 *   deleteRegistration(sid, {uid, name}) -> Promise<boolean>      ConfirmDialog + DELETE
 *   useServerConf(sid) -> {key: effective}|null                    GET /config, cached per sid
 *   compileNameRule(pattern) -> RegExp|null, nameWarning(rule, name)
 *   useMedia(query)
 *
 * Data: on-demand GET /registrations/:uid, refetched on `invalidate {resource:
 * "registrations", id}`. Online state is live (store users joined via userid).
 * Avatar: fetched through api.js (so the mock backend serves it too) into a blob: URL.
 * 404 -> placeholder; 415 `legacy_texture` (pre-1.3 raw texture, which the backend does not
 * convert) -> a "legacy avatar, cannot display" note, still removable.
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServer, useInvalidate, onInvalidate, invalidateRegistrations } from '../lib/store.js';
import { navigate } from '../lib/router.js';
import { formatDateTime, formatAbsolute, formatRelative, shortHash } from '../lib/format.js';
import { registrationsCssReady, useOnlineByUid } from '../components/RegisteredUserPicker.js';
import { Button } from '../components/Button.js';
import { Sheet } from '../components/Sheet.js';
import { TextInput } from '../components/TextInput.js';
import { Textarea } from '../components/Textarea.js';
import { PasswordField, copyText } from '../components/PasswordField.js';
import { HtmlPreview } from '../components/HtmlPreview.js';
import { Badge } from '../components/Badge.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { confirm } from '../components/ConfirmDialog.js';
import { toast } from '../components/Toast.js';

/** @typedef {import('../lib/types.js').Registration} Registration */

await registrationsCssReady;

// ---------------------------------------------------------------- shared helpers

/** @param {string} q */
export function useMedia(q) {
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    on();
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}

/** @param {any} e */
export const errText = (e) => {
  const d = describeError(e);
  return d.message ? `${d.title}: ${d.message}` : d.title;
};

/** @type {Map<number, Promise<Record<string, string>>>} */
const confCache = new Map();
onInvalidate((ev) => {
  if (ev.resource === 'config') confCache.delete(ev.sid);
});

/**
 * Effective per-server config values ({key: effective}), for the username/channelname rules
 * and allowhtml. null while loading or if the fetch failed (the checks are advisory only).
 * @param {number} sid
 * @returns {Record<string, string>|null}
 */
export function useServerConf(sid) {
  const [conf, setConf] = useState(/** @type {Record<string, string>|null} */ (null));
  const [gen, setGen] = useState(0);
  useInvalidate(sid, 'config', undefined, () => setGen((n) => n + 1));
  useEffect(() => {
    let live = true;
    let p = confCache.get(sid);
    if (!p) {
      p = api.get(`/servers/${sid}/config`).then(({ data }) => {
        /** @type {Record<string, string>} */
        const out = {};
        for (const row of [...(data.keys || []), ...(data.other || [])]) {
          if (row && row.effective != null) out[row.key] = String(row.effective);
        }
        return out;
      });
      confCache.set(sid, p);
      p.catch(() => confCache.delete(sid));
    }
    p.then((c) => live && setConf(c), () => live && setConf(null));
    return () => {
      live = false;
    };
  }, [sid, gen]);
  return conf;
}

const WORD = '\\p{L}\\p{N}\\p{M}\\p{Pc}';
const SYNTAX = new Set('^$\\.*+?()[]{}|/'.split(''));

/**
 * Qt's regex dialect (PCRE2, Unicode-aware \w) -> a JS `u` pattern. In `u` mode an identity
 * escape of a non-syntax character (\# \@) is an error, so the backslash is dropped.
 * @param {string} p
 */
function qtToUnicode(p) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '\\') {
      const n = p[++i];
      if (n === undefined) throw new Error('trailing backslash');
      if (n === 'w') out += inClass ? WORD : `[${WORD}]`;
      else if (n === 'W') {
        if (inClass) throw new Error('\\W inside a class');
        out += `[^${WORD}]`;
      } else if (n === '-') out += inClass ? '\\-' : '-';
      else if (/[A-Za-z0-9]/.test(n) || SYNTAX.has(n)) out += '\\' + n;
      else out += n;
      continue;
    }
    if (ch === '[' && !inClass) inClass = true;
    else if (ch === ']' && inClass) inClass = false;
    out += ch;
  }
  return out;
}

/**
 * Compile murmur's `username` / `channelname` pattern (whole-string match) for an advisory
 * client-side check. Returns null when the pattern cannot be expressed in JS.
 * @param {string|null|undefined} pattern
 */
export function compileNameRule(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(`^(?:${qtToUnicode(pattern)})$`, 'u');
  } catch (_) {
    try {
      return new RegExp(`^(?:${pattern})$`);
    } catch (_) {
      return null;
    }
  }
}

/**
 * Advisory warning for a name, or null. Qt and JS regexes differ, so this never blocks.
 * @param {RegExp|null} rule
 * @param {string} name
 */
export function nameWarning(rule, name) {
  const n = name.trim();
  if (!n) return null;
  if (n.length > 512) return 'Longer than 512 characters; the server will reject it.';
  if (rule && !rule.test(n)) return "Doesn't match the server's name pattern; the server will probably reject it.";
  return null;
}

// ---------------------------------------------------------------- password sheet

/**
 * @param {{sid: number, reg: {uid: number, name: string}, open: boolean, onClose: () => void}} props
 */
export function PasswordSheet({ sid, reg, open, onClose }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(/** @type {string|null} */ (null));
  const su = reg.uid === 0;
  useEffect(() => {
    if (open) {
      setPw('');
      setErr(null);
      setBusy(false);
    }
  }, [open]);

  /** @param {Event} e */
  const submit = async (e) => {
    e.preventDefault();
    if (!pw) {
      setErr('Enter a password, or Generate one.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (su) await api.post(`/servers/${sid}/superuser-password`, { body: { password: pw } });
      else await api.patch(`/servers/${sid}/registrations/${reg.uid}`, { body: { password: pw } });
      toast(su ? 'SuperUser password set' : `Password set for ${reg.name}`, { kind: 'success' });
      onClose();
    } catch (ex) {
      const a = /** @type {any} */ (ex);
      setErr((a.fields && a.fields.password) || errText(a));
      toast(`Password not set: ${errText(a)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return html`<${Sheet} open=${open} onClose=${onClose} title=${su ? 'Set SuperUser password' : `Set password for ${reg.name}`}>
    <form class="stack" onSubmit=${submit} novalidate>
      <${PasswordField} label="New password" value=${pw} onChange=${setPw} generate=${true} error=${err}
        help=${su
          ? 'SuperUser bypasses every permission. Copy the password before saving: it cannot be shown again.'
          : 'Copy it before saving if you need to hand it on: it cannot be shown again.'} />
      <div class="rg-actions">
        <${Button} type="submit" variant="primary" busy=${busy}>${su ? 'Set SuperUser password' : 'Set password'}</${Button}>
        <${Button} variant="secondary" onClick=${onClose} disabled=${busy}>Cancel</${Button}>
      </div>
    </form>
  </${Sheet}>`;
}

// ---------------------------------------------------------------- delete

/**
 * Confirm, then DELETE a registration. Resolves true when it was deleted.
 * @param {number} sid
 * @param {{uid: number, name: string}} reg
 */
export async function deleteRegistration(sid, reg) {
  if (reg.uid <= 0) return false;
  const ok = await confirm({
    title: `Delete registration '${reg.name}' (#${reg.uid})?`,
    body: 'Their password and certificate binding are removed, and they are removed from all channel groups and user-specific permissions. They can still connect as a guest. This cannot be undone.',
    confirmLabel: 'Delete registration',
    danger: true,
  });
  if (!ok) return false;
  try {
    await api.del(`/servers/${sid}/registrations/${reg.uid}`);
  } catch (e) {
    toast(`Delete failed: ${errText(e)}`, { kind: 'error' });
    return false;
  }
  invalidateRegistrations(sid);
  toast(`Deleted registration ${reg.name}`, { kind: 'success' });
  return true;
}

// ---------------------------------------------------------------- avatar

/**
 * @param {number} sid @param {number} uid @param {boolean} enabled @param {number} nonce
 * @returns {{status: 'none'|'loading'|'ok'|'legacy'|'error', url: string|null, error?: any}}
 */
function useAvatar(sid, uid, enabled, nonce) {
  const [av, setAv] = useState(/** @type {{status: any, url: string|null, error?: any}} */ ({ status: enabled ? 'loading' : 'none', url: null }));
  useEffect(() => {
    if (!enabled) {
      setAv({ status: 'none', url: null });
      return undefined;
    }
    let live = true;
    /** @type {string|null} */
    let url = null;
    setAv({ status: 'loading', url: null });
    api.get(`/servers/${sid}/registrations/${uid}/avatar`).then(
      ({ data }) => {
        if (!live) return;
        if (data instanceof Blob && data.size > 0) {
          url = URL.createObjectURL(data);
          setAv({ status: 'ok', url });
        } else setAv({ status: 'none', url: null });
      },
      (e) => {
        if (!live) return;
        if (e.code === 'legacy_texture' || e.status === 415) setAv({ status: 'legacy', url: null });
        else if (e.status === 404) setAv({ status: 'none', url: null });
        else setAv({ status: 'error', url: null, error: e });
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [sid, uid, enabled, nonce]);
  return av;
}

/** @param {{av: ReturnType<typeof useAvatar>, name: string}} p */
function Avatar({ av, name }) {
  if (av.status === 'ok' && av.url) {
    return html`<img class="rg-avatar" src=${av.url} alt=${`${name}'s avatar`} width="128" height="128" />`;
  }
  const initial = (name.trim()[0] || '?').toUpperCase();
  const note = av.status === 'legacy'
    ? 'Legacy avatar (pre-1.3 format), cannot display'
    : av.status === 'error'
      ? 'Avatar could not be loaded'
      : av.status === 'loading'
        ? 'Loading avatar…'
        : 'No avatar';
  return html`<div class=${`rg-avatar rg-avatar-ph ${av.status === 'loading' ? 'is-loading' : ''}`} role="img" aria-label=${note}>
    <span class="rg-avatar-initial" aria-hidden="true">${initial}</span>
    ${av.status === 'legacy' || av.status === 'error' ? html`<span class="rg-avatar-note" aria-hidden="true">${note}</span>` : null}
  </div>`;
}

// ---------------------------------------------------------------- detail

/** Callback ref: focus a freshly mounted editor once. @param {HTMLElement|null} el */
const focusOnce = (el) => {
  if (el && !el.dataset.rgFocused) {
    el.dataset.rgFocused = '1';
    el.focus();
  }
};

const RENAME_NOTE = 'In Mumble 1.5.735 a connected user keeps the old name until they reconnect.';

/**
 * @param {{sid: number, uid: number, embedded?: boolean, onDeleted?: () => void, onClose?: () => void}} props
 */
export function RegistrationDetail({ sid, uid, embedded = false, onDeleted, onClose }) {
  const st = useServer(sid);
  const online = useOnlineByUid(sid);
  const [doc, setDoc] = useState(/** @type {{status: 'loading'|'ok'|'error', reg: Registration|null, error: any}} */ ({
    status: 'loading', reg: null, error: null,
  }));
  const [retrying, setRetrying] = useState(false);
  /** @type {[null | {field: 'name'|'email'|'comment', value: string, busy: boolean, error: string|null, preview?: boolean}, any]} */
  const [edit, setEdit] = useState(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [busy, setBusy] = useState(/** @type {string|null} */ (null));
  const [avNonce, setAvNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const { data } = await api.get(`/servers/${sid}/registrations/${uid}`);
      if (n === seq.current) setDoc({ status: 'ok', reg: data, error: null });
    } catch (error) {
      if (n === seq.current) setDoc((d) => ({ status: 'error', reg: d.reg, error }));
    }
  }, [sid, uid]);

  useEffect(() => {
    setDoc({ status: 'loading', reg: null, error: null });
    setEdit(null);
    load();
  }, [sid, uid]);
  useInvalidate(sid, 'registrations', uid, () => {
    load();
    setAvNonce((n) => n + 1);
  });

  const reg = doc.reg;
  const av = useAvatar(sid, uid, !!(reg && reg.has_avatar), avNonce);

  if (doc.status === 'loading') {
    return html`<div class="rg-detail"><${Skeleton} variant="text" rows=${6} label="Loading registration" /></div>`;
  }
  if (!reg) {
    const e = doc.error;
    const gone = e && e.status === 404;
    return html`<div class="rg-detail">
      <${ErrorState} error=${e} title=${gone ? `No registration #${uid}` : null}
        message=${gone ? 'It may have been deleted elsewhere.' : null} retrying=${retrying}
        onRetry=${async () => {
          setRetrying(true);
          await load();
          setRetrying(false);
        }}>
        <${Button} variant="ghost" href=${`/s/${sid}/users`}>All users</${Button}>
      </${ErrorState}>
    </div>`;
  }

  const user = online.get(uid);
  const where = user && st ? st.channels.get(user.channel) : undefined;

  /** @param {'name'|'email'|'comment'} field */
  const startEdit = (field) => setEdit({ field, value: reg[field] || '', busy: false, error: null });
  const saveEdit = async () => {
    if (!edit) return;
    const { field } = edit;
    const value = field === 'comment' ? edit.value : edit.value.trim();
    if (field === 'name' && !value) {
      setEdit({ ...edit, error: 'A name is required.' });
      return;
    }
    if (value === (reg[field] || '')) {
      setEdit(null);
      return;
    }
    setEdit({ ...edit, busy: true, error: null });
    try {
      const { data } = await api.patch(`/servers/${sid}/registrations/${uid}`, { body: { [field]: value } });
      setDoc({ status: 'ok', reg: data, error: null });
      setEdit(null);
      invalidateRegistrations(sid);
      toast(field === 'name' ? `Renamed to ${data.name}` : `Saved ${field} for ${data.name}`, { kind: 'success' });
    } catch (e) {
      const a = /** @type {any} */ (e);
      const fieldErr = a.fields && a.fields[field];
      setEdit((x) => x && { ...x, busy: false, error: fieldErr || errText(a) });
      if (!fieldErr) toast(`Save failed: ${errText(a)}`, { kind: 'error' });
    }
  };
  const cancelEdit = () => setEdit(null);
  /** @param {KeyboardEvent} e */
  const onKey = (e) => {
    if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
      e.preventDefault();
      saveEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
    }
  };

  const removeAvatar = async () => {
    const ok = await confirm({ title: `Remove ${reg.name}'s avatar?`, confirmLabel: 'Remove avatar', danger: true });
    if (!ok) return;
    setBusy('avatar');
    try {
      await api.del(`/servers/${sid}/registrations/${uid}/avatar`);
      setDoc((d) => (d.reg ? { ...d, reg: { ...d.reg, has_avatar: false } } : d));
      toast(`Removed ${reg.name}'s avatar`, { kind: 'success' });
    } catch (e) {
      toast(`Remove failed: ${errText(e)}`, { kind: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const doDelete = async () => {
    setBusy('delete');
    const ok = await deleteRegistration(sid, reg);
    setBusy(null);
    if (!ok) return;
    if (onDeleted) onDeleted();
    else navigate(`/s/${sid}/users`, { replace: true });
  };

  const editing = (/** @type {string} */ f) => edit && edit.field === f;

  /** One inline-editable text row. @param {'name'|'email'} field @param {string} label @param {any} [note] */
  const textRow = (field, label, note = null) => html`<div class="rg-kv-row">
    <dt>${label}</dt>
    <dd>
      ${editing(field)
        ? html`<div class="stack-sm">
            <${TextInput} value=${edit.value} onChange=${(v) => setEdit({ ...edit, value: v, error: null })}
              type=${field === 'email' ? 'email' : 'text'} aria-label=${label} inputRef=${focusOnce} onKeyDown=${onKey}
              autocomplete="off" autocapitalize="off" spellcheck=${false} error=${edit.error} help=${note}
              disabled=${edit.busy} />
            <div class="rg-actions">
              <${Button} size="sm" variant="primary" busy=${edit.busy} onClick=${saveEdit}>Save</${Button}>
              <${Button} size="sm" variant="secondary" disabled=${edit.busy} onClick=${cancelEdit}>Cancel</${Button}>
            </div>
          </div>`
        : html`<div class="rg-value-row">
            <span class=${reg[field] ? 'rg-value' : 'rg-value muted'}>${reg[field] || 'None'}</span>
            <${Button} size="sm" variant="ghost" disabled=${!!edit} onClick=${() => startEdit(field)}
              aria-label=${`Edit ${label.toLowerCase()}`}>Edit</${Button}>
          </div>`}
    </dd>
  </div>`;

  const la = reg.last_active;
  const lastActive = la != null
    ? html`<span title=${formatAbsolute(la)}>${formatDateTime(la)} <span class="muted">(${formatRelative(la)})</span></span>`
    : reg.last_active_raw
      ? html`<span class="mono">${reg.last_active_raw}</span>`
      : html`<span class="muted">Never</span>`;

  return html`<div class=${`rg-detail ${embedded ? 'is-embedded' : ''}`}>
    <div class="rg-detail-head">
      <h2 class="rg-detail-title"><span class="rg-detail-name">${reg.name}</span> <span class="rg-uid">#${reg.uid}</span></h2>
      ${embedded
        ? html`<span class="rg-actions">
            <${Button} size="sm" variant="ghost" href=${`/s/${sid}/users/${uid}`}>Open page</${Button}>
            ${onClose ? html`<button type="button" class="btn btn-ghost btn-icon-only" aria-label="Close details" title="Close" onClick=${onClose}>✕</button>` : null}
          </span>`
        : null}
    </div>
    <div class="rg-presence">
      ${user
        ? html`<span class="rg-online"><span class="rg-dot" aria-hidden="true">●</span> Online${where ? html` in <a href=${`/s/${sid}/channel/${where.id}`}>${where.name}</a>` : null}</span>
            <${Button} size="sm" variant="secondary" href=${`/s/${sid}/session/${user.session}`}>Open session ›</${Button}>`
        : html`<span class="muted">Offline</span>`}
      ${reg.uid === 0 ? html`<${Badge} kind="accent" icon="★">admin account</${Badge}>` : null}
    </div>

    <div class="rg-avatar-row">
      <${Avatar} av=${av} name=${reg.name} />
      <div class="stack-sm">
        ${av.status === 'legacy'
          ? html`<p class="small muted rg-tight">This avatar is a pre-1.3 raw texture. The panel cannot display it; clients still can.</p>`
          : null}
        ${reg.has_avatar
          ? html`<${Button} size="sm" variant="secondary" busy=${busy === 'avatar'} onClick=${removeAvatar}>Remove avatar</${Button}>`
          : html`<p class="small muted rg-tight">No avatar. Users set their avatar from the Mumble client.</p>`}
      </div>
    </div>

    <dl class="rg-kv">
      ${textRow('name', 'Name', RENAME_NOTE)}
      ${textRow('email', 'Email')}
      <div class="rg-kv-row"><dt>Last active</dt><dd>${lastActive}</dd></div>
      <div class="rg-kv-row"><dt>Cert hash</dt><dd>
        ${reg.cert_hash
          ? html`<div class="rg-value-row">
              <span class="mono rg-value" title=${reg.cert_hash}>${shortHash(reg.cert_hash, 8, 6)}</span>
              <${Button} size="sm" variant="ghost" onClick=${async () => {
                const ok = await copyText(reg.cert_hash);
                setCopied(ok);
                if (!ok) toast('Copy failed', { kind: 'error' });
                setTimeout(() => setCopied(false), 1500);
              }} aria-label="Copy certificate hash">${copied ? 'Copied ✓' : 'Copy'}</${Button}>
            </div>`
          : html`<span class="muted">None (no certificate bound)</span>`}
      </dd></div>
      <div class="rg-kv-row"><dt>Comment</dt><dd>
        ${editing('comment')
          ? html`<div class="stack-sm">
              ${edit.preview
                ? html`<${HtmlPreview} html=${edit.value} title="Comment preview" />`
                : html`<${Textarea} value=${edit.value} rows=${5} aria-label="Comment" inputRef=${focusOnce} mono
                    onChange=${(v) => setEdit({ ...edit, value: v, error: null })} onKeyDown=${onKey}
                    error=${edit.error} disabled=${edit.busy} />`}
              <p class="small muted rg-tight">HTML. Pushed live to connected clients.</p>
              <div class="rg-actions">
                <${Button} size="sm" variant="primary" busy=${edit.busy} onClick=${saveEdit}>Save</${Button}>
                <${Button} size="sm" variant="secondary" disabled=${edit.busy}
                  onClick=${() => setEdit({ ...edit, preview: !edit.preview })}>${edit.preview ? 'Edit' : 'Preview'}</${Button}>
                <${Button} size="sm" variant="ghost" disabled=${edit.busy} onClick=${cancelEdit}>Cancel</${Button}>
              </div>
            </div>`
          : html`<div class="stack-sm">
              ${reg.comment
                ? html`<${HtmlPreview} html=${reg.comment} title=${`${reg.name}'s comment`} maxHeight=${240} />`
                : html`<span class="muted">No comment</span>`}
              <div><${Button} size="sm" variant="ghost" disabled=${!!edit} onClick=${() => startEdit('comment')}
                aria-label="Edit comment">Edit</${Button}></div>
            </div>`}
      </dd></div>
      <div class="rg-kv-row"><dt>Password</dt><dd>
        <div class="rg-value-row">
          <span class="muted rg-value" title="Passwords are stored hashed and cannot be shown">Hidden</span>
          <${Button} size="sm" variant="secondary" onClick=${() => setPwOpen(true)}>
            ${reg.uid === 0 ? 'Set SuperUser password…' : 'Set new password…'}</${Button}>
        </div>
      </dd></div>
    </dl>

    ${reg.uid > 0
      ? html`<section class="rg-danger" aria-label="Danger zone">
          <h3 class="rg-section-title">Danger</h3>
          <${Button} variant="danger" busy=${busy === 'delete'} onClick=${doDelete}>Delete registration…</${Button}>
        </section>`
      : null}
    <${PasswordSheet} sid=${sid} reg=${reg} open=${pwOpen} onClose=${() => setPwOpen(false)} />
  </div>`;
}

// ---------------------------------------------------------------- page

/** @param {{params: {sid: number, uid: number}}} props */
export default function RegistrationPage({ params }) {
  const { sid, uid } = params;
  return html`<div class="page rg-page rg-page-narrow">
    <a class="rg-crumb" href=${`/s/${sid}/users`}>← Users</a>
    <${RegistrationDetail} sid=${sid} uid=${uid} />
  </div>`;
}
