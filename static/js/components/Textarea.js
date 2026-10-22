// @ts-check
/**
 * Textarea (spec C.19).
 *
 *   <Textarea label="Comment" value=${s} onChange=${(s) => ...} rows=4 mono? error? help? dirty? ...rest />
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, wantsField } from './Field.js';

export function Textarea(props) {
  const {
    label = null, help = null, error = null, dirty = false, required = false, id = '',
    value = '', onChange = undefined, rows = 4, mono = false, inputRef = undefined, class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const el = html`<textarea id=${fid} ref=${inputRef} rows=${rows} class=${cx('input', 'textarea', mono && 'mono', cls)}
    value=${value ?? ''} required=${required}
    aria-invalid=${error ? 'true' : undefined} aria-describedby=${describedBy(fid, help, error)}
    onInput=${(e) => onChange && onChange(e.currentTarget.value)} ...${rest}></textarea>`;
  return wantsField(props)
    ? html`<${Field} label=${label} id=${fid} help=${help} error=${error} dirty=${dirty} required=${required}>${el}</${Field}>`
    : el;
}

export default Textarea;
