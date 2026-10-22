// @ts-check
/**
 * Checkbox: a labelled native checkbox (an addition to C.19's list; BanForm,
 * the Stop dialog and the API-key dialog need plain checkboxes).
 *
 *   <Checkbox label="Also kick now" checked=${b} onChange=${(b) => ...} disabled? help? error? dirty? />
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, DirtyMark } from './Field.js';

export function Checkbox(props) {
  const {
    label = null, help = null, error = null, dirty = false, id = '', checked = false,
    onChange = undefined, disabled = false, class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const el = html`<label class=${cx('checkbox-field', disabled && 'is-disabled', cls)}>
    <input id=${fid} type="checkbox" class="checkbox-input" checked=${!!checked} disabled=${disabled}
      aria-describedby=${describedBy(fid, help, error)} aria-invalid=${error ? 'true' : undefined}
      onChange=${(e) => onChange && onChange(e.currentTarget.checked)} ...${rest} />
    ${label ? html`<span class="checkbox-label">${label}</span>` : null}
    ${dirty ? html`<${DirtyMark} />` : null}
  </label>`;
  return help || error ? html`<${Field} id=${fid} help=${help} error=${error}>${el}</${Field}>` : el;
}

export default Checkbox;
