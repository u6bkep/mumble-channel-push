// @ts-check
/**
 * Skeleton (spec C.20, B "Loading" convention): placeholder blocks in the
 * page's shape. Never a spinner over a blank page.
 *
 *   <Skeleton variant="rows"|"tree"|"card"|"text" rows=${5} label="Loading users" />
 *
 * "card" mimics a Home server card (title, a few rows, footer).
 */
import { html } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

const widths = [72, 55, 84, 46, 64, 38, 77, 51];

export function Skeleton({ variant = 'rows', rows = 3, label = 'Loading', class: cls = '' }) {
  const lines = Array.from({ length: rows }, (_, i) => i);
  let body;
  if (variant === 'card') {
    body = html`<div class="card skel-card">
      <div class="skel skel-title" style=${{ width: '45%' }}></div>
      ${lines.map((i) => html`<div class="skel skel-line" style=${{ width: `${widths[i % widths.length]}%`, marginLeft: `${(i % 3) * 12}px` }}></div>`)}
      <div class="skel skel-foot"></div>
    </div>`;
  } else if (variant === 'tree') {
    body = lines.map(
      (i) => html`<div class="skel-row" style=${{ paddingLeft: `${[0, 16, 32, 32, 16, 32][i % 6]}px` }}>
        <div class="skel skel-line" style=${{ width: `${widths[i % widths.length] / 2 + 20}%` }}></div></div>`,
    );
  } else if (variant === 'text') {
    body = lines.map((i) => html`<div class="skel skel-text" style=${{ width: i === rows - 1 ? '60%' : '100%' }}></div>`);
  } else {
    body = lines.map(
      (i) => html`<div class="skel-row"><div class="skel skel-avatar"></div>
        <div class="skel skel-line" style=${{ width: `${widths[i % widths.length]}%` }}></div></div>`,
    );
  }
  return html`<div class=${cx('skeleton', `skeleton-${variant}`, cls)} aria-busy="true" role="status">
    <span class="sr-only">${label}…</span>
    <div aria-hidden="true">${body}</div>
  </div>`;
}

export default Skeleton;
