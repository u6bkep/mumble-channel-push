// @ts-check
/**
 * SessionPicker (spec C.13): choose one connected user of a server, from the live store.
 *
 *   <SessionPicker sid=${1} open=${bool} onClose=${() => setOpen(false)}
 *     onPick=${(session, user) => ...}   session id and the LiveUser at the time of the pick
 *     exclude=${Set<session>}?           rows shown disabled
 *     title="Check permissions for…"? note=${"text" | vnode}? />
 *
 * Controlled like ChannelPicker: picking calls onClose() and then, after the sheet has
 * closed (history entry popped), onPick(session, user). Users are sorted the way the tree
 * sorts them, with their channel name shown; the search box matches user and channel names.
 * The list is live: a user who disconnects disappears from it.
 */
import { html, useEffect, useMemo, useRef, useState } from '../../vendor/preact-htm.mjs';
import { useServer } from '../lib/store.js';
import { Sheet } from './Sheet.js';
import { TextInput } from './TextInput.js';
import { UserRow } from './UserRow.js';
import { EmptyState } from './EmptyState.js';
import { compareUsers } from './ChannelTree.js';

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

const isDesktop = () => window.matchMedia('(min-width: 1024px)').matches;

/**
 * @param {{sid: number, open: boolean, onClose: () => void,
 *   onPick: (session: number, user: LiveUser) => void, exclude?: Set<number>|null,
 *   title?: any, note?: any}} props
 */
export function SessionPicker({ sid, open, onClose, onPick, exclude = null, title = 'Choose a connected user', note = null }) {
  const st = useServer(sid);
  const [filter, setFilter] = useState('');
  const pending = useRef(/** @type {LiveUser|null} */ (null));
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  useEffect(() => {
    if (!open) return;
    setFilter('');
    pending.current = null;
  }, [open]);

  const users = st ? st.users : null;
  const channels = st ? st.channels : null;
  const sorted = useMemo(() => (users ? [...users.values()].sort(compareUsers) : []), [users]);
  const q = filter.trim().toLowerCase();
  const shown = q
    ? sorted.filter((u) => {
        const c = channels && channels.get(u.channel);
        return u.name.toLowerCase().includes(q) || (!!c && c.name.toLowerCase().includes(q));
      })
    : sorted;

  /** @param {LiveUser} u */
  const pick = (u) => {
    if (exclude && exclude.has(u.session)) return;
    pending.current = u;
    onClose();
  };
  const afterClose = () => {
    const u = pending.current;
    pending.current = null;
    if (u) pickRef.current(u.session, u);
  };

  let body;
  if (!st || !st.server.running) {
    body = html`<${EmptyState} compact title="Server is not running" />`;
  } else if (sorted.length === 0) {
    body = html`<${EmptyState} compact title="Nobody is connected" />`;
  } else if (shown.length === 0) {
    body = html`<p class="empty-channel">No users match “${filter.trim()}”</p>`;
  } else {
    body = html`<ul class="tree tree-comfortable session-picker-list">
      ${shown.map((u) => {
        const c = channels && channels.get(u.channel);
        const off = !!exclude && exclude.has(u.session);
        return html`<li key=${'u:' + u.session} class="tree-item">
          ${off
            ? html`<div class="user-row" aria-disabled="true" style=${{ opacity: 0.5 }}>
                <span class="user-name">${u.name}</span><span class="muted small">${c ? c.name : ''}</span></div>`
            : html`<${UserRow} user=${u} query=${q} onTap=${pick} identity=${true} />`}
          ${!off && c ? html`<div class="muted small" style=${{ padding: '0 6px 6px 32px', marginTop: '-6px' }}>in ${c.name}</div>` : null}
        </li>`;
      })}
    </ul>`;
  }

  return html`<${Sheet} open=${open} onClose=${onClose} onAfterClose=${afterClose} title=${title}
    class="session-picker" initialFocus=${isDesktop() ? 'input[type="search"]' : undefined}>
    <div class="stack-sm">
      ${note ? html`<div class="muted small">${note}</div>` : null}
      <${TextInput} type="search" value=${filter} onChange=${setFilter} placeholder="Search users or channels"
        aria-label="Search users or channels" autocomplete="off" />
      ${body}
    </div>
  </${Sheet}>`;
}

export default SessionPicker;
