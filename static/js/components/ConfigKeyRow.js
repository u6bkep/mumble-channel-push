// @ts-check
/**
 * ConfigKeyRow (spec C.9, page B.9): one per-server config key.
 *
 *   <ConfigKeyRow row=${ConfigRow} sid=${1} running=${bool} desktop=${bool}
 *     onSaved=${(row: ConfigRow) => ...}            the PUT/DELETE response replaces the row
 *     onDirtyChange=${(key, dirty) => ...}?         page-level leave guard
 *     cert=${CertificateInfo|null}?                 summary for the managed `certificate` row
 *     allowHtml=${bool}?                            html rows warn when false
 *     forceOpen=${bool}? />                         phone: start expanded (e.g. a filter hit)
 *
 * The row holds its own draft, dirty, saving and error state. The editor is chosen by
 * `row.type` only; there is no per-key logic except the `managed` keys (`boot` gets an
 * immediate toggle, `certificate` a summary linking to the Certificate page).
 *
 * Saving: Save sends `PUT /servers/:sid/config/:key {value}` (an explicit override, even
 * when it equals the default). Reset sends `DELETE`, which drops the override; it is
 * undoable from the toast (Undo re-PUTs the previous override). An empty draft is never
 * PUT (the backend rejects it): for `tribool` the "unset" choice is a Reset; for the
 * other types the row says to use Reset.
 *
 * Layout: phone rows are collapsed (label, key, badges, a one-line preview, secrets
 * masked) and expand in place; desktop rows are always open, as a three-column grid.
 *
 * Fetches only through its own actions (save, reset, boot toggle). The `channel` editor
 * shows the channel's name from the live store and picks with F3's ChannelPicker.
 */
import { html, useState, useEffect, useRef } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useChannels } from '../lib/store.js';
import { formatDate } from '../lib/format.js';
import { Badge } from './Badge.js';
import { Button, cx } from './Button.js';
import { TextInput } from './TextInput.js';
import { NumberInput } from './NumberInput.js';
import { Textarea } from './Textarea.js';
import { Segmented } from './Segmented.js';
import { Switch } from './Switch.js';
import { PasswordField } from './PasswordField.js';
import { HtmlPreview } from './HtmlPreview.js';
import { ChannelPicker } from './ChannelPicker.js';
import { toast } from './Toast.js';
import { describeError } from './ErrorState.js';

/** @typedef {import('../lib/types.js').ConfigRow} ConfigRow */
/** @typedef {import('../lib/types.js').CertificateInfo} CertificateInfo */

// ---------------------------------------------------------------- badges and texts

/** Apply-class badge and explanation. `unknown` is the class of `other` rows. */
export const APPLY = {
  live: { label: 'LIVE', kind: 'ok', icon: '', text: 'Applies immediately.' },
  new_connections: {
    label: 'NEW CONNECTIONS', kind: 'accent', icon: '',
    text: 'Applies to clients that connect after the change; connected clients keep the old value.',
  },
  restart: {
    label: 'RESTART', kind: 'warn', icon: '⟳',
    text: 'Read only when the server starts: saved now, applies after a restart.',
  },
  lost_on_restart: {
    label: 'LOST ON RESTART', kind: 'warn', icon: '⚠',
    text: 'Applies immediately, but Mumble does not read the saved value when the server starts, so it is lost on restart.',
  },
  broken: {
    label: 'BROKEN', kind: 'danger', icon: '⚠',
    text: 'This Mumble version mishandles this key; see the note.',
  },
  managed: { label: 'MANAGED', kind: 'neutral', icon: '', text: 'Managed elsewhere in the panel.' },
  read_only: { label: 'READ ONLY', kind: 'neutral', icon: '', text: 'Cannot be changed per server.' },
  unknown: {
    label: 'UNKNOWN', kind: 'neutral', icon: '',
    text: 'Not in the panel’s catalog: the panel does not know whether or when Mumble reads it.',
  },
};

/** @param {string} apply */
function applyInfo(apply) {
  return /** @type {any} */ (APPLY)[apply] || { label: apply.toUpperCase(), kind: 'neutral', icon: '', text: '' };
}

/** @param {ConfigRow} row */
export function isCustom(row) {
  return row.source === 'override';
}

/** The value the editor starts from: the override, else the effective (default) value. @param {ConfigRow} row */
export function baselineOf(row) {
  return isCustom(row) ? (row.value ?? '') : (row.effective ?? '');
}

/** One-line rendering of a long or multi-line value. @param {string} s @param {number} [n] */
export function oneLine(s, n = 80) {
  const first = String(s ?? '').split('\n').find((l) => l.trim() !== '') || '';
  const multi = String(s ?? '').trim().includes('\n');
  const t = first.length > n ? first.slice(0, n - 1) + '…' : first;
  return multi && !t.endsWith('…') ? t + ' …' : t;
}

/** Visible text of an HTML fragment (for the collapsed preview only; never rendered as HTML). @param {string} s */
function htmlText(s) {
  return String(s ?? '').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
}

/** Message for a failed write: the field error (details.fields.value / .key / [key]) or the message. */
function writeError(e, key) {
  const ex = /** @type {any} */ (e);
  const f = (ex && ex.details && ex.details.fields) || {};
  const m = f.value || f[key] || f.key;
  if (m) return String(m);
  const d = describeError(e);
  return d.message || d.title;
}

/** Client-side check; the backend re-validates. Returns an error string or null. */
function localError(row, draft) {
  if (draft === '') return null;
  if (row.type === 'int' || row.type === 'port' || row.type === 'channel') {
    if (!/^-?\d+$/.test(draft.trim())) return 'Must be a whole number';
    const n = Number(draft);
    // Mumble stores ints as 32-bit; the backend's bounds default to the i32 range.
    if (row.min == null && n < -2147483648) return 'Must be at least -2147483648';
    if (row.max == null && n > 2147483647) return 'Must be at most 2147483647';
    if (row.min != null && n < row.min) return row.max != null ? `Must be between ${row.min} and ${row.max}` : `Must be at least ${row.min}`;
    if (row.max != null && n > row.max) return row.min != null ? `Must be between ${row.min} and ${row.max}` : `Must be at most ${row.max}`;
  }
  return null;
}

/** JS RegExp parse of a Qt pattern: a warning only (the dialects differ). @param {string} p */
function regexWarning(p) {
  try {
    new RegExp(p);
    return null;
  } catch (e) {
    return /** @type {any} */ (e).message || 'invalid pattern';
  }
}

const MASK = '••••••';

// ---------------------------------------------------------------- channel editor

/**
 * `channel` editor: the current channel's name and a button opening F3's ChannelPicker.
 * Falls back to a number input when the store has no channels (server stopped, or no
 * snapshot yet).
 */
function ChannelEditor({ sid, value, onChange, error, label }) {
  const channels = useChannels(sid);
  const [open, setOpen] = useState(false);
  const name = useChannelName(sid, value);
  if (!channels || channels.size === 0) {
    return html`<${NumberInput} value=${value === '' ? null : Number(value)} min=${0} error=${error}
      help="Channel id (the channel list is shown while the server is running)"
      onChange=${(n) => onChange(n == null ? '' : String(n))} aria-label="Channel id" />`;
  }
  return html`<div class="cfg-channel">
    <span class=${cx('cfg-channel-name', !name && 'muted')}>${name || (value === '' ? 'none' : `#${value} (no such channel)`)}</span>
    <${Button} size="sm" variant="secondary" onClick=${() => setOpen(true)} aria-label=${`Choose ${label}`}>Choose…</${Button}>
    ${error ? html`<div class="field-error"><span aria-hidden="true">⚠ </span>${error}</div>` : null}
    <${ChannelPicker} sid=${sid} open=${open} onClose=${() => setOpen(false)} value=${value === '' ? undefined : Number(value)}
      title=${`${label}: choose a channel`} onPick=${(/** @type {number} */ cid) => onChange(String(cid))} />
  </div>`;
}

/** Channel name for a cid string, from the store. */
function useChannelName(sid, cid) {
  const channels = useChannels(sid);
  if (!channels || cid === '') return null;
  const c = channels.get(Number(cid));
  return c ? (c.id === 0 ? `${c.name || 'Root'} (root)` : c.name) : null;
}

// ---------------------------------------------------------------- the row

/**
 * @param {{row: ConfigRow, sid: number, running?: boolean, desktop?: boolean,
 *   onSaved: (row: ConfigRow) => void, onDirtyChange?: (key: string, dirty: boolean) => void,
 *   cert?: CertificateInfo|null, allowHtml?: boolean, forceOpen?: boolean}} props
 */
export function ConfigKeyRow(props) {
  const { row } = props;
  if (row.apply === 'managed' || row.apply === 'read_only') return html`<${ManagedRow} ...${props} />`;
  return html`<${EditableRow} ...${props} />`;
}

function Badges({ row, running }) {
  const a = applyInfo(row.apply);
  const custom = isCustom(row);
  const same = custom && row.value === row.default;
  const stoppedApply = !running && row.apply !== 'managed' && row.apply !== 'read_only';
  return html`<span class="cfg-badges">
    ${custom
      ? html`<${Badge} kind="accent" title=${same ? 'Explicit override, currently equal to the default' : 'Set for this server'}>
          CUSTOM${same ? ' (same as default)' : ''}</${Badge}>`
      : html`<${Badge} kind="neutral" title="Not set for this server: the default applies">default</${Badge}>`}
    ${stoppedApply
      ? html`<${Badge} kind="neutral" icon="⏵" title="The server is stopped">applies at next start</${Badge}>`
      : html`<${Badge} kind=${a.kind} icon=${a.icon || null} title=${a.text}>${a.label}</${Badge}>`}
    ${running && row.pending_restart
      ? html`<${Badge} kind="warn" icon="⟳" title="Saved; the running server still uses the old value">saved, restart to apply</${Badge}>`
      : null}
  </span>`;
}

function Title({ row }) {
  return html`<span class="cfg-title"><span class="cfg-label">${row.label || row.key}</span>${row.label && row.label !== row.key
      ? html`<span class="cfg-key"> · <span class="mono">${row.key}</span></span>`
      : null}</span>`;
}

/** Default value, shown greyed. */
function DefaultText({ row }) {
  let d;
  if (row.type === 'secret') d = row.default ? MASK : '(none)';
  else if (row.type === 'tribool' && row.default === '') d = 'unset';
  else if (row.default === '') d = '(empty)';
  else if (row.type === 'html') d = oneLine(htmlText(row.default), 60) || '(markup only)';
  else d = oneLine(row.default, 60);
  return html`<span class="cfg-default" title=${row.type === 'secret' ? undefined : row.default}>Default: <span class="mono">${d}</span></span>`;
}

function Notes({ row, running }) {
  const a = applyInfo(row.apply);
  return html`<div class="cfg-notes">
    ${row.help ? html`<p class="cfg-help">${row.help}</p>` : null}
    <p class="cfg-apply-text">${running || row.apply === 'managed' ? a.text : 'The server is stopped: saved now, applies when it starts.'}</p>
    ${row.notes ? html`<p class="cfg-note"><span aria-hidden="true">ℹ </span>${row.notes}</p>` : null}
  </div>`;
}

// ---------------------------------------------------------------- editable rows

function EditableRow({ row, sid, running = true, desktop = false, onSaved, onDirtyChange, allowHtml = true, forceOpen = false }) {
  const base = baselineOf(row);
  const [draft, setDraft] = useState(base);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(/** @type {''|'save'|'reset'} */ (''));
  const [error, setError] = useState(/** @type {string|null} */ (null));
  const [external, setExternal] = useState(/** @type {string|null} */ (null));
  const [preview, setPreview] = useState(!desktop);
  const [sample, setSample] = useState('');
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const dirty = draft !== base;
  // Follow the server's value while the user has not edited; otherwise keep the draft and
  // say that the value changed underneath.
  const seenBase = useRef(base);
  useEffect(() => {
    if (seenBase.current === base) return;
    const wasDirty = draftRef.current !== seenBase.current;
    seenBase.current = base;
    if (!wasDirty) {
      setDraft(base);
      setExternal(null);
    } else if (draftRef.current !== base) {
      setExternal(base);
    } else {
      setExternal(null);
    }
  }, [base]);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (onDirtyChange) onDirtyChange(row.key, dirty);
  }, [dirty, row.key]);
  useEffect(() => () => {
    if (onDirtyChange) onDirtyChange(row.key, false);
  }, [row.key]);

  const path = `/servers/${sid}/config/${encodeURIComponent(row.key)}`;
  const name = row.label || row.key;
  const isOther = row.group === 'other';

  async function save() {
    if (draft === '') {
      if (isCustom(row)) return reset();
      return undefined;
    }
    setSaving('save');
    setError(null);
    try {
      const { data } = await api.put(path, { body: { value: draft } });
      setExternal(null);
      seenBase.current = baselineOf(data);
      setDraft(seenBase.current);
      onSaved(data);
      if (!desktop && mounted.current) setOpen(false);
      toast(`Saved ${name}${running && data.pending_restart ? '; restart to apply' : ''}`, { kind: 'success' });
    } catch (e) {
      const m = writeError(e, row.key);
      if (mounted.current) setError(m);
      toast(`Could not save ${name}: ${m}`, { kind: 'error' });
    } finally {
      if (mounted.current) setSaving('');
    }
    return undefined;
  }

  async function reset() {
    const prev = row.value;
    setSaving('reset');
    setError(null);
    try {
      const { data } = await api.del(path);
      setExternal(null);
      seenBase.current = baselineOf(data);
      setDraft(seenBase.current);
      onSaved(data);
      toast(isOther ? `Deleted ${row.key}` : `Reset ${name} to default`, {
        kind: 'success',
        undo: prev != null && prev !== ''
          ? async () => {
              const { data: back } = await api.put(path, { body: { value: prev } });
              onSaved(back);
            }
          : undefined,
      });
    } catch (e) {
      const m = writeError(e, row.key);
      if (mounted.current) setError(m);
      toast(`Could not ${isOther ? 'delete' : 'reset'} ${name}: ${m}`, { kind: 'error' });
    } finally {
      if (mounted.current) setSaving('');
    }
  }

  const discard = () => {
    setDraft(base);
    setError(null);
    setExternal(null);
  };

  const local = localError(row, draft);
  const fieldError = error || local;
  const emptyBlocked = draft === '' && row.type !== 'tribool';
  const canSave = dirty && !local && !saving && !(emptyBlocked && !isCustom(row));
  const saveLabel = draft === '' && isCustom(row) ? (isOther ? 'Delete' : 'Reset to default') : 'Save';
  const onDraft = (/** @type {string} */ v) => {
    setDraft(v);
    if (error) setError(null);
  };

  // ------------------------------------------------------------ editor by type
  const t = row.type;
  const multiline = (t === 'string' || t === 'raw' || t === 'path') && (base.includes('\n') || draft.includes('\n'));
  const fid = `cfg-${sid}-${row.key}`;
  let editor;
  /** @type {any} */
  let extra = null;
  if (t === 'bool') {
    editor = html`<${Switch} id=${fid} checked=${draft === 'true'} label=${draft === 'true' ? 'On' : 'Off'}
      onChange=${(b) => onDraft(b ? 'true' : 'false')} error=${fieldError} />`;
  } else if (t === 'tribool') {
    editor = html`<${Segmented} id=${fid} size="sm" aria-label=${name} value=${draft} onChange=${onDraft} error=${fieldError}
      options=${[
        { value: '', label: row.default === '' ? 'unset' : `default (${row.default})`, title: 'No override: the default applies' },
        { value: 'true', label: 'true' },
        { value: 'false', label: 'false' },
      ]} />`;
  } else if (t === 'int' || t === 'port') {
    editor = html`<${NumberInput} id=${fid} value=${draft === '' || !/^-?\d+$/.test(draft) ? null : Number(draft)}
      min=${row.min ?? undefined} max=${row.max ?? undefined} error=${fieldError} aria-label=${name}
      onChange=${(n) => onDraft(n == null ? '' : String(Math.trunc(n)))} />`;
  } else if (t === 'secret') {
    editor = html`<${PasswordField} id=${fid} label=${null} aria-label=${name} value=${draft} onChange=${onDraft} error=${fieldError}
      autocomplete="new-password" placeholder=${row.default ? undefined : 'not set'} />`;
  } else if (t === 'html') {
    editor = html`<${Textarea} id=${fid} value=${draft} onChange=${onDraft} rows=${desktop ? 3 : 5} mono error=${fieldError}
      aria-label=${name} spellcheck=${false} />`;
    extra = html`<div class="cfg-extra">
      ${!allowHtml && draft.trim()
        ? html`<p class="cfg-warn" role="note"><span aria-hidden="true">⚠ </span>HTML is off on this server (allowhtml is false): clients show this markup as plain text.</p>`
        : null}
      <${Button} size="sm" variant="ghost" aria-expanded=${String(preview)} onClick=${() => setPreview((p) => !p)}>
        ${preview ? 'Hide preview' : 'Show preview'}</${Button}>
      ${preview ? html`<${HtmlPreview} html=${draft} maxHeight=${240} title=${`${name} preview`} />` : null}
    </div>`;
  } else if (t === 'regex') {
    editor = html`<${TextInput} id=${fid} value=${draft} onChange=${onDraft} mono error=${fieldError} aria-label=${name}
      autocapitalize="off" autocomplete="off" spellcheck=${false} />`;
    const warn = draft ? regexWarning(draft) : null;
    let verdict = null;
    if (sample && !warn) {
      let ok = false;
      try {
        ok = new RegExp(`^(?:${draft})$`).test(sample);
      } catch (_) {
        ok = false;
      }
      verdict = ok
        ? html`<span class="cfg-match is-ok"><span aria-hidden="true">✓ </span>matches</span>`
        : html`<span class="cfg-match is-bad"><span aria-hidden="true">✗ </span>does not match</span>`;
    }
    extra = html`<div class="cfg-extra">
      ${warn
        ? html`<p class="cfg-warn" role="note"><span aria-hidden="true">⚠ </span>JavaScript cannot parse this pattern (${warn}). Mumble uses Qt’s dialect, so it may still be valid there.</p>`
        : null}
      <div class="cfg-test">
        <${TextInput} value=${sample} onChange=${setSample} placeholder="Test a name" aria-label=${`Test a name against ${name}`}
          autocapitalize="off" autocomplete="off" spellcheck=${false} />
        ${verdict}
      </div>
      <p class="cfg-hint">The whole name must match. Tested with JavaScript regular expressions, which differ from Qt’s in places.</p>
    </div>`;
  } else if (t === 'channel') {
    editor = html`<${ChannelEditor} sid=${sid} value=${draft} onChange=${onDraft} error=${fieldError} label=${name} />`;
  } else if (multiline) {
    editor = html`<${Textarea} id=${fid} value=${draft} onChange=${onDraft} rows=${6} mono error=${fieldError}
      aria-label=${name} spellcheck=${false} />`;
  } else {
    editor = html`<${TextInput} id=${fid} value=${draft} onChange=${onDraft} error=${fieldError} aria-label=${name}
      mono=${t === 'path' || t === 'raw'} autocapitalize="off" autocomplete="off" spellcheck=${false} />`;
  }

  const actions = html`<div class="cfg-actions">
    ${isCustom(row) && !(dirty && draft === '')
      ? html`<${Button} size="sm" variant=${isOther ? 'danger' : 'secondary'} busy=${saving === 'reset'} disabled=${!!saving}
          onClick=${reset}>${isOther ? 'Delete' : 'Reset to default'}</${Button}>`
      : null}
    ${dirty ? html`<${Button} size="sm" variant="ghost" disabled=${!!saving} onClick=${discard}>Discard</${Button}>` : null}
    ${dirty || !desktop
      ? html`<${Button} size="sm" variant="primary" busy=${saving === 'save'} disabled=${!canSave} onClick=${save}>${saveLabel}</${Button}>`
      : null}
  </div>`;

  const status = html`
    ${emptyBlocked && dirty
      ? html`<p class="cfg-hint">An empty value means “use the default”${isCustom(row) ? `: ${saveLabel} removes the override.` : '.'}</p>`
      : null}
    ${external != null
      ? html`<p class="cfg-warn" role="status"><span aria-hidden="true">⚠ </span>Changed elsewhere while you were editing (now
          ${row.type === 'secret' ? ' a different value' : html` <span class="mono">${oneLine(external, 40) || '(empty)'}</span>`}). Save to overwrite or Discard.</p>`
      : null}`;

  if (desktop) {
    return html`<div class=${cx('cfg-row', 'is-desktop', dirty && 'is-dirty')} data-key=${row.key}>
      <div class="cfg-row-head">
        <${Title} row=${row} />
        <${Badges} row=${row} running=${running} />
        <${Notes} row=${row} running=${running} />
      </div>
      <div class="cfg-row-edit">
        ${editor}
        <${DefaultText} row=${row} />
        ${extra}
        ${status}
      </div>
      ${actions}
    </div>`;
  }

  const expanded = open || forceOpen || dirty || !!error;
  const previewText = rowPreview(row);
  return html`<div class=${cx('cfg-row', 'is-phone', expanded && 'is-open', dirty && 'is-dirty')} data-key=${row.key}>
    <button type="button" class="cfg-row-toggle" aria-expanded=${String(expanded)} onClick=${() => {
      if (expanded && (dirty || error)) return; // keep unsaved edits visible
      setOpen(!expanded);
    }}>
      <span class="cfg-row-top"><${Title} row=${row} /><span class="cfg-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span></span>
      <${Badges} row=${row} running=${running} />
      ${expanded ? null : html`<${RowPreview} row=${row} sid=${sid} text=${previewText} />`}
    </button>
    ${expanded
      ? html`<div class="cfg-row-body">
          ${editor}
          <${DefaultText} row=${row} />
          ${extra}
          ${status}
          <${Notes} row=${row} running=${running} />
          ${actions}
        </div>`
      : null}
  </div>`;
}

/** Collapsed one-line preview text (channel names are resolved in RowPreview). @param {ConfigRow} row */
function rowPreview(row) {
  const v = row.effective ?? '';
  switch (row.type) {
    case 'secret':
      return v ? `${MASK}  (tap to reveal)` : 'not set';
    case 'bool':
      return v === 'true' ? 'On' : v === 'false' ? 'Off' : v;
    case 'tribool':
      return v === '' ? 'unset' : v;
    case 'html':
      return oneLine(htmlText(v)) || (v ? '(markup only)' : '(empty)');
    default:
      return v === '' ? '(empty)' : oneLine(v);
  }
}

function RowPreview({ row, sid, text }) {
  const chan = useChannelName(sid, row.type === 'channel' ? (row.effective ?? '') : '');
  const shown = row.type === 'channel' && row.effective !== '' ? (chan ? `${chan}` : `#${row.effective}`) : text;
  const muted = text === '(empty)' || text === 'not set' || text === 'unset';
  return html`<span class=${cx('cfg-preview', row.type !== 'html' && row.type !== 'bool' && 'mono', muted && 'muted')}>${shown}</span>`;
}

// ---------------------------------------------------------------- managed rows

function ManagedRow({ row, sid, running = true, desktop = false, onSaved, cert = null }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  let control;
  if (row.key === 'boot') {
    const on = (row.effective ?? '') !== 'false';
    const toggle = async (/** @type {boolean} */ b) => {
      setBusy(true);
      try {
        const { data } = await api.put(`/servers/${sid}/config/boot`, { body: { value: b ? 'true' : 'false' } });
        onSaved(data);
        toast(b ? 'Starts on daemon boot' : 'Does not start on daemon boot', { kind: 'success' });
      } catch (e) {
        toast(`Could not change ${row.label || row.key}: ${writeError(e, row.key)}`, { kind: 'error' });
      } finally {
        if (mounted.current) setBusy(false);
      }
    };
    control = html`<div class="cfg-managed-control">
      <span>Start on daemon boot: <strong>${on ? 'yes' : 'no'}</strong></span>
      <${Switch} checked=${on} disabled=${busy} onChange=${toggle} aria-label="Start on daemon boot" />
    </div>`;
  } else if (row.key === 'certificate') {
    let summary;
    if (!cert) summary = isCustom(row) ? 'Custom certificate' : 'Daemon default certificate';
    else if (cert.parse_error && cert.not_after == null) summary = cert.source === 'server' ? `Custom certificate (unreadable: ${cert.parse_error})` : 'No certificate configured';
    else summary = `${cert.source === 'server' ? 'Custom certificate' : 'Daemon default certificate'} (expires ${formatDate(cert.not_after)})`;
    control = html`<div class="cfg-managed-control">
      <span>${summary}</span>
      <a class="btn btn-secondary btn-sm" href=${`/s/${sid}/certificate`}>Certificate page<span aria-hidden="true"> →</span></a>
    </div>`;
  } else {
    const v = row.type === 'secret' ? (row.effective ? MASK : 'not set') : oneLine(row.effective ?? '') || '(empty)';
    control = html`<div class="cfg-managed-control"><span class="mono">${v}</span></div>`;
  }

  return html`<div class=${cx('cfg-row', 'is-managed', desktop ? 'is-desktop' : 'is-phone')} data-key=${row.key}>
    <div class="cfg-row-head">
      <${Title} row=${row} />
      <${Badges} row=${row} running=${running} />
      ${desktop ? html`<${Notes} row=${row} running=${running} />` : null}
    </div>
    <div class="cfg-row-edit">${control}</div>
    ${desktop ? null : html`<${Notes} row=${row} running=${running} />`}
  </div>`;
}

export default ConfigKeyRow;
