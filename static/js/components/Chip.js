// @ts-check
/**
 * Chip (spec C.20): filter chips, actor chips, link chips.
 *
 *   <Chip>static</Chip>
 *   <Chip onClick=${fn}>actor</Chip>                          button chip
 *   <Chip pressed=${on} onClick=${toggle}>Moves</Chip>         toggle (aria-pressed)
 *   <Chip excluded=${true} onClick=${toggle}>Connect</Chip>    toggle shown "Connect ✕", struck through
 *   <Chip icon="⛓" onRemove=${fn} removeLabel="Unlink Gaming">Gaming</Chip>
 *   <Chip href="/s/1/users/42">bob</Chip>                      link chip
 *
 * `excluded` implies a toggle whose pressed state is "excluded" (B.11 log chips).
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

export function Chip({
  icon = null,
  pressed = undefined,
  excluded = undefined,
  onClick = undefined,
  onRemove = undefined,
  removeLabel = 'Remove',
  href = '',
  title = undefined,
  disabled = false,
  class: cls = '',
  children = null,
}) {
  const isToggle = pressed !== undefined || excluded !== undefined;
  const state = excluded ? 'is-excluded' : pressed ? 'is-pressed' : '';
  const body = html`${icon ? html`<span class="chip-glyph" aria-hidden="true">${icon}</span>` : null}<span
      class="chip-text">${children}</span>${excluded ? html`<span class="chip-x" aria-hidden="true"> ✕</span>` : null}`;
  let main;
  if (href) {
    main = html`<a class="chip-main" href=${href} title=${title}>${body}</a>`;
  } else if (onClick) {
    main = html`<button type="button" class="chip-main" title=${title} disabled=${disabled}
      aria-pressed=${isToggle ? String(!!(excluded || pressed)) : undefined} onClick=${onClick}>${body}${excluded
        ? html`<span class="sr-only"> (hidden)</span>`
        : null}</button>`;
  } else {
    main = html`<span class="chip-main" title=${title}>${body}</span>`;
  }
  return html`<span class=${cx('chip', state, onRemove && 'has-remove', cls)}>${main}${onRemove
      ? html`<button type="button" class="chip-remove" aria-label=${removeLabel} title=${removeLabel}
          disabled=${disabled} onClick=${onRemove}>✕</button>`
      : null}</span>`;
}

export default Chip;
