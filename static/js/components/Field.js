// @ts-check
/**
 * Field (spec C.19): label, control, help text, error text and a dirty marker.
 *
 *   <Field label="Name" id=${id} help="..." error=${err} dirty=${d} required>
 *     <input id=${id} aria-describedby=${describedBy(id, help, error)} />
 *   </Field>
 *
 * The other primitives (TextInput, NumberInput, Textarea, Select, Segmented,
 * Switch, Checkbox) wrap themselves in a Field when given label/help/error, so
 * pages rarely use Field directly. `useFieldId(id?)` gives a stable id.
 */
import { html, useRef } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

let seq = 0;

/** @param {string} [id] */
export function useFieldId(id) {
  const ref = useRef('');
  if (!ref.current) ref.current = `f${++seq}`;
  return id || ref.current;
}

/** aria-describedby value for a control with optional help/error. */
export function describedBy(id, help, error) {
  const ids = [help ? `${id}-help` : '', error ? `${id}-err` : ''].filter(Boolean).join(' ');
  return ids || undefined;
}

/** Whether a primitive should wrap itself in a Field. */
export const wantsField = (p) => !!(p.label || p.help || p.error || p.dirty);

export function DirtyMark() {
  return html`<span class="dirty-mark" title="Unsaved change">●<span class="dirty-text"> unsaved</span></span>`;
}

export function Field({
  label = null,
  id = '',
  help = null,
  error = null,
  dirty = false,
  required = false,
  labelTag = 'label',
  class: cls = '',
  children = null,
}) {
  const Tag = labelTag;
  return html`<div class=${cx('field', error && 'has-error', dirty && 'is-dirty', cls)}>
    ${label || dirty
      ? html`<div class="field-label-row">
          ${label
            ? html`<${Tag} class="field-label" for=${Tag === 'label' ? id : undefined} id=${`${id}-label`}>${label}${required
                ? html`<span class="field-req" aria-hidden="true"> *</span>`
                : null}</${Tag}>`
            : null}
          ${dirty ? html`<${DirtyMark} />` : null}
        </div>`
      : null}
    ${children}
    ${help ? html`<div class="field-help" id=${`${id}-help`}>${help}</div>` : null}
    ${error ? html`<div class="field-error" id=${`${id}-err`}><span aria-hidden="true">⚠ </span>${error}</div>` : null}
  </div>`;
}

export default Field;
