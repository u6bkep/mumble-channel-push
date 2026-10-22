// @ts-check
/**
 * Registered users (`/s/:sid/users`, spec B.6, task F6).
 *
 * Data: the full {uid, name} list from GET /registrations (one Ice call) through
 * store.getRegistrations (60 s cache), refetched on `invalidate {resource: "registrations"}`,
 * when the stream comes back live, and from the refresh button. Search and sort run on the
 * client over a precomputed lower-case index, so filtering 1,000+ rows is a plain array pass.
 * Online state and channel are live, joined via LiveUser.userid.
 *
 * Rendering: rows have a fixed height (44px) and lists longer than 200 rows are windowed
 * against the page scroll (only the visible rows plus an overscan are in the DOM).
 * Phone: tapping a row opens /s/:sid/users/:uid. Desktop (>= 1024px): a table-like list with
 * a ⋮ menu (Open, Set password, Delete) and a detail pane (RegistrationDetail) on the right.
 */
import { html, useState, useEffect, useMemo, useRef, useLayoutEffect } from '../../vendor/preact-htm.mjs';
import { getRegistrations, useServer, useStream, useInvalidate } from '../lib/store.js';
import { getPref, setPref } from '../lib/prefs.js';
import { formatCount, plural } from '../lib/format.js';
import { api } from '../lib/api.js';
import { searchIndex, matchesQuery, useOnlineByUid } from '../components/RegisteredUserPicker.js';
import { RegistrationDetail, PasswordSheet, deleteRegistration, useMedia, errText } from './user.js';
import { Button, cx } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { TextInput } from '../components/TextInput.js';
import { Select } from '../components/Select.js';
import { Menu } from '../components/Menu.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';

/** @typedef {import('../lib/types.js').RegistrationListItem} RegistrationListItem */
/** @typedef {RegistrationListItem & {key: string, tag: string}} Indexed */

const ROW_H = 44; // keep in sync with .rg-row in css/registrations.css
const WINDOW_OVER = 200; // window lists longer than this
const OVERSCAN = 12;

const SORTS = [
  { value: 'name', label: 'Name' },
  { value: 'id', label: 'Id' },
  { value: 'online', label: 'Online first' },
];

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
/** @param {Indexed} a @param {Indexed} b */
const byName = (a, b) => collator.compare(a.name, b.name) || a.uid - b.uid;

/**
 * Visible slice [start, end) of a fixed-row-height list inside the page scroll.
 * @param {number} count @param {{current: HTMLElement|null}} ref @param {boolean} enabled
 */
function useWindowed(count, ref, enabled) {
  const [range, setRange] = useState(/** @type {[number, number]} */ ([0, Math.min(count, 60)]));
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    let raf = 0;
    const calc = () => {
      raf = 0;
      const el = ref.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      const s = Math.max(0, Math.min(count, Math.floor(-top / ROW_H) - OVERSCAN));
      const e = Math.max(s, Math.min(count, Math.ceil((window.innerHeight - top) / ROW_H) + OVERSCAN));
      setRange((r) => (r[0] === s && r[1] === e ? r : [s, e]));
    };
    const on = () => {
      if (!raf) raf = requestAnimationFrame(calc);
    };
    calc();
    window.addEventListener('scroll', on, { passive: true });
    window.addEventListener('resize', on);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', on);
      window.removeEventListener('resize', on);
    };
  }, [count, enabled]);
  return enabled ? range : /** @type {[number, number]} */ ([0, count]);
}

/** @param {{params: {sid: number}}} props */
export default function UsersPage({ params }) {
  const sid = params.sid;
  const desktop = useMedia('(min-width: 1024px)');
  const st = useServer(sid);
  const stream = useStream();
  const online = useOnlineByUid(sid);

  /** @type {[{status: 'loading'|'ok'|'error', users: RegistrationListItem[], count: number, error: any}, any]} */
  const [doc, setDoc] = useState({ status: 'loading', users: [], count: 0, error: null });
  const [refreshing, setRefreshing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [q, setQ] = useState('');
  const [sort, setSortState] = useState(() => {
    const v = getPref('users.sort', 'name');
    return SORTS.some((s) => s.value === v) ? v : 'name';
  });
  const [sel, setSel] = useState(/** @type {number|null} */ (null));
  const [pwFor, setPwFor] = useState(/** @type {RegistrationListItem|null} */ (null));
  const seq = useRef(0);

  /** @param {boolean} force */
  const load = async (force) => {
    const n = ++seq.current;
    try {
      const data = await getRegistrations(sid, { force });
      if (n === seq.current) setDoc({ status: 'ok', users: data.users || [], count: data.count ?? (data.users || []).length, error: null });
    } catch (error) {
      if (n === seq.current) setDoc((d) => ({ ...d, status: d.status === 'ok' ? 'ok' : 'error', error }));
      if (doc.status === 'ok') toast(`Refresh failed: ${errText(error)}`, { kind: 'error' });
    }
  };
  useEffect(() => {
    load(false);
  }, [sid]);
  useInvalidate(sid, 'registrations', undefined, () => load(true));
  // Registrations changed by other tools during a stream outage are otherwise unseen.
  const wasLive = useRef(stream.state === 'live');
  useEffect(() => {
    if (stream.state === 'live' && !wasLive.current && doc.status !== 'loading') load(true);
    wasLive.current = stream.state === 'live';
  }, [stream.state]);

  const refresh = async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  };

  /** @param {string} v */
  const setSort = (v) => {
    setSortState(v);
    setPref('users.sort', v);
  };

  const index = useMemo(() => searchIndex(doc.users), [doc.users]);
  const query = q.trim().toLowerCase();
  const filtered = useMemo(() => (query ? index.filter((u) => matchesQuery(u, query)) : index), [index, query]);
  const rows = useMemo(() => {
    const out = filtered.slice();
    if (sort === 'id') out.sort((a, b) => a.uid - b.uid);
    else if (sort === 'online') out.sort((a, b) => (online.has(b.uid) ? 1 : 0) - (online.has(a.uid) ? 1 : 0) || byName(a, b));
    else out.sort(byName);
    return out;
  }, [filtered, sort, sort === 'online' ? online : null]);

  const listRef = useRef(/** @type {HTMLElement|null} */ (null));
  const windowed = rows.length > WINDOW_OVER;
  const [start, end] = useWindowed(rows.length, listRef, windowed);

  // Drop a desktop selection whose registration disappeared.
  useEffect(() => {
    if (sel != null && doc.status === 'ok' && !doc.users.some((u) => u.uid === sel)) setSel(null);
  }, [doc.users]);

  const startServer = async () => {
    setStarting(true);
    try {
      await api.post(`/servers/${sid}/start`, { body: {} });
      toast(`Started ${st ? st.server.name : `server ${sid}`}`, { kind: 'success' });
      await load(true);
    } catch (e) {
      toast(`Start failed: ${errText(e)}`, { kind: 'error' });
    } finally {
      setStarting(false);
    }
  };

  const name = st ? st.server.name : `Server ${sid}`;
  const head = html`<div class="rg-head">
    <h2 class="rg-title">Users <span class="rg-title-sub">· ${name}</span></h2>
    <${IconButton} label="Refresh" icon="⟳" busy=${refreshing} onClick=${refresh} />
    <${Button} variant="primary" href=${`/s/${sid}/users/new`} icon="+">Register</${Button}>
  </div>`;

  if (doc.status === 'loading') {
    return html`<div class="page rg-page">${head}<${Skeleton} rows=${10} label="Loading registered users" /></div>`;
  }
  if (doc.status === 'error') {
    return html`<div class="page rg-page">${head}
      <${ErrorState} error=${doc.error} onRetry=${refresh} retrying=${refreshing}>
        ${doc.error && doc.error.code === 'server_stopped'
          ? html`<${Button} variant="primary" busy=${starting} onClick=${startServer}>Start server</${Button}>`
          : null}
      </${ErrorState}></div>`;
  }

  const total = doc.users.length;
  if (total === 0) {
    return html`<div class="page rg-page">${head}
      <${EmptyState} icon="☺" title="No registered users"
        action=${html`<${Button} variant="primary" href=${`/s/${sid}/users/new`}>Register one</${Button}>`}>
        Registered users keep their name and can be given permissions and group memberships.
      </${EmptyState}></div>`;
  }

  /** @param {Indexed} u */
  const menuItems = (u) => [
    { label: 'Open', href: `/s/${sid}/users/${u.uid}` },
    { label: u.uid === 0 ? 'Set SuperUser password…' : 'Set password…', onSelect: () => setPwFor({ uid: u.uid, name: u.name }) },
    {
      label: 'Delete…',
      danger: true,
      hidden: u.uid === 0,
      onSelect: async () => {
        if ((await deleteRegistration(sid, u)) && sel === u.uid) setSel(null);
      },
    },
  ];

  /** @param {Indexed} u */
  const row = (u) => {
    const on = online.get(u.uid);
    const ch = on && st ? st.channels.get(on.channel) : undefined;
    const href = `/s/${sid}/users/${u.uid}`;
    return html`<li key=${u.uid} class=${cx('rg-item', sel === u.uid && 'is-selected')}>
      <a class="rg-row" href=${href} aria-current=${sel === u.uid ? 'true' : undefined}
        onClick=${desktop
          ? (/** @type {MouseEvent} */ e) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              setSel(u.uid);
            }
          : undefined}>
        <span class="rg-dot" aria-hidden="true">${on ? '●' : ''}</span>
        <span class="rg-name">${u.name}${on ? html`<span class="sr-only"> (online)</span>` : null}</span>
        <span class="rg-uid">#${u.uid}</span>
        <span class="rg-where">${u.uid === 0 ? '(admin account)' : on ? (ch ? `in ${ch.name}` : 'online') : ''}</span>
      </a>
      ${desktop ? html`<${Menu} label=${`Actions for ${u.name}`} items=${menuItems(u)} />` : null}
    </li>`;
  };

  const visible = rows.slice(start, end);
  const status = query
    ? `${formatCount(rows.length)} of ${formatCount(total)} match`
    : plural(total, 'registered user');

  const list = rows.length === 0
    ? html`<${EmptyState} compact title=${`No users match “${q.trim()}”`}>
        <${Button} size="sm" variant="ghost" onClick=${() => setQ('')}>Clear search</${Button}>
      </${EmptyState}>`
    : html`<div class="rg-table">
        ${desktop
          ? html`<div class="rg-row rg-row-head" aria-hidden="true">
              <span class="rg-dot"></span><span class="rg-name">Name</span><span class="rg-uid">Id</span>
              <span class="rg-where">Channel</span>
            </div>`
          : null}
        <ul class="rg-list" ref=${listRef} aria-label="Registered users"
          style=${windowed ? { height: `${rows.length * ROW_H}px` } : undefined}>
          ${windowed && start > 0 ? html`<li class="rg-spacer" aria-hidden="true" style=${{ height: `${start * ROW_H}px` }}></li>` : null}
          ${visible.map(row)}
        </ul>
      </div>`;

  return html`<div class="page rg-page">
    ${head}
    <div class="rg-toolbar">
      <${TextInput} type="search" value=${q} onChange=${setQ} class="rg-search" placeholder="Search name or #id"
        aria-label="Search registered users" autocomplete="off" autocapitalize="off" spellcheck=${false} />
      <span class="rg-sort">
        <span class="rg-sort-label" aria-hidden="true">Sort</span>
        <${Select} value=${sort} onChange=${setSort} options=${SORTS} aria-label="Sort by" />
      </span>
    </div>
    <p class="rg-status muted small" aria-live="polite">${status}${online.size ? ` · ${formatCount(online.size)} online` : ''}</p>
    <div class=${cx('rg-layout', desktop && sel != null && 'has-pane')}>
      <div class="rg-main">${list}</div>
      ${desktop && sel != null
        ? html`<aside class="rg-pane" aria-label="Registration details">
            <${RegistrationDetail} key=${sel} sid=${sid} uid=${sel} embedded
              onDeleted=${() => setSel(null)} onClose=${() => setSel(null)} />
          </aside>`
        : null}
    </div>
    ${pwFor ? html`<${PasswordSheet} sid=${sid} reg=${pwFor} open=${true} onClose=${() => setPwFor(null)} />` : null}
  </div>`;
}
