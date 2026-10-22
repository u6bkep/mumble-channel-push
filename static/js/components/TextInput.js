// @ts-check
/**
 * TextInput (spec C.19).
 *
 *   <TextInput label="Name" value=${v} onChange=${(v) => ...} error? help? dirty?
 *              required? type="text"|"search"|"email"|"url"|... mono? inputRef? ...rest />
 *
 * onChange(value: string) fires on every input event. Extra props (placeholder,
 * autocomplete, maxLength, onKeyDown, onBlur, aria-label, ...) go to the <input>.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy, wantsField } from './Field.js';

export function TextInput(props) {
  const {
    label = null, help = null, error = null, dirty = false, required = false, id = '',
    value = '', onChange = undefined, type = 'text', mono = false, inputRef = undefined,
    class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const input = html`<input id=${fid} ref=${inputRef} type=${type} class=${cx('input', mono && 'mono', cls)}
    value=${value ?? ''} required=${required}
    aria-invalid=${error ? 'true' : undefined} aria-describedby=${describedBy(fid, help, error)}
    onInput=${(e) => onChange && onChange(e.currentTarget.value)} ...${rest} />`;
  return wantsField(props)
    ? html`<${Field} label=${label} id=${fid} help=${help} error=${error} dirty=${dirty} required=${required}>${input}</${Field}>`
    : input;
}

export default TextInput;
