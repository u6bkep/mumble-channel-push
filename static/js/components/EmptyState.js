// @ts-check
/**
 * EmptyState (spec C.20).
 *
 *   <EmptyState icon="∅"? title="No API keys" action=${html`<Button ...>`}?>
 *     Keys let scripts and dashboards read (or administer) the servers you choose.
 *   </EmptyState>
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

export function EmptyState({ icon = null, title = null, action = null, compact = false, class: cls = '', children = null }) {
  return html`<div class=${cx('state-card', 'empty-state', compact && 'is-compact', cls)}>
    ${icon ? html`<div class="state-glyph" aria-hidden="true">${icon}</div>` : null}
    ${title ? html`<p class="state-title">${title}</p>` : null}
    ${children ? html`<div class="state-body">${children}</div>` : null}
    ${action ? html`<div class="state-actions">${action}</div>` : null}
  </div>`;
}

export default EmptyState;
