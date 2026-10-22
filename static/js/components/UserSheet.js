// @ts-check
/**
 * UserSheet (spec B.2 "UserSheet, viewer mode"): who a connected user is, read live from
 * the store. A bottom sheet on phone, a right-side panel on desktop (Sheet does both), or
 * rendered in place with `inline` (desktop inspector).
 *
 *   <UserSheet sid=${1} session=${17} open=${bool} onClose=${fn}
 *     inline=${bool}?
 *     actions=${(user, {disconnected}) => vnode}?   admin extension point (F3), rendered below
 *                                                   the info. `user` is the last known state;
 *                                                   `disconnected` is true once the session left
 *     footer=${vnode}?  onAfterClose=${fn}? />
 *
 * Viewer content: name, registered/guest, channel, ticking online duration, and the status
 * icons with labels ("Self-muted", ...). No actions. When the session disconnects (or the
 * server stops) the sheet keeps the last known state and says "<name> disconnected".
 *
 * F3: build the admin sheet as a sibling that renders <UserSheet ... actions=${renderAdmin}>,
 * or compose <Sheet> + <UserInfo> directly. UserInfo is exported for that, and for the
 * session detail page.
 */
import { html, useRef } from '../../vendor/preact-htm.mjs';
import { useUser, useChannels, useMe, isAdmin } from '../lib/store.js';
import { Sheet } from './Sheet.js';
import { Duration } from './Duration.js';
import { userStatuses, statusIcon } from './StatusIcons.js';

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

/**
 * The info block. Pure: give it the user (last known) and whether it left.
 * @param {{sid: number, user: LiveUser, disconnected?: boolean}} props
 */
export function UserInfo({ sid, user, disconnected = false }) {
  const channels = useChannels(sid);
  const admin = isAdmin(useMe());
  const ch = channels && channels.get(user.channel);
  const statuses = userStatuses(user, { identity: false });
  const registered = user.userid >= 0;
  return html`<div class="user-info">
    ${disconnected
      ? html`<p class="banner banner-warn user-info-gone" role="status"><span aria-hidden="true">⚠ </span>${user.name} disconnected</p>`
      : null}
    <dl class="user-info-list">
      <dt>Account</dt>
      <dd>${registered
          ? html`<img class="icon user-icon" src=${statusIcon('registered')} alt="" width="16" height="16" /> Registered${admin ? html` <span class="muted">#${user.userid}</span>` : null}`
          : html`Guest <span class="muted">(not registered)</span>`}</dd>
      <dt>Channel</dt>
      <dd>${ch ? ch.name : disconnected ? '—' : `#${user.channel}`}</dd>
      <dt>Online</dt>
      <dd>${disconnected ? html`<span class="muted">—</span>` : html`<${Duration} since=${user.connected_at} />`}</dd>
      <dt>Status</dt>
      <dd>${statuses.length
          ? html`<ul class="user-status-list">${statuses.map(
              (s) => html`<li key=${s.key}><img class="icon user-icon" src=${s.src} alt="" width="16" height="16" /> ${s.text}</li>`,
            )}</ul>`
          : html`<span class="muted">Not muted or deafened</span>`}</dd>
      ${user.has_comment ? html`<dt>Comment</dt><dd><img class="icon user-icon" src=${statusIcon('has_comment')} alt="" width="16" height="16" /> Has a comment</dd>` : null}
    </dl>
  </div>`;
}

/**
 * @param {{sid: number, session: number|null|undefined, open?: boolean, onClose?: () => void,
 *   inline?: boolean, actions?: (u: LiveUser, s: {disconnected: boolean}) => any, footer?: any,
 *   onAfterClose?: () => void}} props
 */
export function UserSheet({ sid, session, open = true, onClose, inline = false, actions, footer, onAfterClose }) {
  const live = useUser(sid, session == null ? -1 : session);
  const last = useRef(/** @type {{session: any, user: LiveUser|null}} */ ({ session: null, user: null }));
  if (last.current.session !== session) last.current = { session, user: null };
  if (live) last.current.user = live;
  const user = live || last.current.user;
  const isOpen = (inline || open) && session != null && !!user;
  if (!isOpen || !user) return null;
  const disconnected = !live;
  return html`<${Sheet} open=${true} inline=${inline} onClose=${onClose} onAfterClose=${onAfterClose} footer=${footer}
    class="user-sheet" title=${html`<span class="user-sheet-title">${user.name}</span>`}>
    <${UserInfo} sid=${sid} user=${user} disconnected=${disconnected} />
    ${actions ? actions(user, { disconnected }) : null}
  </${Sheet}>`;
}

export default UserSheet;
