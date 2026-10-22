// @ts-check
/**
 * Switch (spec C.19): an on/off toggle (<input type=checkbox role=switch>).
 * The thumb position shows the state, so it reads without colour.
 *
 *   <Switch label="Send as HTML" checked=${b} onChange=${(b) => ...} disabled? help? error? dirty? />
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, DirtyMark } from './Field.js';

export function Switch(props) {
  const {
    label = null, help = null, error = null, dirty = false, id = '', checked = false,
    onChange = undefined, disabled = false, class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const el = html`<label class=${cx('switch-field', disabled && 'is-disabled', cls)}>
    <input id=${fid} type="checkbox" role="switch" class="switch-input" checked=${!!checked} disabled=${disabled}
      aria-describedby=${describedBy(fid, help, error)} aria-invalid=${error ? 'true' : undefined}
      onChange=${(e) => onChange && onChange(e.currentTarget.checked)} ...${rest} />
    <span class="switch-track" aria-hidden="true"><span class="switch-thumb"></span></span>
    ${label ? html`<span class="switch-label">${label}</span>` : null}
    ${dirty ? html`<${DirtyMark} />` : null}
  </label>`;
  return help || error ? html`<${Field} id=${fid} help=${help} error=${error}>${el}</${Field}>` : el;
}

export default Switch;
