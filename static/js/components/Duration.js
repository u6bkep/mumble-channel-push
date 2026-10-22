// @ts-check
/**
 * Duration (spec C.22): elapsed time since a unix timestamp, ticking.
 *
 *   <Duration since=${user.connected_at} />      → "45s", "12m 5s", "1h 12m", "3d 4h"
 *
 * All instances share one 1-second timer; durations of an hour or more move to
 * a shared 30-second timer. title shows the absolute start time.
 * Formatting comes from js/lib/format.js (formatDuration, formatAbsolute).
 */
import { html, useEffect, useState } from '../../vendor/preact-htm.mjs';
import { formatDuration, formatAbsolute } from '../lib/format.js';

/** @type {Record<number, {subs: Set<() => void>, timer: any}>} */
const tickers = {};

/** @param {number} ms @param {() => void} fn */
function subscribe(ms, fn) {
  const t = (tickers[ms] ||= { subs: new Set(), timer: null });
  t.subs.add(fn);
  if (!t.timer) t.timer = setInterval(() => t.subs.forEach((f) => f()), ms);
  return () => {
    t.subs.delete(fn);
    if (t.subs.size === 0) {
      clearInterval(t.timer);
      t.timer = null;
    }
  };
}

export function Duration({ since, class: cls = '' }) {
  const [, setTick] = useState(0);
  const secs = since == null ? 0 : Math.max(0, Math.floor(Date.now() / 1000 - since));
  const ms = secs >= 3600 ? 30000 : 1000;
  useEffect(() => (since == null ? undefined : subscribe(ms, () => setTick((n) => n + 1))), [ms, since == null]);
  if (since == null) return null;
    return html`<time class=${`duration ${cls}`} datetime=${`PT${secs}S`} title=${`Since ${formatAbsolute(since)}`}>${formatDuration(secs)}</time>`;
}

export default Duration;
