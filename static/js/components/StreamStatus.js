// @ts-check
/**
 * StreamStatus (spec C.21): the stream-health dot, with tooltip and text.
 *
 *   <StreamStatus state="live"|"connecting"|"down" daemon=${{ice_connected: true}} compact? />
 *
 * Levels: live + Ice up = ok ("Live", filled dot); connecting = warn
 * ("Reconnecting…", hollow ring); down, or Ice link down = down (cross). Each
 * level has its own shape (CSS), so it reads without colour. compact hides the text visually (kept for screen readers and
 * as the title tooltip). streamLevel(stream) and streamText(stream) are exported
 * for AppShell and pages.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

/** @param {{state?: string, daemon?: {ice_connected?: boolean}}|null|undefined} s */
export function streamLevel(s) {
  if (!s) return 'warn';
  if (s.state === 'connecting') return 'warn';
  if (s.state === 'live' && !(s.daemon && s.daemon.ice_connected === false)) return 'ok';
  return 'down';
}

/** @param {{state?: string, daemon?: {ice_connected?: boolean}}|null|undefined} s */
export function streamText(s) {
  const lvl = streamLevel(s);
  if (lvl === 'ok') return 'Live';
  if (lvl === 'warn') return 'Reconnecting…';
  if (s && s.state === 'live') return 'Mumble server unreachable, retrying';
  return 'Panel unreachable, retrying';
}

export function StreamStatus({ state = 'connecting', daemon = undefined, compact = false, class: cls = '' }) {
  const s = { state, daemon };
  const lvl = streamLevel(s);
  const text = streamText(s);
  return html`<span class=${cx('stream-status', `stream-${lvl}`, compact && 'is-compact', cls)} role="status" title=${text}>
    <span class="stream-dot" aria-hidden="true"></span>
    <span class=${compact ? 'sr-only' : 'stream-text'}>${text}</span>
  </span>`;
}

export default StreamStatus;
