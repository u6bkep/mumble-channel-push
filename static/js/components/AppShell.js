// @ts-check
/**
 * AppShell (spec C.1): top bar, stream health, per-server navigation, toast
 * and dialog hosts.
 *
 *   <AppShell title="Mumble"                  // shown when not on a server page
 *     sid=${1}?                                // server page: switcher + ServerNav
 *     servers=${[{sid, name, online, running}]}?  // switcher entries (permitted servers)
 *     tab="live"                               // active ServerNav tab; the switcher keeps it
 *     stream=${{state: 'live'|'connecting'|'down', daemon: {ice_connected}}}
 *     admin=${bool} serverActions=${[...Menu items]}?
 *     topExtra=${vnode}?                       // e.g. "7 online", restart badge
 *     back="/"?                                // ← link; defaults to "/" on server pages, null hides it
 *     minimal=${bool} onExitMinimal=${fn}?     // kiosk: no chrome; double-click/double-tap calls onExitMinimal
 *     settingsHref="/settings" homeHref="/">
 *     ...page...
 *   </AppShell>
 *
 * Stream health is exposed as data-stream="ok"|"warn"|"down" on .app. Content
 * that comes from the live store should carry class "live-sourced": it dims to
 * 60% while the stream is not ok. When the level is "down" a banner explains why.
 * The stream state is a prop; AppShell does not import events.js.
 */
import { html, useEffect } from '../../vendor/preact-htm.mjs';
import { StreamStatus, streamLevel, streamText } from './StreamStatus.js';
import { ServerNav } from './ServerNav.js';
import { Menu } from './Menu.js';
import { ToastHost } from './Toast.js';
import { DialogHost } from './ConfirmDialog.js';
import { cx } from './Button.js';

function ServerSwitcher({ sid, servers, tab, fallback }) {
  const cur = servers.find((s) => s.sid === sid);
  const name = cur ? cur.name : fallback;
  if (servers.length < 2) return html`<span class="topbar-name">${name}</span>`;
  return html`<${Menu} label="Switch server" align="start" triggerClass="topbar-switcher"
    trigger=${html`<span class="topbar-name">${name}</span><span class="topbar-caret" aria-hidden="true"> ▾</span><span class="sr-only"> (switch server)</span>`}
    items=${servers.map((s) => ({
      key: String(s.sid),
      label: s.name,
      hint: s.running === false ? 'stopped' : `${s.online ?? 0} online`,
      checked: s.sid === sid,
      href: `/s/${s.sid}/${tab}`,
    }))} />`;
}

export function AppShell({
  title = 'Mumble', sid = undefined, servers = [], tab = 'live', stream = undefined, admin = false,
  serverActions = [], topExtra = null, back = undefined, minimal = false, onExitMinimal = undefined,
  settingsHref = '/settings', homeHref = '/', children = null,
}) {
  const onServer = sid != null;
  const level = streamLevel(stream);
  const backHref = back === undefined ? (onServer ? homeHref : null) : back;

  useEffect(() => {
    if (!minimal || !onExitMinimal) return undefined;
    let lastTap = 0;
    let done = false;
    const exit = () => {
      if (done) return;
      done = true;
      // A double-click also selects the word under the pointer; drop it.
      try { window.getSelection()?.removeAllRanges(); } catch (e) { /* ignore */ }
      onExitMinimal();
    };
    /** @param {PointerEvent} e */
    const onPointerUp = (e) => {
      if (e.pointerType !== 'touch') return;
      const now = Date.now();
      if (now - lastTap < 350) exit();
      lastTap = now;
    };
    document.addEventListener('dblclick', exit);
    document.addEventListener('pointerup', onPointerUp);
    return () => {
      document.removeEventListener('dblclick', exit);
      document.removeEventListener('pointerup', onPointerUp);
    };
  }, [minimal, onExitMinimal]);

  const showNav = onServer && !minimal;
  return html`<div class=${cx('app', showNav && 'has-nav', minimal && 'is-minimal')} data-stream=${level}>
    ${!minimal
      ? html`<a class="skip-link" href="#main">Skip to content</a>
        <header class="topbar">
          ${backHref
            ? html`<a class="btn btn-ghost btn-icon-only topbar-back" href=${backHref} aria-label="Back" title="Back">←</a>`
            : null}
          <h1 class="topbar-title">
            ${onServer ? html`<${ServerSwitcher} sid=${sid} servers=${servers} tab=${tab} fallback=${title} />` : title}
          </h1>
          ${topExtra ? html`<div class="topbar-extra">${topExtra}</div>` : null}
          <span class="grow"></span>
          <${StreamStatus} state=${stream ? stream.state : 'connecting'} daemon=${stream ? stream.daemon : undefined} compact />
          <a class="btn btn-ghost btn-icon-only topbar-settings" href=${settingsHref} aria-label="Settings" title="Settings">⚙</a>
        </header>
        ${level === 'down' ? html`<div class="banner banner-danger" role="alert"><span aria-hidden="true">⚠ </span>${streamText(stream)}</div>` : null}`
      : null}
    <div class="app-body">
      ${showNav ? html`<${ServerNav} sid=${sid} active=${tab} admin=${admin} serverActions=${serverActions} />` : null}
      <main id="main" class="app-main" tabindex="-1">${children}</main>
    </div>
    <${ToastHost} />
    <${DialogHost} />
  </div>`;
}

export default AppShell;
