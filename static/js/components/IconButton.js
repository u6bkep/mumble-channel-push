// @ts-check
/**
 * IconButton (spec C.20): a 44px square button whose only content is a glyph
 * or an icon image. `label` is required: it becomes aria-label and title.
 *
 *   <IconButton label="Close" icon="✕" />            glyph
 *   <IconButton label="Muted" src="/icons/x.svg" />  image (class="icon")
 *   <IconButton label="Mute" icon="M" pressed=${true} />  toggle (aria-pressed)
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

export function IconButton({
  label,
  icon = null,
  src = '',
  variant = 'ghost',
  pressed = undefined,
  busy = false,
  disabled = false,
  type = 'button',
  class: cls = '',
  children = null,
  ...rest
}) {
  return html`<button type=${type} class=${cx('btn', `btn-${variant}`, 'btn-icon-only', busy && 'is-busy', cls)}
    aria-label=${label} title=${label} aria-pressed=${pressed === undefined ? undefined : String(!!pressed)}
    disabled=${disabled || busy} aria-busy=${busy ? 'true' : undefined} ...${rest}>
    ${busy
      ? html`<span class="spinner" aria-hidden="true"></span>`
      : src
        ? html`<img class="icon" src=${src} alt="" />`
        : html`<span aria-hidden="true">${icon}${children}</span>`}
  </button>`;
}

export default IconButton;
