// @ts-check
/**
 * BanForm (spec C.10, validation per B.8). A form only: it never calls the API itself.
 * The parent renders it inside a Sheet and performs the request in `onSubmit`.
 *
 *   <BanForm mode="create"|"edit"|"fromSession"
 *     initial=${Ban|Partial<BanInput>}?      // edit: the Ban being edited (required);
 *                                            // create: optional prefill
 *     session=${{session, name, address?, cert?}}?   // fromSession only (required there)
 *     onSubmit=${(body) => Promise}          // body: BanInput (create/edit) or SessionBanInput
 *     onCancel=${() => void}?                // shows a Cancel button
 *     onRemove=${() => void}?                // edit only: shows a Remove button
 *     banner=${vnode}?                       // shown at the top (e.g. the page's 412 notice)
 *     submitLabel="…"?                       // overrides the default button label
 *   />
 *
 * Bodies produced:
 *   create      BanInput {address: "cidr"|null, name, hash, reason, start: null, duration}
 *   edit        BanInput with start = initial.start (the ban keeps its start; the end time
 *               the user picked is converted to duration = end - start)
 *   fromSession SessionBanInput {by_address, address_prefix, by_cert, name, reason, duration, kick}
 *               for POST /servers/:sid/sessions/:session/ban (no If-Match).
 *
 * `session` (fromSession): any object with `session`, `name`, `address` (a LiveUser with admin
 * fields works) plus `cert`: the SessionDetail cert object ({sha1, ...}), `null` when the user
 * has no certificate (the "by certificate" box is disabled), or `undefined` when not loaded
 * yet (the box is enabled but unchecked; the backend answers 422 no_certificate if there is
 * none). `address` missing or empty disables "by IP address".
 *
 * The form's state resets when mode, session.session or initial.id changes. Values from a
 * changed `initial`/`session` object with the same identity are NOT picked up (the form keeps
 * what the user typed); give it a new `key` to force that.
 *
 * Submitting: while the onSubmit promise is pending the submit button is busy and the form is
 * locked. If it resolves, the parent is expected to close the form. If it rejects with an
 * ApiError, the form stays open with its values and shows the error: `invalid_input`
 * field errors are mapped onto the fields (address, hash, name, reason, start/duration,
 * by_address, by_cert, address_prefix), `no_certificate` onto "by certificate", anything else
 * as a form-level message. Reject with an error carrying `silent: true` when the parent
 * already shows its own UI for the failure (e.g. a conflict banner via `banner`).
 *
 * Validation (B.8): at least one of address or certificate hash; `/0` is blocked ("This would
 * ban everyone"); a prefix that is not a multiple of 8 warns that Mumble 1.5 may round it down
 * (unverified murmur bug, ice §B Bans). Address parsing handles IPv4, IPv6 (with "::" and an
 * embedded IPv4 tail) and CIDR prefixes, and previews the network with host bits cleared.
 *
 * Also exported: parseCidr(text) and describeRange(parsed), used by the bans page.
 */
import { html, useMemo, useRef, useState } from '../../vendor/preact-htm.mjs';
import { Button, cx } from './Button.js';
import { TextInput } from './TextInput.js';
import { NumberInput } from './NumberInput.js';
import { Select } from './Select.js';
import { Checkbox } from './Checkbox.js';
import { describeError } from './ErrorState.js';
import { formatAddress, formatDateTime, formatAbsolute, formatDuration, nowSecs, shortHash } from '../lib/format.js';

/** @typedef {import('../lib/types.js').Ban} Ban */
/** @typedef {import('../lib/types.js').BanInput} BanInput */
/** @typedef {import('../lib/types.js').SessionBanInput} SessionBanInput */

// ------------------------------------------------------------------ styles

const CSS = `
.ban-form { display: flex; flex-direction: column; gap: 14px; }
.ban-form .field { margin: 0; }
.ban-form-note { font-size: 0.875rem; color: var(--muted-color); margin: 0; }
.ban-form-preview { display: block; overflow-wrap: anywhere; }
.ban-form-warn {
  display: block; margin-top: 6px; padding: 6px 8px; border-radius: var(--radius);
  background: var(--warn-bg); color: var(--warn); font-weight: 600; border: 1px solid currentColor;
}
.ban-form-error {
  padding: 10px 12px; border-radius: var(--radius); border: 1px solid currentColor;
  background: var(--danger-bg); color: var(--error-color); font-weight: 600;
}
.ban-form-error p { margin: 4px 0 0; font-weight: 400; }
.ban-form-sub { margin-left: 30px; }
.ban-form-group { display: flex; flex-direction: column; gap: 4px; }
.ban-form-target { font-family: var(--font-mono); overflow-wrap: anywhere; }
.ban-form-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding-top: 4px; }
.ban-form-actions .grow { flex: 1 1 auto; }
`;

let stylesAdopted = false;
/** Page-local styles through a constructed stylesheet (allowed by the CSP, see HtmlPreview). */
function adoptStyles() {
  if (stylesAdopted) return;
  stylesAdopted = true;
  try {
    const s = new CSSStyleSheet();
    s.replaceSync(CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, s];
  } catch (e) {
    console.warn('BanForm: constructed stylesheets unavailable', e);
  }
}

// ------------------------------------------------------------------ address parsing

/**
 * @typedef {Object} ParsedCidr
 * @property {4|6} family
 * @property {number} prefix          in the family's own terms (IPv4 /24, IPv6 /48)
 * @property {number} max             32 or 128
 * @property {number[]} bytes         network address bytes (host bits cleared)
 * @property {string} network         formatted network address
 * @property {string} cidr            "network/prefix"
 * @property {boolean} hostBits       the input had host bits set (they are cleared)
 * @property {boolean} explicitPrefix the input carried a "/n"
 */

/** @param {string} s @returns {number[]|null} */
function parseV4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** @param {string} s @returns {number[]|null} 16 bytes */
function parseV6(s) {
  if (!s.includes(':')) return null;
  let tail4 = /** @type {number[]|null} */ (null);
  if (s.includes('.')) {
    const i = s.lastIndexOf(':');
    tail4 = parseV4(s.slice(i + 1));
    if (!tail4) return null;
    s = s.slice(0, i + 1) + '0:0'; // placeholder groups, replaced below
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  /** @param {string} h */
  const groups = (h) => (h === '' ? [] : h.split(':'));
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  for (const g of [...head, ...tail]) if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
  let all;
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    all = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    all = [...head, ...Array(fill).fill('0'), ...tail];
  }
  const bytes = [];
  for (const g of all) {
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail4) bytes.splice(12, 4, ...tail4);
  return bytes;
}

/** RFC 5952 text form. @param {number[]} b 16 bytes */
function formatV6(b) {
  const g = [];
  for (let i = 0; i < 16; i += 2) g.push((b[i] << 8) | b[i + 1]);
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = g.map((n) => n.toString(16));
  if (bestLen < 2) return hex.join(':');
  return hex.slice(0, best).join(':') + '::' + hex.slice(best + bestLen).join(':');
}

/** @param {number[]} bytes @param {number} prefix @param {boolean} ones set host bits instead of clearing */
function maskBytes(bytes, prefix, ones = false) {
  return bytes.map((v, i) => {
    const keep = Math.max(0, Math.min(8, prefix - i * 8));
    const m = keep === 0 ? 0 : (0xff << (8 - keep)) & 0xff;
    return ones ? (v & m) | (~m & 0xff) : v & m;
  });
}

/** @param {4|6} family @param {number[]} bytes */
function formatBytes(family, bytes) {
  return family === 4 ? bytes.join('.') : formatV6(bytes);
}

/**
 * Parse "a.b.c.d", "a.b.c.d/n", "v6", "v6/n". IPv4-mapped IPv6 with a prefix >= 96 is
 * turned into IPv4 terms, as the backend displays it (D.1).
 * @param {string} text
 * @returns {{ok: true, value: ParsedCidr} | {ok: false, error: string} | null} null for empty input
 */
export function parseCidr(text) {
  const raw = (text || '').trim();
  if (!raw) return null;
  const slash = raw.indexOf('/');
  const addrText = slash < 0 ? raw : raw.slice(0, slash);
  const prefixText = slash < 0 ? null : raw.slice(slash + 1);
  /** @type {4|6} */
  let family = 4;
  let bytes = parseV4(addrText);
  if (!bytes) {
    family = 6;
    bytes = parseV6(addrText);
  }
  if (!bytes) return { ok: false, error: 'Not an IP address or CIDR range' };
  let max = family === 4 ? 32 : 128;
  let prefix = max;
  if (prefixText !== null) {
    if (!/^\d{1,3}$/.test(prefixText)) return { ok: false, error: `Prefix must be a number from 1 to ${max}` };
    prefix = Number(prefixText);
    if (prefix > max) return { ok: false, error: `Prefix must be 1-${max} for an IPv${family} address` };
  }
  if (prefix === 0) return { ok: false, error: 'This would ban everyone' };
  // IPv4-mapped (::ffff:a.b.c.d) -> IPv4 terms.
  if (family === 6 && prefix >= 96 && bytes.slice(0, 10).every((v) => v === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    family = 4;
    bytes = bytes.slice(12);
    prefix -= 96;
    max = 32;
    if (prefix === 0) return { ok: false, error: 'This would ban every IPv4 address' };
  }
  const net = maskBytes(bytes, prefix);
  const network = formatBytes(family, net);
  return {
    ok: true,
    value: {
      family, prefix, max, bytes: net, network, cidr: `${network}/${prefix}`,
      hostBits: net.some((v, i) => v !== /** @type {number[]} */ (bytes)[i]), explicitPrefix: prefixText !== null,
    },
  };
}

/**
 * Human description of what a parsed range matches.
 * @param {ParsedCidr} p
 */
export function describeRange(p) {
  const hostBits = p.max - p.prefix;
  if (hostBits === 0) return `Matches the single address ${p.network}`;
  const last = formatBytes(p.family, maskBytes(p.bytes, p.prefix, true));
  const count = hostBits <= 24 ? (2 ** hostBits).toLocaleString('en-US') : `2^${hostBits}`;
  return `Matches ${p.network} – ${last} (${count} addresses)`;
}

/**
 * The B.8 non-byte-aligned warning, or null.
 * @param {number} prefix @param {4|6} family
 */
export function alignmentWarning(prefix, family) {
  if (prefix % 8 === 0) return null;
  const down = Math.floor(prefix / 8) * 8;
  if (down === 0) {
    return `Mumble 1.5 may round this down to /0, which would ban every ${family === 4 ? 'IPv4 ' : ''}address.`;
  }
  return `Mumble 1.5 may round this down to /${down}.`;
}

/** Strip separators from a pasted fingerprint. @param {string} s */
export function normalizeHash(s) {
  return (s || '').replace(/[\s:]/g, '').toLowerCase();
}

// ------------------------------------------------------------------ durations

const PRESETS = [
  { value: '1h', label: '1 hour', secs: 3600 },
  { value: '1d', label: '1 day', secs: 86400 },
  { value: '7d', label: '7 days', secs: 7 * 86400 },
  { value: '30d', label: '30 days', secs: 30 * 86400 },
  { value: 'perm', label: 'Permanent', secs: 0 },
  { value: 'custom', label: 'Custom end…', secs: null },
];

/** unix -> "YYYY-MM-DDTHH:MM" in local time (datetime-local value). @param {number} unix */
function toLocalInput(unix) {
  const d = new Date(unix * 1000);
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** @param {string} s @returns {number|null} */
function fromLocalInput(s) {
  if (!s) return null;
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** Map server field names onto form fields. */
const FIELD_MAP = /** @type {Record<string, string>} */ ({
  address: 'address', hash: 'hash', name: 'name', reason: 'reason', start: 'duration', duration: 'duration',
  by_address: 'byAddress', by_cert: 'byCert', address_prefix: 'prefix',
});

// ------------------------------------------------------------------ component

/**
 * @param {{mode?: 'create'|'edit'|'fromSession', initial?: any, session?: any,
 *   onSubmit: (body: BanInput|SessionBanInput) => Promise<any>, onCancel?: () => void,
 *   onRemove?: () => void, banner?: any, submitLabel?: string}} props
 */
export function BanForm(props) {
  // Reset all form state when the form's subject changes (another session or ban), even if
  // the parent re-renders the same element without a key.
  const p = props;
  const id = `${p.mode || 'create'}:${p.session ? p.session.session : ''}:${p.initial && p.initial.id ? p.initial.id : ''}`;
  return html`<${BanFormInner} key=${id} ...${p} />`;
}

/** @param {any} props */
function BanFormInner({ mode = 'create', initial = undefined, session = undefined, onSubmit, onCancel, onRemove, banner = null, submitLabel = undefined }) {
  adoptStyles();
  const init = initial || {};
  const isEdit = mode === 'edit';
  const isSession = mode === 'fromSession';
  const sessAddr = isSession && session && session.address ? formatAddress(String(session.address)) : '';
  const sessV6 = sessAddr.includes(':');
  const sessCert = isSession && session ? session.cert : undefined; // undefined = unknown

  const [address, setAddress] = useState(() => (init.address ? String(init.address) : ''));
  const [hash, setHash] = useState(() => init.hash || '');
  const [name, setName] = useState(() => (isSession ? (session && session.name) || '' : init.name || ''));
  const [reason, setReason] = useState(() => init.reason || '');
  const [preset, setPreset] = useState(() => {
    if (isEdit) return 'keep';
    const d = Number(init.duration) || 0;
    const p = PRESETS.find((x) => x.secs === d);
    return p ? p.value : d > 0 ? 'custom' : 'perm';
  });
  const [customEnd, setCustomEnd] = useState(() => {
    if (isEdit && init.duration > 0) return toLocalInput(init.start + init.duration);
    if (!isEdit && init.duration > 0) return toLocalInput(nowSecs() + init.duration);
    return toLocalInput(nowSecs() + 86400);
  });
  const [byAddress, setByAddress] = useState(() => !!sessAddr);
  const [prefix, setPrefix] = useState(/** @type {number|null} */ (sessV6 ? 128 : 32));
  const [byCert, setByCert] = useState(() => !!(sessCert && sessCert.sha1));
  const [kick, setKick] = useState(true);

  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverErrors, setServerErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [formError, setFormError] = useState(/** @type {{title: string, message: string}|null} */ (null));
  const busyRef = useRef(false);

  // ---- derived: address
  const parsed = useMemo(() => {
    if (isSession) return byAddress && sessAddr && prefix != null ? parseCidr(`${sessAddr}/${prefix}`) : null;
    return parseCidr(address);
  }, [isSession, address, byAddress, sessAddr, prefix]);
  const range = parsed && parsed.ok ? parsed.value : null;
  const addrError = parsed && !parsed.ok ? parsed.error : null;
  const warn = range ? alignmentWarning(range.prefix, range.family) : null;

  // ---- derived: hash
  const hashNorm = normalizeHash(hash);
  const hashError = !isSession && hashNorm && !/^[0-9a-f]{40}$/.test(hashNorm)
    ? `A certificate hash is 40 hex characters (this has ${hashNorm.length}${/[^0-9a-f]/.test(hashNorm) ? ', with non-hex characters' : ''})`
    : null;

  // ---- derived: duration
  const start = isEdit ? Number(init.start) : null;
  const now = nowSecs();
  /** @type {{duration: number|null, end: number|null, error: string|null}} */
  const dur = (() => {
    if (preset === 'keep') {
      const d = Number(init.duration) || 0;
      return { duration: d, end: d > 0 ? Number(init.start) + d : null, error: null };
    }
    if (preset === 'perm') return { duration: 0, end: null, error: null };
    let end;
    if (preset === 'custom') {
      end = fromLocalInput(customEnd);
      if (end == null) return { duration: null, end: null, error: 'Pick an end date and time' };
      if (end <= now) return { duration: null, end, error: 'The end must be in the future' };
    } else {
      const p = PRESETS.find((x) => x.value === preset);
      end = now + (p && p.secs ? p.secs : 0);
    }
    const base = start != null ? start : now;
    const d = end - base;
    if (d > 2147483647) return { duration: null, end, error: 'That is too far in the future' };
    return { duration: d, end, error: null };
  })();

  // ---- validation
  /** @type {Record<string, string>} */
  const errors = {};
  if (isSession) {
    if (byAddress) {
      const max = sessV6 ? 128 : 32;
      if (prefix == null || !Number.isInteger(prefix) || prefix < 0 || prefix > max) errors.prefix = `Prefix must be 1-${max}`;
      else if (addrError) errors.prefix = addrError;
    }
    if (!byAddress && !byCert) errors.byAddress = 'Choose IP address, certificate, or both';
  } else {
    if (addrError) errors.address = addrError;
    if (hashError) errors.hash = hashError;
    if (!address.trim() && !hashNorm) errors.address = 'Give an address range or a certificate hash';
  }
  if (dur.error) errors.duration = dur.error;
  const valid = Object.keys(errors).length === 0;

  // Live errors: hard blocks (/0, bad prefix, bad hash) show at once; "missing" ones after a submit.
  /** @param {string} k */
  const err = (k) => {
    if (serverErrors[k]) return serverErrors[k];
    const e = errors[k];
    if (!e) return null;
    if (submitted) return e;
    if (k === 'address') return address.trim() ? e : null;
    if (k === 'hash' || k === 'prefix' || k === 'duration') return e;
    return null;
  };

  /** @param {string} k @param {(v: any) => void} set */
  const edit = (k, set) => (/** @type {any} */ v) => {
    set(v);
    if (serverErrors[k] || (k === 'hash' && serverErrors.address) || (k === 'address' && serverErrors.hash)) {
      setServerErrors((s) => {
        const n = { ...s };
        delete n[k];
        if (k === 'hash' || k === 'address') {
          delete n.address;
          delete n.hash;
        }
        if (k === 'byAddress' || k === 'byCert') {
          delete n.byAddress;
          delete n.byCert;
        }
        return n;
      });
    }
  };

  /** @returns {BanInput|SessionBanInput} */
  function buildBody() {
    if (isSession) {
      return {
        by_address: byAddress,
        address_prefix: byAddress ? prefix : null,
        by_cert: byCert,
        name: name.trim(),
        reason: reason.trim(),
        duration: /** @type {number} */ (dur.duration),
        kick,
      };
    }
    return {
      address: range ? range.cidr : null,
      name: name.trim(),
      hash: hashNorm,
      reason: reason.trim(),
      start: isEdit ? start : null,
      duration: /** @type {number} */ (dur.duration),
    };
  }

  /** @param {Event} e */
  async function submit(e) {
    e.preventDefault();
    if (busyRef.current) return;
    setSubmitted(true);
    if (!valid) return;
    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    setServerErrors({});
    try {
      await onSubmit(buildBody());
    } catch (x) {
      const ex = /** @type {any} */ (x);
      if (!(ex && ex.silent)) {
        if (ex && ex.code === 'invalid_input' && ex.details && ex.details.fields) {
          /** @type {Record<string, string>} */
          const m = {};
          const unmapped = [];
          for (const [k, v] of Object.entries(ex.details.fields)) {
            const f = FIELD_MAP[k];
            if (f) m[f] = String(v);
            else unmapped.push(`${k}: ${v}`);
          }
          // The session form has no address/hash fields: show those on the checkboxes.
          if (isSession) {
            if (m.address) m.byAddress = m.address;
            if (m.hash) m.byCert = m.hash;
          }
          setServerErrors(m);
          if (unmapped.length) setFormError({ title: 'Invalid input', message: unmapped.join('; ') });
        } else if (ex && ex.code === 'no_certificate') {
          setServerErrors({ byCert: 'This user has no certificate' });
        } else {
          setFormError(describeError(ex));
        }
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  // ---- duration UI
  const presetOptions = isEdit
    ? [{ value: 'keep', label: init.duration > 0 ? 'Keep current end' : 'Keep (permanent)' }, ...PRESETS]
    : PRESETS;
  const endText = dur.end == null
    ? (dur.duration === 0 ? 'Never expires' : null)
    : `Ends ${formatDateTime(dur.end)} (${dur.end > now ? 'in ' + formatDuration(dur.end - now) : formatDuration(now - dur.end) + ' ago'})`;
  const durationHelp = html`${endText ? html`<span title=${dur.end ? formatAbsolute(dur.end) : undefined}>${endText}</span>` : null}${isEdit && preset !== 'keep' && preset !== 'perm'
      ? html`<span class="ban-form-preview">Counted from now; the ban keeps its original start.</span>`
      : null}`;

  // ---- address help (create/edit)
  const addrHelp = range
    ? html`<span class="ban-form-preview">${describeRange(range)}${range.hostBits ? html`. Stored as <span class="mono">${range.cidr}</span>` : null}</span>${warn
        ? html`<span class="ban-form-warn"><span aria-hidden="true">⚠ </span>${warn}</span>`
        : null}`
    : 'An IPv4 or IPv6 address, optionally with a /prefix (203.0.113.0/24, 2001:db8::/48).';

  const label = submitLabel || (isSession ? 'Ban' : isEdit ? 'Save' : 'Add ban');

  return html`<form class="ban-form" onSubmit=${submit} noValidate aria-busy=${busy ? 'true' : undefined}>
    ${banner}
    ${formError
      ? html`<div class="ban-form-error" role="alert"><span aria-hidden="true">⚠ </span>${formError.title}${formError.message
          ? html`<p>${formError.message}</p>`
          : null}</div>`
      : null}

    ${isSession
      ? html`
        <div class="ban-form-group">
          <${Checkbox} label=${sessAddr
              ? html`By IP address <span class="ban-form-target">${sessAddr}</span>`
              : 'By IP address (address unknown)'}
            checked=${byAddress} disabled=${!sessAddr || busy} onChange=${edit('byAddress', setByAddress)}
            error=${err('byAddress')} />
          ${byAddress
            ? html`<div class="ban-form-sub">
                <${NumberInput} label="Prefix length" value=${prefix} min=${1} max=${sessV6 ? 128 : 32}
                  disabled=${busy} onChange=${edit('prefix', setPrefix)} error=${err('prefix')}
                  help=${range
                    ? html`<span class="ban-form-preview">${describeRange(range)}</span>${warn
                        ? html`<span class="ban-form-warn"><span aria-hidden="true">⚠ </span>${warn}</span>`
                        : null}`
                    : `/${sessV6 ? 128 : 32} bans only this address; smaller numbers ban a wider range.`} />
              </div>`
            : null}
        </div>
        <${Checkbox} label=${sessCert && sessCert.sha1
            ? html`By certificate <span class="ban-form-target">${shortHash(sessCert.sha1, 6, 4)}</span>`
            : sessCert === null ? 'By certificate (this user has no certificate)' : 'By certificate'}
          checked=${byCert} disabled=${sessCert === null || busy} onChange=${edit('byCert', setByCert)}
          error=${err('byCert')}
          help=${sessCert === undefined ? 'Certificate details not loaded; the ban fails if the user has none.' : null} />`
      : html`
        <${TextInput} label="Address or range" value=${address} onChange=${edit('address', setAddress)} mono
          placeholder="203.0.113.0/24" autocomplete="off" autocapitalize="off" spellcheck=${false}
          disabled=${busy} error=${err('address')} help=${addrHelp} />
        <${TextInput} label="Certificate hash (SHA-1)" value=${hash} onChange=${edit('hash', setHash)} mono
          placeholder="40 hex characters" autocomplete="off" autocapitalize="off" spellcheck=${false}
          disabled=${busy} error=${err('hash')}
          help=${hashNorm && !hashError ? `Matches the certificate ${shortHash(hashNorm, 8, 6)}` : 'Optional if an address is given.'} />`}

    <p class="ban-form-note">Name is informational. Bans match by address range or certificate.</p>
    <${TextInput} label="Name" value=${name} onChange=${edit('name', setName)} disabled=${busy}
      autocomplete="off" error=${err('name')} />
    <${TextInput} label="Reason" value=${reason} onChange=${edit('reason', setReason)} disabled=${busy}
      autocomplete="off" error=${err('reason')} />

    <div class="ban-form-group">
      <${Select} label="Duration" value=${preset} options=${presetOptions} disabled=${busy}
        onChange=${edit('duration', setPreset)} error=${preset === 'custom' ? null : err('duration')}
        help=${preset === 'custom' ? null : durationHelp} />
      ${preset === 'custom'
        ? html`<${TextInput} label="Ends at" type="datetime-local" value=${customEnd}
            min=${toLocalInput(now)} disabled=${busy} onChange=${edit('duration', setCustomEnd)}
            error=${err('duration')} help=${durationHelp} />`
        : null}
    </div>

    ${isSession
      ? html`<${Checkbox} label="Also kick now" checked=${kick} disabled=${busy} onChange=${setKick} />`
      : null}
    <p class="ban-form-note">Bans only affect new connections${isSession ? (kick ? '.' : '. Without a kick the user stays connected.') : '. Users already connected stay until they reconnect or are kicked.'}</p>

    <div class="ban-form-actions">
      ${isEdit && onRemove
        ? html`<${Button} variant="danger" disabled=${busy} onClick=${onRemove}>Remove ban</${Button}>`
        : null}
      <span class="grow"></span>
      ${onCancel ? html`<${Button} variant="secondary" disabled=${busy} onClick=${onCancel}>Cancel</${Button}>` : null}
      <${Button} type="submit" variant=${isSession ? 'danger' : 'primary'} busy=${busy}
        class=${cx(submitted && !valid && 'is-invalid')}>${label}</${Button}>
    </div>
  </form>`;
}

export default BanForm;
