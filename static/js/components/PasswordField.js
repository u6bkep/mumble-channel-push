// @ts-check
/**
 * PasswordField (spec C.18).
 *
 *   <PasswordField label="Password" value=${pw} onChange=${setPw} generate? copy=true
 *                  autocomplete="new-password" error? help? dirty? required? readOnly? aria-label? />
 *                  (aria-label names the input when label is null, e.g. a config row)
 *
 * Show/Hide toggle, optional Generate (16 chars, base62, crypto.getRandomValues
 * with rejection sampling; reveals the value) and Copy. generatePassword(len)
 * and copyText(text) are exported (copyText falls back to execCommand when the
 * Clipboard API is unavailable, e.g. on plain-HTTP origins).
 */
import { html, useState, useRef, useEffect } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy } from './Field.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function generatePassword(len = 16) {
  let out = '';
  const buf = new Uint8Array(64);
  while (out.length < len) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 248 && out.length < len) out += ALPHABET[b % 62]; // 248 = 4 * 62: no modulo bias
    }
  }
  return out;
}

/** @param {string} text @returns {Promise<boolean>} */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {
    /* fall through */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_) {
    ok = false;
  }
  ta.remove();
  return ok;
}

export function PasswordField(props) {
  const {
    label = 'Password', help = null, error = null, dirty = false, required = false, id = '',
    value = '', onChange = undefined, generate = false, copy = true, readOnly = false,
    autocomplete = 'new-password', placeholder = undefined, 'aria-label': ariaLabel = undefined,
  } = props;
  const fid = useFieldId(id);
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(/** @type {null|boolean} */ (null));
  const timer = useRef(/** @type {any} */ (null));
  useEffect(() => () => clearTimeout(timer.current), []);

  const doCopy = async () => {
    const ok = await copyText(value || '');
    setCopied(ok);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 1500);
  };

  return html`<${Field} label=${label} id=${fid} help=${help} error=${error} dirty=${dirty} required=${required}>
    <div class="input-group password-field">
      <input id=${fid} class="input mono" type=${shown ? 'text' : 'password'} value=${value ?? ''}
        readOnly=${readOnly} required=${required} autocomplete=${autocomplete} placeholder=${placeholder}
        aria-label=${ariaLabel} autocapitalize="off" spellcheck=${false}
        aria-invalid=${error ? 'true' : undefined} aria-describedby=${describedBy(fid, help, error)}
        onInput=${(e) => onChange && onChange(e.currentTarget.value)} />
      <div class="input-group-buttons">
        <button type="button" class="btn btn-secondary btn-sm" aria-pressed=${String(shown)}
          aria-controls=${fid} onClick=${() => setShown((s) => !s)}>${shown ? 'Hide' : 'Show'}</button>
        ${generate && !readOnly
          ? html`<button type="button" class="btn btn-secondary btn-sm" onClick=${() => {
              setShown(true);
              onChange && onChange(generatePassword(16));
            }}>Generate</button>`
          : null}
        ${copy
          ? html`<button type="button" class=${cx('btn', 'btn-secondary', 'btn-sm')} disabled=${!value}
              onClick=${doCopy}>${copied === true ? 'Copied ✓' : copied === false ? 'Copy failed' : 'Copy'}</button>`
          : null}
      </div>
    </div>
  </${Field}>`;
}

export default PasswordField;
