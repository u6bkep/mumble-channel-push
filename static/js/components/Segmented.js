// @ts-check
/**
 * Segmented (spec C.19): a radio group rendered as joined buttons. Arrow keys
 * move the selection (native radio behaviour).
 *
 *   <Segmented label="Theme" value=${v} onChange=${(v) => ...}
 *              options=${[{value: 'auto', label: 'Auto'}, {value: 'light', label: 'Light'}]}
 *              disabled? help? error? dirty? size="sm"? />
 *
 * Value types are preserved. The selected segment is shown inverted and bold,
 * so monochrome does not rely on colour.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';
import { Field, useFieldId, describedBy } from './Field.js';

export function Segmented(props) {
  const {
    label = null, help = null, error = null, dirty = false, id = '', value = undefined,
    onChange = undefined, options = [], disabled = false, size = '', class: cls = '', ...rest
  } = props;
  const fid = useFieldId(id);
  const group = html`<div class=${cx('segmented', size && `segmented-${size}`, cls)} role="radiogroup"
    aria-labelledby=${label ? `${fid}-label` : undefined} aria-describedby=${describedBy(fid, help, error)} ...${rest}>
    ${options.map(
      (o, i) => html`<label class=${cx('seg', o.value === value && 'is-selected', (disabled || o.disabled) && 'is-disabled')}>
        <input type="radio" class="seg-input" name=${fid} value=${String(i)} checked=${o.value === value}
          disabled=${disabled || !!o.disabled} onChange=${() => onChange && onChange(o.value)} />
        <span class="seg-label" title=${o.title}>${o.label}</span>
      </label>`,
    )}
  </div>`;
  return label || help || error || dirty
    ? html`<${Field} label=${label} labelTag="div" id=${fid} help=${help} error=${error} dirty=${dirty}>${group}</${Field}>`
    : group;
}

export default Segmented;
