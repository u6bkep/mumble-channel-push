// @ts-check
/**
 * RegisteredUserPicker (spec C.12): choose one registered user of a server.
 *
 *   <RegisteredUserPicker sid=${1} open=${bool} onClose=${() => ...}
 *     onPick=${(item) => ...}            item = {uid, name}
 *     exclude=${Set<uid>|uid[]}?         rows shown disabled ("already added")
 *     title="Choose a registered user"? />
 *
 *   <RegisteredUserList sid onPick exclude? autoFocus? limit=100? />   the same list, inline
 *
 * Controlled: the picker never closes itself. Set open=false in onPick, or keep it open to
 * pick several (pass the growing `exclude` so picked rows turn disabled).
 *
 * Data: GET /servers/:sid/registrations through store.getRegistrations (one call, cached per
 * sid for 60 s and dropped on `invalidate {resource: "registrations"}`), filtered on the
 * client over the name and "#uid". Online users (joined via LiveUser.userid) get a dot.
 * At most `limit` matches are rendered; the status line says how many matched.
 *
 * This module also owns the loader for css/registrations.css (registrationsCssReady), shared
 * with pages/{users,user,user-new,channel}.js. It is awaited here at module evaluation (top-
 * level await, as pages/keys.js does), so importers never render unstyled.
 */
import { html, useState, useEffect, useMemo, useRef } from '../../vendor/preact-htm.mjs';
import { getRegistrations, useUsers, useInvalidate } from '../lib/store.js';
import { formatCount } from '../lib/format.js';
import { Sheet } from './Sheet.js';
import { TextInput } from './TextInput.js';
import { ErrorState } from './ErrorState.js';
import { Skeleton } from './Skeleton.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/types.js').RegistrationListItem} RegistrationListItem */

/** css/registrations.css, loaded once on demand. */
export const registrationsCssReady = new Promise((resolve) => {
  if (document.querySelector('link[data-mpa-css="registrations"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('../../css/registrations.css', import.meta.url).href;
  link.setAttribute('data-mpa-css', 'registrations');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await registrationsCssReady;

/**
 * Lower-cased search keys for a registration list (memoise on the list).
 * @param {RegistrationListItem[]} users
 * @returns {Array<RegistrationListItem & {key: string, tag: string}>}
 */
export function searchIndex(users) {
  return users.map((u) => ({ ...u, key: u.name.toLowerCase(), tag: `#${u.uid}` }));
}

/**
 * Case-insensitive match over the name and "#uid" ("#4" matches #4, #42, #142).
 * @param {{key: string, tag: string}} item
 * @param {string} q  trimmed, lower-cased, non-empty
 */
export function matchesQuery(item, q) {
  return item.key.includes(q) || item.tag.includes(q);
}

/**
 * uid -> online LiveUser for one server, from the live store.
 * @param {number} sid
 * @returns {Map<number, import('../lib/types.js').LiveUser>}
 */
export function useOnlineByUid(sid) {
  const users = useUsers(sid);
  return useMemo(() => {
    const m = new Map();
    if (users) for (const u of users.values()) if (u.userid >= 0) m.set(u.userid, u);
    return m;
  }, [users]);
}

/**
 * @param {{sid: number, onPick: (item: RegistrationListItem) => void,
 *   exclude?: Set<number>|number[]|null, autoFocus?: boolean, limit?: number}} props
 */
export function RegisteredUserList({ sid, onPick, exclude = null, autoFocus = false, limit = 100 }) {
  const [st, setSt] = useState(/** @type {{status: 'loading'|'ok'|'error', users: RegistrationListItem[], error: any}} */ ({
    status: 'loading', users: [], error: null,
  }));
  const [q, setQ] = useState('');
  const online = useOnlineByUid(sid);
  const seq = useRef(0);

  /** @param {boolean} force */
  const load = (force) => {
    const n = ++seq.current;
    getRegistrations(sid, { force }).then(
      (data) => n === seq.current && setSt({ status: 'ok', users: data.users || [], error: null }),
      (error) => n === seq.current && setSt((s) => ({ ...s, status: s.status === 'ok' ? 'ok' : 'error', error })),
    );
  };
  useEffect(() => {
    setSt({ status: 'loading', users: [], error: null });
    load(false);
  }, [sid]);
  useInvalidate(sid, 'registrations', undefined, () => load(true));

  const index = useMemo(() => searchIndex(st.users), [st.users]);
  const query = q.trim().toLowerCase();
  const matches = useMemo(() => (query ? index.filter((u) => matchesQuery(u, query)) : index), [index, query]);
  const ex = useMemo(() => (exclude instanceof Set ? exclude : new Set(exclude || [])), [exclude]);
  const shown = matches.slice(0, limit);

  let body;
  if (st.status === 'loading') body = html`<${Skeleton} rows=${5} label="Loading registered users" />`;
  else if (st.status === 'error') body = html`<${ErrorState} error=${st.error} compact onRetry=${() => load(true)} />`;
  else if (!index.length) body = html`<p class="muted rg-pick-status">No registered users on this server.</p>`;
  else if (!matches.length) body = html`<p class="muted rg-pick-status">No users match “${q.trim()}”</p>`;
  else {
    body = html`<p class="muted small rg-pick-status" aria-live="polite">
        ${matches.length > shown.length
          ? `Showing ${formatCount(shown.length)} of ${formatCount(matches.length)} matches. Type to narrow down.`
          : query
            ? `${formatCount(matches.length)} of ${formatCount(index.length)} match`
            : `${formatCount(index.length)} registered users`}
      </p>
      <ul class="rg-pick-list">
        ${shown.map((u) => {
          const on = online.get(u.uid);
          const disabled = ex.has(u.uid);
          return html`<li key=${u.uid}>
            <button type="button" class=${cx('rg-pick-row', disabled && 'is-disabled')} disabled=${disabled}
              onClick=${() => onPick({ uid: u.uid, name: u.name })}>
              <span class="rg-dot" aria-hidden="true">${on ? '●' : ''}</span>
              <span class="rg-pick-name">${u.name}</span>
              ${on ? html`<span class="sr-only"> (online)</span>` : null}
              <span class="rg-uid">#${u.uid}</span>
              ${disabled ? html`<span class="rg-pick-note">added</span>` : null}
            </button>
          </li>`;
        })}
      </ul>`;
  }

  return html`<div class="rg-pick">
    <${TextInput} type="search" value=${q} onChange=${setQ} placeholder="Search name or #id"
      aria-label="Search registered users" autocomplete="off" autocapitalize="off" spellcheck=${false}
      ...${autoFocus ? { autofocus: true } : {}} />
    ${body}
  </div>`;
}

/**
 * @param {{sid: number, open: boolean, onClose: () => void, onPick: (item: RegistrationListItem) => void,
 *   exclude?: Set<number>|number[]|null, title?: string}} props
 */
export function RegisteredUserPicker({ sid, open, onClose, onPick, exclude = null, title = 'Choose a registered user' }) {
  return html`<${Sheet} open=${open} onClose=${onClose} title=${title} initialFocus="input[type=search]">
    <${RegisteredUserList} sid=${sid} onPick=${onPick} exclude=${exclude} />
  </${Sheet}>`;
}

export default RegisteredUserPicker;
