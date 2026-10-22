// @ts-check
/**
 * UserRow (spec C.5): one connected user, rendered the legacy viewer's way: "• name"
 * followed by 16px StatusIcons, plus an optional ticking online duration.
 *
 *   <UserRow user=${liveUser}
 *     onTap=${(user) => ...}?      makes the row a button (opens UserSheet); omit for display-only
 *     showDuration=${bool}?        ticking "1h 12m" after the icons
 *     identity=${bool}?            registered/comment badges (default true; Home passes false)
 *     query="ali"?                 highlight this (lower-case) substring of the name
 *     selected=${bool}?            aria-current + .is-selected (desktop inspector)
 *     depth=${n}?                  indent level, written as --depth (CSS decides the step)
 *     dragProps=${{draggable, onDragStart}}? set by ChannelTree for drag-to-move />
 *
 * Highlight({text, query}) is exported for ChannelRow and pickers.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { StatusIcons } from './StatusIcons.js';
import { Duration } from './Duration.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

/**
 * Wraps each case-insensitive occurrence of `query` (already lower-case) in <mark>.
 * @param {{text: string, query?: string}} props
 */
export function Highlight({ text, query = '' }) {
  if (!query) return text;
  const lower = text.toLowerCase();
  // Lower-casing can change length for a few code points; fall back to no highlight then.
  if (lower.length !== text.length) return text;
  const out = [];
  let i = 0;
  for (;;) {
    const j = lower.indexOf(query, i);
    if (j < 0) break;
    if (j > i) out.push(text.slice(i, j));
    out.push(html`<mark class="tree-mark">${text.slice(j, j + query.length)}</mark>`);
    i = j + query.length;
  }
  if (out.length === 0) return text;
  if (i < text.length) out.push(text.slice(i));
  return out;
}

/**
 * @param {{user: LiveUser, onTap?: (u: LiveUser) => void, showDuration?: boolean, identity?: boolean,
 *   query?: string, selected?: boolean, depth?: number, dragProps?: any}} props
 */
export function UserRow({ user, onTap, showDuration = false, identity = true, query = '', selected = false, depth = 0, dragProps = null }) {
  const body = html`<span class="user-name"><span class="user-bullet" aria-hidden="true">• </span><${Highlight} text=${user.name} query=${query} /></span><${StatusIcons} user=${user} identity=${identity} />${showDuration
      ? html`<${Duration} since=${user.connected_at} class="user-duration" />`
      : null}`;
  const cls = cx('user-row', onTap && 'is-tappable', selected && 'is-selected');
  const style = depth ? { '--depth': String(depth) } : undefined;
  if (onTap) {
    return html`<button type="button" class=${cls} style=${style} aria-current=${selected ? 'true' : undefined}
      onClick=${() => onTap(user)} ...${dragProps}>${body}</button>`;
  }
  return html`<div class=${cls} style=${style} ...${dragProps}>${body}</div>`;
}

export default UserRow;
