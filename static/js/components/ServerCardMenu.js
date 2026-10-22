// @ts-check
/**
 * Server lifecycle actions (spec B.1 ⋮ menu, B.12 delete, D.4) and the ⋮ ServerCardMenu
 * that Home puts in a ServerCard's `menu` slot and in each StoppedGroup row (F5).
 *
 *   <ServerCardMenu st=${sidState} admin=${bool} canDelete=${bool} />
 *   <RestartBadge server=${summary} />                 // "⟳ restart needed", or nothing
 *   serverActionItems(st, {admin, canDelete})         // the same Menu items, for any Menu
 *                                                     // (e.g. ServerNav's More → server actions)
 *   startServer / stopServer / restartServer / deleteServer / copyConnectLink (st, ...)
 *
 * Every flow resolves to true when the action ran, false when it was cancelled or failed
 * (failures are toasted). Successful responses are applied to the store as if they were
 * the stream's `server` / `server_removed` events, so the UI does not wait for the echo;
 * the echo is idempotent. `server` events carry no rev, so a start/stop/restart response
 * is applied only if the store's summary object for that sid is still the one it held when
 * the request was sent. Any stream change replaces that object (summaries are immutable),
 * so if the stream already moved on (our echo, or a later change from elsewhere) it is at
 * least as fresh and the response is dropped. Comparing running/started_at instead would
 * miss start -> echo -> stop elsewhere -> late start response (the fields match again).
 * Confirmations follow B "Destructive actions":
 *   - Start: no confirmation. Ice's start does not persist `boot` [ice §B lifecycle]; the
 *     spec's "Keep starting on daemon boot" checkbox (checked) becomes the default Start
 *     item (set_boot: true) plus, only when boot is currently off, a "Start once" item.
 *   - Stop: ConfirmDialog with "Don't start on daemon boot" (checked) and, when users are
 *     online, the disconnect warning and an optional broadcast message.
 *   - Restart: the same without the boot checkbox; highlighted when restart_pending.
 *   - Delete ([A*]): typed-id ConfirmDialog; "Stop and delete" when running. On success,
 *     navigates Home unless already there.
 */
import { html, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { applyEvent, getSid, onlineCount } from '../lib/store.js';
import { navigate, getRoute } from '../lib/router.js';
import { plural } from '../lib/format.js';
import { Menu } from './Menu.js';
import { Badge } from './Badge.js';
import { confirm } from './ConfirmDialog.js';
import { toast } from './Toast.js';
import { describeError } from './ErrorState.js';
import { copyText } from './PasswordField.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/store.js').SidState} SidState */
/** @typedef {import('../lib/types.js').ServerSummary} ServerSummary */

/** @param {ServerSummary} server */
export const serverLabel = (server) => `“${server.name}”`;

/** @param {string} what @param {any} err */
function toastError(what, err) {
  const d = describeError(err);
  toast(`${what}: ${d.message || d.title}`, { kind: 'error' });
}

/** The store's summary object for a sid, compared by identity across a request. @param {number} sid */
function lifecycleOf(sid) {
  const st = getSid(sid);
  return st ? st.server : null;
}

/**
 * Apply a ServerSummary response as the stream would, unless the store's summary for that sid
 * changed since the request was sent (`before` = lifecycleOf(sid) at that time).
 * @param {ServerSummary} summary @param {ServerSummary|null} before
 */
function applySummary(summary, before) {
  if (!summary || typeof summary.sid !== 'number') return;
  if (lifecycleOf(summary.sid) !== before) return;
  applyEvent({ type: 'server', data: { sid: summary.sid, server: summary } });
}

/** @typedef {{onRequest?: () => void}} FlowOpts  onRequest: called when the request is sent */

/** @param {SidState} st @param {FlowOpts & {setBoot?: boolean}} [opts] */
export async function startServer(st, { setBoot = true, onRequest } = {}) {
  const s = st.server;
  if (onRequest) onRequest();
  const before = lifecycleOf(st.sid);
  try {
    const { data } = await api.post(`/servers/${st.sid}/start`, { body: { set_boot: setBoot } });
    applySummary(data, before);
    toast(`Started ${serverLabel(s)}`, { kind: 'success' });
    return true;
  } catch (err) {
    toastError(`Could not start ${serverLabel(s)}`, err);
    return false;
  }
}

/**
 * Stop/restart share one dialog. On a failed request the dialog reopens with the values
 * the operator entered (B "Mutations": leave the form open with its values intact).
 * @param {SidState} st @param {'stop'|'restart'} kind @param {FlowOpts} opts
 */
async function stopOrRestart(st, kind, { onRequest } = {}) {
  const s = st.server;
  const online = onlineCount(st);
  const isStop = kind === 'stop';
  let values = { message: '', noboot: true };
  for (;;) {
    /** @type {import('./ConfirmDialog.js').ConfirmField[]} */
    const fields = [];
    if (online > 0)
      fields.push({
        name: 'message', label: 'Message to users (optional)', type: 'textarea', value: values.message,
        placeholder: isStop ? 'Server going down for maintenance' : 'Restarting, back in a moment',
        help: 'Sent to every channel before the server goes down.',
      });
    if (isStop)
      fields.push({
        name: 'noboot', label: 'Don’t start on daemon boot', type: 'checkbox', value: values.noboot,
        help: 'Stopping alone does not change the boot setting. Leave this ticked so the server stays stopped when the Mumble daemon restarts.',
      });
    const pending = s.restart_pending || [];
    const body = html`<div class="srv-dialog-body">${online > 0
        ? html`<p class="srv-warn"><strong>${plural(online, 'user is', 'users are')} online</strong> and will be disconnected.</p>`
        : html`<p>Nobody is online.</p>`}
      ${!isStop && pending.length
        ? html`<p class="muted">Applies pending changes: <span class="mono">${pending.join(', ')}</span>.</p>`
        : null}</div>`;
    const v = await confirm({
      title: `${isStop ? 'Stop' : 'Restart'} ${serverLabel(s)}?`,
      body,
      confirmLabel: isStop ? 'Stop' : 'Restart',
      danger: online > 0,
      fields,
    });
    if (!v) return false;
    values = { ...values, ...v };
    const message = online > 0 && values.message.trim() ? values.message.trim() : null;
    if (onRequest) onRequest();
    const t = toast(`${isStop ? 'Stopping' : 'Restarting'} ${serverLabel(s)}…`, { timeout: 0 });
    const before = lifecycleOf(st.sid);
    try {
      const { data } = isStop
        ? await api.post(`/servers/${st.sid}/stop`, { body: { message, set_boot_false: !!values.noboot } })
        : await api.post(`/servers/${st.sid}/restart`, { body: { message } });
      t.dismiss();
      applySummary(data, before);
      toast(`${isStop ? 'Stopped' : 'Restarted'} ${serverLabel(s)}`, { kind: 'success' });
      return true;
    } catch (err) {
      t.dismiss();
      toastError(`Could not ${kind} ${serverLabel(s)}`, err);
      // A stale view (already stopped, deleted) cannot succeed on retry.
      const code = /** @type {any} */ (err).code;
      if (code === 'not_found' || code === 'server_stopped' || code === 'server_running' || code === 'forbidden') return false;
    }
  }
}

/** @param {SidState} st @param {FlowOpts} [opts] */
export const stopServer = (st, opts = {}) => stopOrRestart(st, 'stop', opts);
/** @param {SidState} st @param {FlowOpts} [opts] */
export const restartServer = (st, opts = {}) => stopOrRestart(st, 'restart', opts);

/** @param {SidState} st @param {FlowOpts} [opts] */
export async function deleteServer(st, { onRequest } = {}) {
  const s = st.server;
  const online = onlineCount(st);
  const running = s.running;
  const v = await confirm({
    title: `Delete server #${st.sid} ${serverLabel(s)}?`,
    body: html`<div class="srv-dialog-body"><p>All channels, registrations, bans and configuration for this server are deleted. This cannot be undone.</p>
      ${running
        ? html`<p class="srv-warn"><strong>It is running</strong>${online > 0 ? html` with ${plural(online, 'user')} online` : ''};
            it will be stopped first.</p>`
        : null}</div>`,
    confirmLabel: running ? 'Stop and delete' : 'Delete',
    danger: true,
    requireText: String(st.sid),
  });
  if (!v) return false;
  if (onRequest) onRequest();
  const t = toast(`Deleting ${serverLabel(s)}…`, { timeout: 0 });
  // The operator confirmed deleting this server, running or not; it may have been started
  // or stopped elsewhere while the dialog was open, so decide stop_first from the store now.
  const now = getSid(st.sid);
  const stopFirst = now ? now.server.running : running;
  try {
    await api.del(`/servers/${st.sid}`, { query: stopFirst ? { stop_first: true } : undefined });
    t.dismiss();
    applyEvent({ type: 'server_removed', data: { sid: st.sid } });
    toast(`Deleted server #${st.sid} ${serverLabel(s)}`, { kind: 'success' });
    if (getRoute().name !== 'home') navigate('/');
    return true;
  } catch (err) {
    t.dismiss();
    toastError(`Could not delete ${serverLabel(s)}`, err);
    return false;
  }
}

/** @param {SidState} st */
export async function copyConnectLink(st) {
  const url = st.server.connect_url;
  if (!url) return false;
  const ok = await copyText(url);
  toast(ok ? 'Copied the connect link' : 'Could not copy the connect link', { kind: ok ? 'success' : 'error' });
  return ok;
}

/**
 * Menu items for one server. `run(label, flow)` lets callers show a busy state: it calls
 * flow(opts) and passes an onRequest that fires once the request is actually sent (after
 * any confirmation). By default the flow just runs.
 * @param {SidState} st
 * @param {{admin?: boolean, canDelete?: boolean, copy?: boolean,
 *   run?: (busyLabel: string, flow: (o: FlowOpts) => Promise<boolean>) => void}} [opts]
 */
export function serverActionItems(st, { admin = true, canDelete = false, copy = true, run = (_l, flow) => { flow({}); } } = {}) {
  const s = st.server;
  const pending = (s.restart_pending || []).length > 0;
  /** @type {any[]} */
  const items = [];
  if (admin) {
    if (s.running) {
      items.push({ key: 'stop', label: 'Stop…', onSelect: () => run('Stopping', (o) => stopServer(st, o)) });
      items.push({
        key: 'restart', label: pending ? '⟳ Restart…' : 'Restart…', hint: pending ? 'restart needed' : undefined,
        onSelect: () => run('Restarting', (o) => restartServer(st, o)),
      });
    } else {
      items.push({
        key: 'start', label: 'Start', hint: s.boot ? undefined : 'and start on daemon boot',
        onSelect: () => run('Starting', (o) => startServer(st, { ...o, setBoot: true })),
      });
      if (!s.boot)
        items.push({
          key: 'start-once', label: 'Start once', hint: 'boot stays off',
          onSelect: () => run('Starting', (o) => startServer(st, { ...o, setBoot: false })),
        });
    }
  }
  if (copy && s.connect_url) items.push({ key: 'copy', label: 'Copy connect link', onSelect: () => copyConnectLink(st) });
  if (admin && canDelete) {
    if (items.length) items.push({ separator: true });
    items.push({ key: 'delete', label: 'Delete server…', danger: true, onSelect: () => run('Deleting', (o) => deleteServer(st, o)) });
  }
  return items;
}

/**
 * The ⋮ on a Home card or stopped row. Renders nothing when there is no action to offer.
 * While an action is in flight the trigger is disabled and a spinner with its name shows.
 * @param {{st: SidState, admin?: boolean, canDelete?: boolean, copy?: boolean, class?: string}} props
 */
export function ServerCardMenu({ st, admin = false, canDelete = false, copy = true, class: cls = '' }) {
  const [busy, setBusy] = useState(/** @type {string|null} */ (null));
  /** @param {string} label @param {(o: FlowOpts) => Promise<boolean>} flow */
  const run = (label, flow) => {
    flow({ onRequest: () => setBusy(label) }).finally(() => setBusy(null));
  };
  const items = serverActionItems(st, { admin, canDelete, copy, run });
  if (!items.length) return null;
  return html`<span class=${cx('srv-menu', cls)}>
    ${busy
      ? html`<span class="srv-busy" role="status"><span class="spinner" aria-hidden="true"></span>${busy}…</span>`
      : null}
    <${Menu} label=${`Actions for ${st.server.name}`} items=${items} disabled=${!!busy} />
  </span>`;
}

/** "⟳ restart needed" when restart-class settings changed since the server started (B.9). */
export function RestartBadge({ server }) {
  const keys = (server && server.running && server.restart_pending) || [];
  if (!keys.length) return null;
  // Wrapped in a full-width row: in the card header it sits on its own line under the name.
  return html`<span class="srv-badge-row"><${Badge} kind="warn" icon="⟳" class="srv-restart-badge"
    title=${`Changed since the last start, applied on restart: ${keys.join(', ')}`}>restart needed</${Badge}></span>`;
}

export default ServerCardMenu;
