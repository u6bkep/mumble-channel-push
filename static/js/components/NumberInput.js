// @ts-check
/**
 * NumberInput (spec C.19).
 *
 *   <NumberInput label="Position" value=${n|null} onChange=${(n|null) => ...}
 *                min? max? step=1 error? help? dirty? suffix? ...rest />
 *
 * onChange receives a number, or null when the field is empty or not a number.
 * `suffix` is a unit shown after the input (e.g. "s", "kbit/s").
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, wantsField } from './Field.js';

export function NumberInput(props) {
  const {
    label = null, help = null, error = null, dirty = false, required = false, id = '',
    value = null, onChange = undefined, min = undefined, max = undefined, step = 1, suffix = null,
    inputRef = undefined, class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  let input = html`<input id=${fid} ref=${inputRef} type="number" inputmode=${step === 1 || step === '1' ? 'numeric' : 'decimal'}
    class=${cx('input', 'input-number', cls)} value=${value == null || Number.isNaN(value) ? '' : String(value)}
    min=${min} max=${max} step=${step} required=${required}
    aria-invalid=${error ? 'true' : undefined} aria-describedby=${describedBy(fid, help, error)}
    onInput=${(e) => {
      if (!onChange) return;
      const raw = e.currentTarget.value;
      const n = raw === '' ? null : Number(raw);
      onChange(n == null || Number.isNaN(n) ? null : n);
    }} ...${rest} />`;
  if (suffix) input = html`<span class="input-with-suffix">${input}<span class="input-suffix">${suffix}</span></span>`;
  return wantsField(props)
    ? html`<${Field} label=${label} id=${fid} help=${help} error=${error} dirty=${dirty} required=${required}>${input}</${Field}>`
    : input;
}

export default NumberInput;
