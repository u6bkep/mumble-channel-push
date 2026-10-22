// @ts-check
/**
 * Select (spec C.19): native <select> that preserves option value types.
 *
 *   <Select label="Level" value=${v} onChange=${(v) => ...}
 *           options=${[{value: 'read', label: 'Read'}, {value: 2, label: 'Two', disabled: true}]}
 *           placeholder="Choose…"? error? help? dirty? />
 *
 * onChange receives the option's original `value` (number stays number). When
 * `value` matches no option, the placeholder (or an empty option) is selected.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, wantsField } from './Field.js';

export function Select(props) {
  const {
    label = null, help = null, error = null, dirty = false, required = false, id = '',
    value = undefined, onChange = undefined, options = [], placeholder = null, class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const idx = options.findIndex((o) => o.value === value);
  const showPlaceholder = placeholder != null || idx < 0;
  const el = html`<select id=${fid} class=${cx('input', 'select', cls)} value=${idx < 0 ? '' : String(idx)}
    required=${required} aria-invalid=${error ? 'true' : undefined} aria-describedby=${describedBy(fid, help, error)}
    onChange=${(e) => {
      const i = e.currentTarget.value;
      if (onChange && i !== '') onChange(options[Number(i)].value);
    }} ...${rest}>
    ${showPlaceholder ? html`<option value="" disabled=${idx >= 0}>${placeholder ?? ''}</option>` : null}
    ${options.map((o, i) => html`<option value=${String(i)} disabled=${!!o.disabled}>${o.label}</option>`)}
  </select>`;
  return wantsField(props)
    ? html`<${Field} label=${label} id=${fid} help=${help} error=${error} dirty=${dirty} required=${required}>${el}</${Field}>`
    : el;
}

export default Select;
