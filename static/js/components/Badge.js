// @ts-check
/**
 * Badge (spec C.20). Always carries text (and optionally a glyph), so meaning
 * never depends on colour (E.5 monochrome rule).
 *
 *   <Badge kind="neutral"|"accent"|"ok"|"warn"|"danger" icon="⟳" title?>restart needed</Badge>
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

export function Badge({ kind = 'neutral', icon = null, title = undefined, class: cls = '', children = null, ...rest }) {
  return html`<span class=${cx('badge', `badge-${kind}`, cls)} title=${title} ...${rest}>${icon
      ? html`<span class="badge-glyph" aria-hidden="true">${icon}</span>`
      : null}${children}</span>`;
}

export default Badge;
