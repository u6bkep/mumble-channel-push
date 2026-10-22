// @ts-check
/**
 * Register a user (`/s/:sid/users/new`, spec B.6 "Register", task F6).
 *
 * POST /servers/:sid/registrations {name, password?, email?, comment?} -> 201 Registration,
 * then replace this page with the new registration's detail page.
 * The name is checked (advisory only) against the server's effective `username` pattern and
 * against the cached registration list; the server is authoritative and its 422
 * `invalid_input` on `name` is shown as "Name invalid or already taken".
 *
 * Deviation from B.6: this is a page, not a full-screen Sheet, because it has its own route
 * (a Sheet would push a second history entry for the same URL). At phone width it fills the
 * screen the same way.
 */
import { html, useState, useEffect, useMemo } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { getRegistrations, invalidateRegistrations, useServer } from '../lib/store.js';
import { navigate } from '../lib/router.js';
import { useServerConf, compileNameRule, nameWarning, errText } from './user.js';
import { Button } from '../components/Button.js';
import { TextInput } from '../components/TextInput.js';
import { Textarea } from '../components/Textarea.js';
import { PasswordField } from '../components/PasswordField.js';
import { HtmlPreview } from '../components/HtmlPreview.js';
import { toast } from '../components/Toast.js';

/** @typedef {import('../lib/types.js').RegistrationListItem} RegistrationListItem */

/** @param {{params: {sid: number}}} props */
export default function UserNewPage({ params }) {
  const sid = params.sid;
  const st = useServer(sid);
  const conf = useServerConf(sid);
  const rule = useMemo(() => compileNameRule(conf && conf.username), [conf && conf.username]);
  const [form, setForm] = useState({ name: '', password: '', email: '', comment: '' });
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [existing, setExisting] = useState(/** @type {RegistrationListItem[]|null} */ (null));

  useEffect(() => {
    let live = true;
    getRegistrations(sid).then((d) => live && setExisting(d.users || []), () => {});
    return () => {
      live = false;
    };
  }, [sid]);

  /** @param {keyof typeof form} k */
  const set = (k) => (/** @type {string} */ v) => {
    setForm((f) => ({ ...f, [k]: v }));
    if (errors[k]) setErrors((e) => ({ ...e, [k]: '' }));
  };

  const trimmed = form.name.trim();
  const taken = useMemo(() => {
    if (!existing || !trimmed) return null;
    const lower = trimmed.toLowerCase();
    return existing.find((u) => u.name.toLowerCase() === lower) || null;
  }, [existing, trimmed]);
  const warning = taken ? `Already registered as #${taken.uid}.` : nameWarning(rule, form.name);

  /** @param {Event} e */
  const submit = async (e) => {
    e.preventDefault();
    if (!trimmed) {
      setErrors({ name: 'A name is required.' });
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.post(`/servers/${sid}/registrations`, {
        body: {
          name: trimmed,
          password: form.password || null,
          email: form.email.trim() || null,
          comment: form.comment || null,
        },
      });
      invalidateRegistrations(sid);
      toast(`Registered ${data.name} (#${data.uid})`, { kind: 'success' });
      navigate(`/s/${sid}/users/${data.uid}`, { replace: true });
    } catch (ex) {
      const a = /** @type {any} */ (ex);
      const f = a.fields || {};
      if (a.code === 'invalid_input' && Object.keys(f).length) {
        setErrors({ ...f, ...(f.name ? { name: 'Name invalid or already taken' } : {}) });
      }
      toast(`Not registered: ${f.name ? 'name invalid or already taken' : errText(a)}`, { kind: 'error' });
      setBusy(false);
    }
  };

  return html`<div class="page rg-page rg-page-narrow">
    <a class="rg-crumb" href=${`/s/${sid}/users`}>← Users</a>
    <h2 class="rg-title">Register user <span class="rg-title-sub">· ${st ? st.server.name : `Server ${sid}`}</span></h2>
    <form class="card stack rg-form" onSubmit=${submit} novalidate>
      <${TextInput} label="Name" required value=${form.name} onChange=${set('name')} error=${errors.name || null}
        help=${warning ? html`<span class="rg-warn">⚠ ${warning}</span>` : null}
        autocomplete="off" autocapitalize="off" spellcheck=${false} inputRef=${(/** @type {any} */ el) => {
          if (el && !el.dataset.rgFocused) {
            el.dataset.rgFocused = '1';
            el.focus();
          }
        }} />
      <${PasswordField} label="Password" value=${form.password} onChange=${set('password')} generate=${true}
        error=${errors.password || null}
        help="Optional. Users with a certificate bound can log in without one. Copy it now: it cannot be shown later." />
      <${TextInput} label="Email" type="email" value=${form.email} onChange=${set('email')} error=${errors.email || null}
        autocomplete="off" help="Optional. Informational only." />
      <div class="stack-sm">
        ${preview
          ? html`<div class="field"><div class="field-label-row"><span class="field-label">Comment preview</span></div>
              <${HtmlPreview} html=${form.comment} title="Comment preview" /></div>`
          : html`<${Textarea} label="Comment" value=${form.comment} onChange=${set('comment')} rows=${4} mono
              error=${errors.comment || null} help="Optional. HTML." />`}
        <div><${Button} size="sm" variant="ghost" onClick=${() => setPreview((p) => !p)}
          disabled=${!form.comment && !preview}>${preview ? 'Edit comment' : 'Preview comment'}</${Button}></div>
      </div>
      <div class="rg-actions">
        <${Button} type="submit" variant="primary" busy=${busy}>Register</${Button}>
        <${Button} variant="secondary" href=${`/s/${sid}/users`} disabled=${busy}>Cancel</${Button}>
      </div>
    </form>
  </div>`;
}
