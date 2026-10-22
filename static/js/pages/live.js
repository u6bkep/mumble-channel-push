// @ts-check
/**
 * Live tree (`/s/:sid/live`, spec B.2) and session detail (`/s/:sid/session/:session`, B.3).
 *
 * One page component serves both routes (pages/session.js re-exports it). It declares
 * `LivePage.routes` and `LivePage.pageKey` so main.js keeps the same instance when the URL
 * moves between them: the tree, the filter and the scroll position survive selecting a user
 * on desktop, and going back from the phone session page.
 *
 * Phone (< 1024px):
 *   /live     the tree; a user tap opens UserSheet (admin: with UserActions), the channel
 *             ⋯ opens ChannelSheet (admin). "Details" closes the sheet and opens /session/:s.
 *   /session  a full page: live info (UserSheet inline) + the B.3 facts + the actions.
 * Desktop (>= 1024px): tree plus a 360px inspector column.
 *   Admin: selecting a user navigates to /s/:sid/session/:s (push from /live, replace between
 *   users) and the inspector shows UserSheet + UserActions; "Details" expands the B.3 facts in
 *   place (a direct load of a /session URL starts expanded). The channel ⋯ shows ChannelSheet
 *   in the inspector (URL back to /live). Dragging a user row onto a channel row moves the
 *   user, with an undo toast.
 *   Viewer: the inspector shows the viewer UserSheet; no URL change, no actions.
 *
 * Tree behaviour (from F1): full tree from the live store, filter, "Hide empty"
 * (mpa.hideEmpty.<sid>, default off), expand/collapse all, per-server collapse state
 * (mpa.collapse.<sid>; new channels start expanded). Stopped server: a card with Start for
 * admins. Disconnects and channel removals while a sheet or the inspector is open are shown
 * there ("alice disconnected", actions disabled).
 */
import { html, useState, useCallback, useEffect, useRef } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServer, useServers, useStream, useMe, useUser, isAdmin } from '../lib/store.js';
import { navigate } from '../lib/router.js';
import { getPref, setPref } from '../lib/prefs.js';
import { plural } from '../lib/format.js';
import { ChannelTree } from '../components/ChannelTree.js';
import { UserSheet } from '../components/UserSheet.js';
import { UserActions, moveUser, errorText, liveCssReady } from '../components/UserActions.js';
import { ChannelSheet } from '../components/ChannelSheet.js';
import { TextInput } from '../components/TextInput.js';
import { Switch } from '../components/Switch.js';
import { Button, cx } from '../components/Button.js';
import { EmptyState } from '../components/EmptyState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';

await liveCssReady;

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */
/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */

const DESKTOP = '(min-width: 1024px)';

function useDesktop() {
  const [desktop, setDesktop] = useState(() => window.matchMedia(DESKTOP).matches);
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP);
    const on = () => setDesktop(mq.matches);
    mq.addEventListener('change', on);
    on();
    return () => mq.removeEventListener('change', on);
  }, []);
  return desktop;
}

/** @param {number} sid */
function useCollapse(sid) {
  const key = `collapse.${sid}`;
  const [collapsed, setCollapsed] = useState(() => {
    const v = getPref(key, []);
    return new Set(Array.isArray(v) ? v.filter((n) => Number.isSafeInteger(n)) : []);
  });
  /** @param {Set<number>} next */
  const save = (next) => {
    setCollapsed(next);
    setPref(key, [...next]);
  };
  const toggle = useCallback(
    (/** @type {number} */ cid) => {
      setCollapsed((cur) => {
        const next = new Set(cur);
        if (next.has(cid)) next.delete(cid);
        else next.add(cid);
        setPref(key, [...next]);
        return next;
      });
    },
    [key],
  );
  return { collapsed, toggle, save };
}

/** Navigate without the router's scroll-to-top (the tree stays where it was). @param {string} to @param {boolean} replace */
function navigateKeepScroll(to, replace) {
  const y = window.scrollY;
  const p = navigate(to, { replace });
  window.scrollTo(0, y);
  p.then(() => window.scrollTo(0, y));
}

/** @param {{sid: number, name: string}} p */
function StoppedCard({ sid, name, admin }) {
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    try {
      await api.post(`/servers/${sid}/start`, { body: {} });
      toast(`Started ${name}`, { kind: 'success' });
    } catch (err) {
      toast(`Start failed. ${errorText(err)}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return html`<${EmptyState} icon="■" title="Server is stopped"
    action=${admin ? html`<${Button} variant="primary" busy=${busy} onClick=${start}>Start</${Button}>` : null}>
    ${name} is not running. The other tabs remain reachable.</${EmptyState}>`;
}

/**
 * The session view: UserSheet (inline) + UserActions. Handles "never seen" sessions.
 * @param {{sid: number, session: number, admin: boolean, detailed: boolean, onClose?: () => void,
 *   onDetails?: () => void, onGone?: () => void, ready: boolean}} p
 */
function SessionPanel({ sid, session, admin, detailed, onClose, onDetails, onGone, ready }) {
  const live = useUser(sid, session);
  const seen = useRef(/** @type {number|null} */ (null));
  if (live) seen.current = session;
  if (!live && seen.current !== session) {
    if (!ready) return html`<${Skeleton} rows=${5} label="Loading session" />`;
    return html`<${EmptyState} compact icon="∅" title=${`Session ${session} is not connected`}
      action=${onClose ? html`<${Button} variant="secondary" onClick=${onClose}>Close</${Button}>` : null}>
      The user may have disconnected, or the link is old.</${EmptyState}>`;
  }
  return html`<${UserSheet} sid=${sid} session=${session} inline onClose=${onClose}
    actions=${admin
      ? (/** @type {LiveUser} */ u, /** @type {{disconnected: boolean}} */ { disconnected }) => html`<${UserActions} sid=${sid} user=${u}
          disconnected=${disconnected} detailed=${detailed} onDetails=${onDetails} onGone=${onGone} />`
      : undefined} />`;
}

/**
 * @param {{params: {sid: number, session?: number}}} props
 */
export default function LivePage({ params }) {
  const sid = params.sid;
  const routeSession = params.session != null ? params.session : null;
  const st = useServer(sid);
  const servers = useServers();
  const stream = useStream();
  const admin = isAdmin(useMe());
  const desktop = useDesktop();
  const [filter, setFilter] = useState('');
  const [hideEmpty, setHideEmptyState] = useState(() => getPref(`hideEmpty.${sid}`, false) === true);
  const { collapsed, toggle, save } = useCollapse(sid);
  // Phone sheets, and the viewer's desktop inspector.
  const [sheetSession, setSheetSession] = useState(/** @type {number|null} */ (null));
  const [channelSel, setChannelSel] = useState(/** @type {number|null} */ (null));
  // Desktop: B.3 facts shown in the inspector. A direct load of a /session URL starts expanded.
  const [expanded, setExpanded] = useState(routeSession != null);
  const pendingNav = useRef(/** @type {string|null} */ (null));

  const inspector = desktop;
  const urlSelection = desktop && admin; // the selected user lives in the URL
  const userSel = urlSelection ? routeSession : sheetSession;
  const ready = !!st && st.rev != null;

  // Leaving desktop mode with a phone sheet state that no longer applies, or the reverse.
  useEffect(() => {
    if (desktop) setSheetSession(null);
  }, [desktop]);

  // ---------------------------------------------------------------- phone: session page
  if (routeSession != null && !desktop) {
    const back = `/s/${sid}/live`;
    return html`<div class="page live-session-page">
      <div class="live-session-head">
        <a class="btn btn-ghost btn-sm" href=${back}><span aria-hidden="true">← </span>Live</a>
      </div>
      <div class=${cx('live-sourced', st && !st.live && 'is-stale')}>
        <${SessionPanel} sid=${sid} session=${routeSession} admin=${admin} detailed=${true} ready=${ready}
          onGone=${() => navigate(back, { replace: true })} />
      </div>
    </div>`;
  }

  if (!st) {
    if (servers.length > 0 || stream.servers != null) {
      return html`<div class="page"><${EmptyState} title="Not permitted / not found">
        No server #${sid}. <a href="/">Home</a></${EmptyState}></div>`;
    }
    return html`<div class="page"><${Skeleton} variant="tree" rows=${6} label="Loading channels" /></div>`;
  }
  if (!st.server.running) {
    return html`<div class="page"><${StoppedCard} sid=${sid} name=${st.server.name} admin=${admin} /></div>`;
  }

  // ---------------------------------------------------------------- selection
  /** @param {LiveUser} u */
  const selectUser = (u) => {
    setChannelSel(null);
    if (urlSelection) {
      setExpanded(false);
      if (u.session !== routeSession) navigateKeepScroll(`/s/${sid}/session/${u.session}`, routeSession != null);
    } else {
      setSheetSession(u.session);
    }
  };
  /** @param {LiveChannel} c */
  const selectChannel = (c) => {
    setSheetSession(null);
    setChannelSel(c.id);
    if (urlSelection && routeSession != null) navigateKeepScroll(`/s/${sid}/live`, true);
  };
  const clearUser = () => {
    if (urlSelection) {
      if (routeSession != null) navigateKeepScroll(`/s/${sid}/live`, true);
    } else {
      setSheetSession(null);
    }
  };
  /** Phone UserSheet links: close the sheet, then navigate (Sheet's onAfterClose rule). @param {string} href */
  const goAfterClose = (href) => {
    pendingNav.current = href;
    setSheetSession(null);
  };
  const afterSheetClose = () => {
    const h = pendingNav.current;
    pendingNav.current = null;
    if (h) navigate(h);
  };
  /** @param {number} session @param {number} cid */
  const onDropUser = (session, cid) => {
    const u = st.users.get(session);
    if (u && u.channel !== cid) moveUser(sid, u, cid);
  };

  const setHideEmpty = (/** @type {boolean} */ v) => {
    setHideEmptyState(v);
    setPref(`hideEmpty.${sid}`, v);
  };
  const allIds = () => [...st.channels.keys()].filter((id) => id !== 0);
  const selected = channelSel != null ? { channel: channelSel } : userSel != null ? { session: userSel } : null;

  const tree = html`<div class=${cx('card', 'live-tree-card', 'live-sourced', !st.live && 'is-stale')}>
    <${ChannelTree} sid=${sid} mode=${hideEmpty ? 'occupied' : 'full'} density="comfortable"
      filter=${filter} collapsed=${collapsed} onToggle=${toggle}
      onUser=${selectUser} onChannel=${admin ? selectChannel : undefined}
      onDropUser=${desktop && admin ? onDropUser : undefined}
      selected=${selected} />
  </div>`;

  let side = null;
  if (inspector) {
    let content;
    if (channelSel != null && admin) {
      content = html`<${ChannelSheet} key=${'c:' + channelSel} sid=${sid} cid=${channelSel} inline onClose=${() => setChannelSel(null)} />`;
    } else if (userSel != null) {
      content = html`<${SessionPanel} key=${'u:' + userSel} sid=${sid} session=${userSel} admin=${admin} ready=${ready}
        detailed=${admin && expanded} onClose=${clearUser}
        onDetails=${() => setExpanded(true)} onGone=${clearUser} />`;
    } else {
      content = html`<${EmptyState} compact icon="☰" title="Nothing selected">
        ${admin
          ? html`Select a user for their state and actions, or a channel’s ⋯ for channel actions. Drag a user onto a channel to move them.`
          : html`Select a user to see their state.`}</${EmptyState}>`;
    }
    side = html`<aside class=${cx('live-inspector', 'live-sourced', !st.live && 'is-stale')} aria-label="Inspector">${content}</aside>`;
  }

  return html`<div class=${cx('page', 'live-page', inspector && 'has-inspector')}>
    <div class="live-toolbar">
      <${TextInput} type="search" value=${filter} onChange=${setFilter} class="live-filter"
        placeholder="Filter users & channels" aria-label="Filter users and channels" autocomplete="off" />
      <div class="live-toolbar-row">
        <${Switch} label="Hide empty" checked=${hideEmpty} onChange=${setHideEmpty} />
        <span class="grow"></span>
        <span class="muted small live-count">${plural(st.users.size, 'user')} online</span>
        <${Button} size="sm" variant="ghost" disabled=${collapsed.size === 0} onClick=${() => save(new Set())}>Expand all</${Button}>
        <${Button} size="sm" variant="ghost" onClick=${() => save(new Set(allIds()))}>Collapse all</${Button}>
      </div>
    </div>
    ${inspector ? html`<div class="live-layout">${tree}${side}</div>` : tree}
    ${!inspector && sheetSession != null
      ? html`<${UserSheet} sid=${sid} session=${sheetSession} open=${true} onClose=${() => setSheetSession(null)}
          onAfterClose=${afterSheetClose}
          actions=${admin
            ? (/** @type {LiveUser} */ u, /** @type {{disconnected: boolean}} */ { disconnected }) => html`<${UserActions} sid=${sid} user=${u}
                disconnected=${disconnected} go=${goAfterClose} onGone=${() => setSheetSession(null)} />`
            : undefined} />`
      : null}
    ${!inspector && channelSel != null && admin
      ? html`<${ChannelSheet} sid=${sid} cid=${channelSel} open=${true} onClose=${() => setChannelSel(null)} />`
      : null}
  </div>`;
}

/** Routes this page serves, and the instance key shared across them (see main.js). */
LivePage.routes = ['live', 'session'];
/** @param {{params: {sid: number}}} loc */
LivePage.pageKey = (loc) => `live:${loc.params.sid}`;
