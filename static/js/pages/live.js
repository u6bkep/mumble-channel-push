// @ts-check
/**
 * Live tree (`/s/:sid/live`, spec B.2), MINIMAL VERSION from F1: the viewer parts only.
 * F3 takes this page over (admin UserSheet actions, ChannelSheet via ChannelTree's
 * onChannel, desktop inspector, drag-to-move via onDropUser).
 *
 * What is here: the full tree (all channels) from the live store, a filter box, "Hide empty"
 * (mpa.hideEmpty.<sid>, default off), expand/collapse all, per-server collapse state
 * (mpa.collapse.<sid>, new channels start expanded), and the viewer-mode UserSheet on a
 * user tap. Tapping a channel toggles it (viewer behaviour, A.3).
 */
import { html, useState, useCallback } from '../../vendor/preact-htm.mjs';
import { useServer, useServers, useStream } from '../lib/store.js';
import { getPref, setPref } from '../lib/prefs.js';
import { plural } from '../lib/format.js';
import { ChannelTree } from '../components/ChannelTree.js';
import { UserSheet } from '../components/UserSheet.js';
import { TextInput } from '../components/TextInput.js';
import { Switch } from '../components/Switch.js';
import { Button, cx } from '../components/Button.js';
import { EmptyState } from '../components/EmptyState.js';
import { Skeleton } from '../components/Skeleton.js';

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

export default function LivePage({ params }) {
  const sid = params.sid;
  const st = useServer(sid);
  const servers = useServers();
  const stream = useStream();
  const [filter, setFilter] = useState('');
  const [hideEmpty, setHideEmptyState] = useState(() => getPref(`hideEmpty.${sid}`, false) === true);
  const [session, setSession] = useState(/** @type {number|null} */ (null));
  const { collapsed, toggle, save } = useCollapse(sid);

  if (!st) {
    // The list is known (GET /servers or hello) and this sid is not in it: out of scope or gone.
    if (servers.length > 0 || stream.servers != null) {
      return html`<div class="page"><${EmptyState} title="Not permitted / not found">
        No server #${sid}. <a href="/">Home</a></${EmptyState}></div>`;
    }
    return html`<div class="page"><${Skeleton} variant="tree" rows=${6} label="Loading channels" /></div>`;
  }
  if (!st.server.running) {
    return html`<div class="page"><${EmptyState} icon="■" title="Server is stopped">
      ${st.server.name} is not running.</${EmptyState}></div>`;
  }

  const setHideEmpty = (/** @type {boolean} */ v) => {
    setHideEmptyState(v);
    setPref(`hideEmpty.${sid}`, v);
  };
  const allIds = () => [...st.channels.keys()].filter((id) => id !== 0);

  return html`<div class="page live-page">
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
    <div class=${cx('card', 'live-tree-card', 'live-sourced', !st.live && 'is-stale')}>
      <${ChannelTree} sid=${sid} mode=${hideEmpty ? 'occupied' : 'full'} density="comfortable"
        filter=${filter} collapsed=${collapsed} onToggle=${toggle}
        onUser=${(u) => setSession(u.session)} selected=${session != null ? { session } : null} />
    </div>
    ${session != null
      ? html`<${UserSheet} sid=${sid} session=${session} open=${true} onClose=${() => setSession(null)} />`
      : null}
  </div>`;
}
