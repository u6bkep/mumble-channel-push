// @ts-check
/**
 * Home (spec B.1): who is online on every running server, live, with zero taps. This is
 * the legacy viewer's replacement (`/` honours its query parameters, A.4).
 *
 * Data: the live store only (main.js seeds it from GET /api/v1/servers and opens the one
 * SSE stream, narrowed by `servers=`). Everything here is live.
 *
 * A.4 parameters: `servers=1,3` restricts the cards (ui.serversFilter, set by main.js, which
 * also narrows the stream); `theme=` is applied by theme-init.js; `minimal=true` is
 * ui.minimal (AppShell hides the chrome; here it also hides the stopped group, the
 * New-server button and user taps, so a double-tap anywhere only exits kiosk mode);
 * `autoRefresh`, `interval` and `useSSE` are ignored and left in the URL.
 *
 * Prefs (B.13, written by Settings): mpa.home.hideEmpty (default true) chooses the occupied
 * tree; mpa.home.showDuration (default false) adds ticking online durations.
 *
 * Admin parts (F5, server lifecycle): ServerCard's `menu` slot holds the ⋮ ServerCardMenu
 * (Stop / Restart / Copy connect link / Delete; viewers get only Copy connect link) and its
 * `badges` slot the "⟳ restart needed" RestartBadge. Stopped servers go in StoppedGroup
 * (admins only). Kiosk mode shows none of these. The flows live in ServerCardMenu.js.
 */
import { html, useState } from '../../vendor/preact-htm.mjs';
import { useServers, useUi, useMe, useStream, isAdmin, onlineCount } from '../lib/store.js';
import { getPref } from '../lib/prefs.js';
import { formatTime } from '../lib/format.js';
import { ChannelTree } from '../components/ChannelTree.js';
import { UserSheet } from '../components/UserSheet.js';
import { Skeleton } from '../components/Skeleton.js';
import { EmptyState } from '../components/EmptyState.js';
import { Button, cx } from '../components/Button.js';
import { streamLevel } from '../components/StreamStatus.js';
import { ServerCardMenu, RestartBadge } from '../components/ServerCardMenu.js';
import { StoppedGroup } from '../components/StoppedGroup.js';

/** Page stylesheet (css/servers.css), loaded on demand like keys.js's settings.css. */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/servers.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="servers"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'servers');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;

/** @typedef {import('../lib/store.js').SidState} SidState */
/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

/**
 * @param {{st: SidState, streamOk: boolean, mode: 'occupied'|'full', showDuration: boolean,
 *   onUser?: (sid: number, u: LiveUser) => void, menu?: any, badges?: any}} props
 */
export function ServerCard({ st, streamOk, mode, showDuration, onUser, menu = null, badges = null }) {
  const s = st.server;
  const online = onlineCount(st);
  const fresh = streamOk && st.live;
  const loaded = st.rev != null;
  return html`<section class=${cx('card', 'server-card', 'live-sourced', !fresh && 'is-stale')}
      aria-labelledby=${`server-card-${st.sid}`} aria-busy=${loaded ? undefined : 'true'}>
    <header class="server-card-head">
      <a class="server-card-link" href=${`/s/${st.sid}/live`} id=${`server-card-${st.sid}`}>
        <span class="server-name">${s.name}</span>
      </a>
      ${badges}
      <span class="server-card-count" title=${`${online} of ${s.max_users} users online`}>
        ${online}/${s.max_users}<span class="sr-only"> online</span>
      </span>
      ${menu}
    </header>
    ${s.connect_url
      ? html`<a class="server-card-join" href=${s.connect_url} title=${`Join ${s.name} in the Mumble client`}>
          <span aria-hidden="true">▸</span>Join</a>`
      : null}
    <${ChannelTree} sid=${st.sid} mode=${mode} density="compact" showRoot=${false} identity=${false}
      showDuration=${showDuration} onUser=${onUser ? (u) => onUser(st.sid, u) : undefined} />
    <div class="updated-time" aria-live="off">
      ${!loaded ? '' : !fresh ? 'Reconnecting…' : st.updatedAt ? `Updated: ${formatTime(Math.floor(st.updatedAt / 1000))}` : ''}
    </div>
  </section>`;
}

export default function HomePage({ me }) {
  const servers = useServers();
  const ui = useUi();
  const meSt = useMe();
  const stream = useStream();
  const admin = isAdmin(meSt);
  const [sheet, setSheet] = useState(/** @type {{sid: number, session: number}|null} */ (null));

  // Read once per mount: Settings (another route) writes them, and Home remounts after.
  const [{ hideEmpty, showDuration }] = useState(() => ({
    hideEmpty: getPref('home.hideEmpty', true) !== false,
    showDuration: getPref('home.showDuration', false) === true,
  }));
  const mode = hideEmpty ? 'occupied' : 'full';
  const minimal = ui.minimal;
  const streamOk = streamLevel(stream) === 'ok';

  const filter = ui.serversFilter ? new Set(ui.serversFilter) : null;
  const visible = filter ? servers.filter((st) => filter.has(st.sid)) : servers;
  const running = visible.filter((st) => st.server.running);
  const stopped = admin && !minimal ? visible.filter((st) => !st.server.running) : [];
  // [A*] daemon-level actions: create and delete (D.4).
  const canCreate = admin && !minimal && !!me && me.servers === '*';

  const onUser = minimal ? undefined : (/** @type {number} */ sid, /** @type {LiveUser} */ u) => setSheet({ sid, session: u.session });

  // The server list arrives from GET /servers or the stream's hello; until then, one
  // generic skeleton card.
  const listKnown = servers.length > 0 || stream.servers != null;

  let body;
  if (!listKnown) {
    body = html`<div class="home-grid"><${Skeleton} variant="card" rows=${4} label="Loading servers" /></div>`;
  } else if (visible.length === 0) {
    body = html`<${EmptyState} title="No servers"
      action=${canCreate ? html`<${Button} variant="primary" href="/servers/new">Create one</${Button}>` : null}>
      ${filter ? html`None of the servers in this link (${ui.serversFilter.join(', ')}) are available.` : null}
    </${EmptyState}>`;
  } else {
    body = html`
      ${running.length
        ? html`<div class="home-grid">${running.map(
            (st) => html`<${ServerCard} key=${st.sid} st=${st} streamOk=${streamOk} mode=${mode}
              showDuration=${showDuration} onUser=${onUser}
              badges=${admin && !minimal ? html`<${RestartBadge} server=${st.server} />` : null}
              menu=${minimal ? null : html`<${ServerCardMenu} st=${st} admin=${admin} canDelete=${canCreate} />`} />`,
          )}</div>`
        : html`<${EmptyState} title="No servers are running" compact=${stopped.length > 0} />`}
      ${stopped.length
        ? html`<${StoppedGroup} servers=${stopped} expanded=${running.length === 0} canDelete=${canCreate} />`
        : null}`;
  }

  return html`<div class=${cx('page', 'home', minimal && 'is-kiosk')}>
    ${body}
    ${canCreate && listKnown
      ? html`<div class="home-actions"><${Button} href="/servers/new" icon="+">New server</${Button}></div>`
      : null}
    ${sheet
      ? html`<${UserSheet} sid=${sheet.sid} session=${sheet.session} open=${true} onClose=${() => setSheet(null)} />`
      : null}
  </div>`;
}
