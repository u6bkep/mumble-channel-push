// @ts-check
/**
 * Button (spec C.20).
 *
 *   <Button variant="primary"|"secondary"|"danger"|"ghost" size="sm"? busy? disabled?
 *           type="button" href? icon? onClick ...rest>label</Button>
 *
 * busy shows a spinner, sets aria-busy and disables the button (B conventions:
 * the control is disabled while the request is in flight). With href (and not
 * disabled) it renders an <a> styled as a button. Extra props go to the element.
 */
import { html } from '../../vendor/preact-htm.mjs';

/** @param {string[]} parts */
export const cx = (...parts) => parts.filter(Boolean).join(' ');

export function Button({
  variant = 'secondary',
  size = '',
  busy = false,
  disabled = false,
  type = 'button',
  href = '',
  icon = null,
  class: cls = '',
  children = null,
  ...rest
}) {
  const classes = cx('btn', `btn-${variant}`, size && `btn-${size}`, busy && 'is-busy', cls);
  const inner = html`${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}${icon
      ? html`<span class="btn-glyph" aria-hidden="true">${icon}</span>`
      : null}${children != null && children !== false ? html`<span class="btn-label">${children}</span>` : null}`;
  if (href && !disabled && !busy) {
    return html`<a class=${classes} href=${href} ...${rest}>${inner}</a>`;
  }
  return html`<button type=${type} class=${classes} disabled=${disabled || busy}
    aria-busy=${busy ? 'true' : undefined} ...${rest}>${inner}</button>`;
}

export default Button;
