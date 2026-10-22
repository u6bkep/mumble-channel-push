// @ts-check
/**
 * Log viewer (spec B.11, route /s/:sid/log, task F8).
 *
 * Data: on-demand GET /servers/:sid/log (D.8). Filters and search run on the server, so
 * "Load older" pages through the filtered results: `exclude=` carries the hidden kinds
 * (D.8.3; persisted in localStorage `mpa.log.hide`, default connect/auth/version/crypt/codec)
 * and `q=` the search text. Each page reports `scanned`; the footer sums them so a sparse
 * filtered search reads "showing 12 · scanned 10,000 of 48,211 [Keep searching]".
 *
 * Follow (the log has no events, [ice §C]): the first page and every follow response carry
 * `head`, the cursor of the newest entry. While Follow is on, the tab is visible and the
 * list is scrolled to the top, GET ...log?after=<head> runs every 5 s and the (newest-first)
 * result is prepended. A hidden tab or a list scrolled away from the top pauses polling;
 * returning polls at once. A follow response with `exhausted: false` means more new entries
 * matched than `limit` (a gap), so the first page is reloaded instead of prepending.
 *
 * Actor chips (B.11): the session is still online with the same name -> UserSheet (with the
 * admin UserActions, as on Live; the route is admin-only); else a
 * registered actor (userid >= 0) -> /s/:sid/users/:uid; else a plain chip.
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useUsers, useServer } from '../lib/store.js';
import { getPref, setPref } from '../lib/prefs.js';
import { formatAbsolute, formatCount, formatDate, formatTime } from '../lib/format.js';
import { Chip } from '../components/Chip.js';
import { Button, cx } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { TextInput } from '../components/TextInput.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { UserSheet } from '../components/UserSheet.js';
import { UserActions, liveCssReady } from '../components/UserActions.js';
import { navigate } from '../lib/router.js';

/** @typedef {import('../lib/types.js').LogEntry} LogEntry */
/** @typedef {import('../lib/types.js').LogKind} LogKind */
/** @typedef {LogEntry & {_k: number}} Row */

/**
 * Page stylesheet css/log.css, loaded once and awaited at module evaluation (top-level
 * await) so the page never renders unstyled. Same pattern as pages/keys.js.
 */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/log.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="log"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'log');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;
await liveCssReady; // UserActions' panel styles (css/live.css)

// ------------------------------------------------------------------ constants

/** D.8.3 kinds, in chip order, with chip labels. @type {[LogKind, string][]} */
const KINDS = [
  ['connect', 'Connect'],
  ['auth', 'Auth'],
  ['version', 'Client ver'],
  ['crypt', 'Crypt'],
  ['codec', 'Codec'],
  ['speak', 'Speak-state'],
  ['move', 'Moves'],
  ['listen', 'Listen'],
  ['denied', 'Denied'],
  ['ban', 'Kicks & bans'],
  ['channel', 'Channels'],
  ['acl', 'ACL'],
  ['registration', 'Registrations'],
  ['server', 'Server'],
  ['other', 'Other'],
];
const KIND_LABEL = new Map(KINDS);
/** @type {LogKind[]} */
const DEFAULT_HIDDEN = ['connect', 'auth', 'version', 'crypt', 'codec'];
const PREF_KEY = 'log.hide';
const PAGE_LIMIT = 200;
const POLL_MS = 5000;
const SEARCH_DEBOUNCE_MS = 350;

/** @returns {Set<string>} */
function loadHidden() {
  const v = getPref(PREF_KEY, null);
  if (!Array.isArray(v)) return new Set(DEFAULT_HIDDEN);
  return new Set(v.filter((k) => KIND_LABEL.has(k)));
}

/** @param {Set<string>} a @param {Iterable<string>} b */
function sameSet(a, b) {
  const bs = new Set(b);
  return a.size === bs.size && [...a].every((x) => bs.has(x));
}

let seq = 0;
/** @param {LogEntry[]} entries @returns {Row[]} */
function keyed(entries) {
  return entries.map((e) => ({ ...e, _k: ++seq }));
}

// ------------------------------------------------------------------ hooks

/** document.visibilityState === 'visible', live. */
function usePageVisible() {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return visible;
}

/**
 * Whether the top of `ref` (the log list) is in view below the sticky top bar, i.e. the
 * page is "at the top" of the log. The window is the scroll container (router scrolls it).
 * @param {{current: HTMLElement|null}} ref
 */
function useAtTop(ref) {
  const [atTop, setAtTop] = useState(true);
  useEffect(() => {
    let frame = 0;
    const measure = () => {
      frame = 0;
      const el = ref.current;
      if (!el) return;
      const bar = document.querySelector('.topbar');
      const barBottom = bar ? bar.getBoundingClientRect().bottom : 0;
      // A little tolerance: a few pixels of accidental scroll still counts as the top.
      setAtTop(el.getBoundingClientRect().top >= barBottom - 24);
    };
    const on = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    window.addEventListener('scroll', on, { passive: true });
    window.addEventListener('resize', on);
    measure();
    return () => {
      window.removeEventListener('scroll', on);
      window.removeEventListener('resize', on);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref]);
  return atTop;
}

/** @param {string} value @param {number} ms */
function useDebounced(value, ms) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return [v, setV];
}

// ------------------------------------------------------------------ rendering helpers

/**
 * Split `text` around case-insensitive occurrences of `needle`, wrapping matches in <mark>.
 * @param {string} text @param {string} needle
 */
function highlight(text, needle) {
  if (!needle) return text;
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  const out = [];
  let i = 0;
  for (;;) {
    const j = lower.indexOf(n, i);
    if (j < 0) break;
    if (j > i) out.push(text.slice(i, j));
    out.push(html`<mark class="log-mark">${text.slice(j, j + n.length)}</mark>`);
    i = j + n.length;
  }
  if (i === 0) return text;
  if (i < text.length) out.push(text.slice(i));
  return out;
}

/**
 * @param {{sid: number, actor: NonNullable<LogEntry['actor']>, online: boolean, needle: string,
 *   onOpen: (session: number) => void}} props
 */
function ActorChip({ sid, actor, online, needle, onOpen }) {
  const label = html`${highlight(actor.name, needle)}<span class="log-actor-sess">#${actor.session}</span>`;
  const who = `${actor.name}, session ${actor.session}${actor.userid >= 0 ? `, registered #${actor.userid}` : ', unregistered'}`;
  if (online) {
    return html`<${Chip} class="log-actor is-online" title=${`${who} (online: show user)`}
      onClick=${() => onOpen(actor.session)}>${label}</${Chip}>`;
  }
  if (actor.userid >= 0) {
    return html`<${Chip} class="log-actor" title=${`${who} (open registration)`}
      href=${`/s/${sid}/users/${actor.userid}`}>${label}</${Chip}>`;
  }
  return html`<${Chip} class="log-actor is-static" title=${`${who} (no longer online)`}>${label}</${Chip}>`;
}

/**
 * @param {{sid: number, row: Row, needle: string, online: boolean, expanded: boolean,
 *   fresh: boolean, onToggle: (k: number) => void, onOpen: (session: number) => void}} props
 */
function LogRow({ sid, row, needle, online, expanded, fresh, onToggle, onOpen }) {
  const iso = new Date(row.ts * 1000).toISOString();
  return html`<li class=${cx('log-row', fresh && 'is-new', expanded && 'is-expanded')} data-kind=${row.kind}>
    <button type="button" class="log-ts" aria-expanded=${expanded ? 'true' : 'false'}
      title=${`${formatAbsolute(row.ts)}. Show details`} onClick=${() => onToggle(row._k)}>
      <time datetime=${iso}><span class="log-date">${formatDate(row.ts)} </span>${formatTime(row.ts)}</time>
    </button>
    <div class="log-body">
      ${row.actor
        ? html`<${ActorChip} sid=${sid} actor=${row.actor} online=${online} needle=${needle} onOpen=${onOpen} />`
        : null}
      <span class="log-text">${highlight(row.text, needle)}</span>
      ${expanded
        ? html`<dl class="log-details">
            <dt>Time</dt><dd>${formatAbsolute(row.ts)}</dd>
            <dt>Kind</dt><dd>${KIND_LABEL.get(row.kind) || row.kind} <span class="muted">(${row.kind})</span></dd>
            <dt>Raw</dt><dd class="log-raw">${row.raw}</dd>
          </dl>`
        : null}
    </div>
  </li>`;
}

// ------------------------------------------------------------------ page

/**
 * @typedef {Object} Doc
 * @property {'loading'|'ok'|'error'} status
 * @property {any} error
 * @property {Row[]} rows             newest first
 * @property {string|null} next       cursor for older entries
 * @property {string|null} head       cursor of the newest entry (Follow)
 * @property {number} total
 * @property {number} scanned         summed over every page and follow response
 * @property {number} lastCount       entries returned by the last older-direction page
 * @property {Set<number>} fresh      keys added by the last follow poll (highlight)
 */

/** @type {Doc} */
const EMPTY_DOC = { status: 'loading', error: null, rows: [], next: null, head: null, total: 0, scanned: 0, lastCount: 0, fresh: new Set() };

/** @param {{sid: number}} props */
function LogView({ sid }) {
  const st = useServer(sid);
  const users = useUsers(sid);
  const visible = usePageVisible();
  const listRef = useRef(/** @type {HTMLElement|null} */ (null));
  const atTop = useAtTop(listRef);

  const [hidden, setHiddenState] = useState(loadHidden);
  const [query, setQuery] = useState('');
  const [q, setQNow] = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const [doc, setDoc] = useState(EMPTY_DOC);
  const [older, setOlder] = useState(/** @type {{busy: boolean, error: any}} */ ({ busy: false, error: null }));
  const [follow, setFollow] = useState(true);
  const [pollError, setPollError] = useState(/** @type {any} */ (null));
  const [expanded, setExpanded] = useState(/** @type {Set<number>} */ (new Set()));
  const [session, setSession] = useState(/** @type {number|null} */ (null));
  // UserSheet links: close the sheet, then navigate once its history entry is popped
  // (Sheet's onAfterClose rule), as on the Live page.
  const pendingNav = useRef(/** @type {string|null} */ (null));

  // Bumped on every first-page load; responses from an older generation are dropped.
  const gen = useRef(0);
  const docRef = useRef(doc);
  docRef.current = doc;
  const polling = useRef(false);
  const olderBusy = useRef(false);
  // When the newest entries were last fetched (first page or poll), for the resume delay.
  const fetchedAt = useRef(0);

  const filters = useMemo(() => {
    /** @type {Record<string, string>} */
    const f = {};
    if (hidden.size) f.exclude = KINDS.map(([k]) => k).filter((k) => hidden.has(k)).join(',');
    if (q) f.q = q;
    return f;
  }, [hidden, q]);
  const filtered = !!(filters.exclude || filters.q);

  /**
   * Apply and persist a new hidden set. Takes an updater so two quick toggles before a
   * re-render both land. @param {(cur: Set<string>) => Set<string>} update
   */
  const setHidden = useCallback((update) => {
    setHiddenState((cur) => {
      const next = update(cur);
      setPref(PREF_KEY, KINDS.map(([k]) => k).filter((k) => next.has(k)));
      return next;
    });
  }, []);

  const load = useCallback(async () => {
    const my = ++gen.current;
    setDoc((d) => ({ ...d, status: 'loading', error: null }));
    setOlder({ busy: false, error: null });
    setPollError(null);
    try {
      const { data } = await api.get(`/servers/${sid}/log`, { query: { limit: PAGE_LIMIT, ...filters } });
      if (my !== gen.current) return;
      fetchedAt.current = Date.now();
      setExpanded(new Set());
      setDoc({
        status: 'ok', error: null, rows: keyed(data.entries || []), next: data.next ?? null, head: data.head ?? null,
        total: data.total, scanned: data.scanned, lastCount: (data.entries || []).length, fresh: new Set(),
      });
    } catch (e) {
      if (my !== gen.current) return;
      const err = /** @type {any} */ (e);
      // The backend rejects kinds it does not know (400 with the valid list). Drop any
      // stale persisted kinds and try again.
      const valid = err && err.code === 'bad_request' && Array.isArray(err.details?.kinds) ? err.details.kinds : null;
      if (valid && [...hidden].some((k) => !valid.includes(k))) {
        setHidden((cur) => new Set([...cur].filter((k) => valid.includes(k))));
        return;
      }
      setDoc((d) => ({ ...d, status: 'error', error: err }));
    }
  }, [sid, filters, hidden, setHidden]);

  useEffect(() => {
    load();
  }, [load]);

  const loadOlder = useCallback(async () => {
    const d = docRef.current;
    if (!d.next || olderBusy.current) return;
    const my = gen.current;
    olderBusy.current = true;
    setOlder({ busy: true, error: null });
    try {
      const { data } = await api.get(`/servers/${sid}/log`, { query: { limit: PAGE_LIMIT, ...filters, cursor: d.next } });
      if (my !== gen.current) return;
      const entries = data.entries || [];
      setDoc((cur) => ({
        ...cur, rows: [...cur.rows, ...keyed(entries)], next: data.next ?? null, total: data.total,
        scanned: cur.scanned + data.scanned, lastCount: entries.length,
      }));
      setOlder({ busy: false, error: null });
    } catch (e) {
      if (my !== gen.current) return;
      setOlder({ busy: false, error: e });
    } finally {
      olderBusy.current = false;
    }
  }, [sid, filters]);

  const poll = useCallback(async () => {
    const d = docRef.current;
    if (polling.current || d.status !== 'ok' || !d.head) return;
    polling.current = true;
    const my = gen.current;
    try {
      const { data } = await api.get(`/servers/${sid}/log`, { query: { limit: PAGE_LIMIT, ...filters, after: d.head } });
      if (my !== gen.current) return;
      fetchedAt.current = Date.now();
      setPollError(null);
      if (data.exhausted === false) {
        // More new entries than one page: there would be a hole between them and what we
        // show. Start over from the newest page.
        load();
        return;
      }
      const entries = data.entries || [];
      setDoc((cur) => {
        if (!entries.length) return { ...cur, head: data.head ?? cur.head, total: data.total, scanned: cur.scanned + data.scanned };
        const add = keyed(entries);
        return {
          ...cur, rows: [...add, ...cur.rows], head: data.head ?? cur.head, total: data.total,
          scanned: cur.scanned + data.scanned, fresh: new Set(add.map((r) => r._k)),
        };
      });
    } catch (e) {
      if (my === gen.current) setPollError(e);
    } finally {
      polling.current = false;
    }
  }, [sid, filters, load]);

  const following = follow && visible && atTop && doc.status === 'ok' && !!doc.head;
  useEffect(() => {
    if (!following) return undefined;
    // Poll POLL_MS after the last fetch: at once when resuming after a pause, a full
    // interval after a fresh first page.
    let timer = 0;
    let stopped = false;
    const tick = async () => {
      await poll();
      if (!stopped) timer = window.setTimeout(tick, POLL_MS);
    };
    timer = window.setTimeout(tick, Math.max(0, POLL_MS - (Date.now() - fetchedAt.current)));
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [following, poll]);

  const toggleKind = (/** @type {string} */ k) =>
    setHidden((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const toggleRow = useCallback((/** @type {number} */ k) => {
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }, []);
  const openSession = useCallback((/** @type {number} */ s) => setSession(s), []);
  const toTop = () => {
    const smooth = document.documentElement.getAttribute('data-theme') !== 'monochrome' &&
      !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: smooth ? 'smooth' : 'auto' });
  };

  const isDefault = sameSet(hidden, DEFAULT_HIDDEN);
  const needle = q;

  // --------------------------------------------------------------- list
  let body;
  if (doc.status === 'error' && !doc.rows.length) {
    body = html`<${ErrorState} error=${doc.error} onRetry=${load} />`;
  } else if (doc.status === 'loading' && !doc.rows.length) {
    body = html`<${Skeleton} variant="text" rows=${10} label="Loading log" />`;
  } else {
    const items = [];
    let lastDay = '';
    for (const row of doc.rows) {
      const day = formatDate(row.ts);
      if (day !== lastDay) {
        items.push(html`<li key=${'d' + row._k} class="log-day" role="presentation"><span>${day}</span></li>`);
        lastDay = day;
      }
      const a = row.actor;
      const u = a && users ? users.get(a.session) : undefined;
      items.push(html`<${LogRow} key=${row._k} sid=${sid} row=${row} needle=${needle}
        online=${!!(u && a && u.name === a.name)} expanded=${expanded.has(row._k)} fresh=${doc.fresh.has(row._k)}
        onToggle=${toggleRow} onOpen=${openSession} />`);
    }
    const scanCapped = filtered && !!doc.next && doc.lastCount < PAGE_LIMIT;
    body = html`
      ${doc.status === 'error' ? html`<${ErrorState} compact error=${doc.error} onRetry=${load} />` : null}
      ${doc.rows.length
        ? html`<ol class=${cx('log-list', doc.status === 'loading' && 'is-refreshing')} aria-busy=${doc.status === 'loading' ? 'true' : undefined}
            aria-label="Log entries, newest first">${items}</ol>`
        : html`<${EmptyState} icon="∅" title=${filtered ? 'No matching entries' : 'The log is empty'}
            class=${doc.status === 'loading' ? 'is-refreshing' : ''}>
            ${filtered
              ? doc.next
                ? `Nothing matched in the newest ${formatCount(doc.scanned)} of ${formatCount(doc.total)} entries.`
                : 'Nothing in the log matches the search and filters.'
              : null}
          </${EmptyState}>`}
      <div class="log-foot">
        <span class="log-stats" aria-live="polite">${filtered
          ? html`showing ${formatCount(doc.rows.length)} · scanned ${formatCount(Math.min(doc.scanned, doc.total))} of ${formatCount(doc.total)}`
          : html`showing ${formatCount(doc.rows.length)} of ${formatCount(doc.total)}`}${doc.next ? null : html` · <span class="muted">end of log</span>`}</span>
        ${doc.next
          ? html`<${Button} variant="secondary" busy=${older.busy} onClick=${loadOlder}>${scanCapped ? 'Keep searching' : 'Load older'}</${Button}>`
          : null}
      </div>
      ${older.error ? html`<${ErrorState} compact error=${older.error} onRetry=${loadOlder} />` : null}`;
  }

  const pausedWhy = !follow ? '' : !visible ? 'tab hidden' : !atTop ? 'scrolled down' : '';
  const followLabel = !follow ? 'Follow' : pausedWhy ? 'Paused' : 'Following';
  const followTitle = !follow
    ? 'Follow is off: new entries are not loaded'
    : pausedWhy
      ? `Follow paused (${pausedWhy}). Scroll to the top to resume.`
      : `Checking for new entries every ${POLL_MS / 1000} s`;

  return html`<section class="page log-page" aria-labelledby="log-title">
    <div class="log-head">
      <h2 id="log-title">Log</h2>
      ${st && !st.server.running ? html`<span class="muted small">server stopped</span>` : null}
      <span class="grow"></span>
      <${Chip} class=${cx('log-follow', follow && !pausedWhy && 'is-live')} pressed=${follow}
        icon=${follow ? (pausedWhy ? '⏸' : '◉') : '○'} title=${followTitle}
        onClick=${() => setFollow((f) => !f)}>${followLabel}</${Chip}>
      <${IconButton} label="Reload log" icon="⟳" busy=${doc.status === 'loading' && doc.rows.length > 0} onClick=${load} />
    </div>
    <form class="log-search" role="search" onSubmit=${(e) => { e.preventDefault(); setQNow(query.trim()); }}>
      <${TextInput} type="search" value=${query} onChange=${setQuery} placeholder="Search text"
        aria-label="Search the log" autocomplete="off" enterkeyhint="search" />
    </form>
    <div class="log-filters" role="group" aria-labelledby="log-hide-label">
      <span id="log-hide-label" class="log-hide-label">Hide:</span>
      ${KINDS.map(([k, label]) => html`<${Chip} key=${k} excluded=${hidden.has(k)} title=${hidden.has(k) ? `Show ${label}` : `Hide ${label}`}
        onClick=${() => toggleKind(k)}>${label}</${Chip}>`)}
      ${isDefault
        ? null
        : html`<button type="button" class="log-reset" onClick=${() => setHidden(() => new Set(DEFAULT_HIDDEN))}>Reset</button>`}
    </div>
    ${pollError && following
      ? html`<p class="log-poll-error small" role="status"><span aria-hidden="true">⚠ </span>Could not check for new entries: ${pollError.message}. Retrying.</p>`
      : null}
    <div ref=${listRef} class="log-anchor"></div>
    ${body}
    ${follow && !atTop && doc.status === 'ok'
      ? html`<button type="button" class="log-jump" onClick=${toTop}>
          <span aria-hidden="true">↑ </span>Newest<span class="log-jump-note"> · follow paused</span></button>`
      : null}
    ${session != null
      ? html`<${UserSheet} sid=${sid} session=${session} open=${true} onClose=${() => setSession(null)}
          onAfterClose=${() => {
            const h = pendingNav.current;
            pendingNav.current = null;
            if (h) navigate(h);
          }}
          actions=${(/** @type {any} */ u, /** @type {{disconnected: boolean}} */ { disconnected }) => html`<${UserActions}
            sid=${sid} user=${u} disconnected=${disconnected} onGone=${() => setSession(null)}
            go=${(/** @type {string} */ href) => {
              pendingNav.current = href;
              setSession(null);
            }} />`} />`
      : null}
  </section>`;
}

/** @param {{params: {sid: number}}} props */
export default function LogPage({ params }) {
  // Keyed by sid: switching servers starts from a clean list, cursor and follow state.
  return html`<${LogView} key=${params.sid} sid=${params.sid} />`;
}
