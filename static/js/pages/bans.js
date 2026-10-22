// @ts-check
/**
 * Bans page (spec B.8, route /s/:sid/bans, task F4).
 *
 * Data: on-demand GET /servers/:sid/bans, refetched on `invalidate {resource: "bans"}`, when the
 * stream comes back live (bans changed during an outage are otherwise unseen), and from the
 * refresh button. Every write sends If-Match with the latest known etag. Ban ids are content
 * hashes, so "the id is still in the freshly loaded list" means "that ban is unchanged".
 *
 * 412 handling (B.8): the list is reloaded ("Ban list changed, reloaded"), then
 *   create  is replayed once against the fresh list (skipped if an identical ban now exists);
 *   edit    keeps the sheet open with the user's values and asks to save again, or, if the
 *           ban was changed or removed elsewhere, offers "Save as new ban";
 *   delete  asks again (ConfirmDialog) if the ban is still there, else says it is gone.
 * Removing is undoable: Undo re-adds the ban with its original start and duration.
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useInvalidate, useStream, useServer, isAdmin, useMe } from '../lib/store.js';
import { formatAddress, formatDate, formatDateTime, formatAbsolute, formatDuration, formatTimeShort, nowSecs, shortHash, plural } from '../lib/format.js';
import { BanForm } from '../components/BanForm.js';
import { Sheet } from '../components/Sheet.js';
import { Button } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { TextInput } from '../components/TextInput.js';
import { Segmented } from '../components/Segmented.js';
import { Menu } from '../components/Menu.js';
import { Badge } from '../components/Badge.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';
import { confirm } from '../components/ConfirmDialog.js';

/** @typedef {import('../lib/types.js').Ban} Ban */
/** @typedef {import('../lib/types.js').BanInput} BanInput */

// ------------------------------------------------------------------ styles

const CSS = `
.bans-head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.bans-head h2 { margin: 0; flex: 1 1 auto; }
.bans-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
.bans-search { flex: 1 1 220px; min-width: 0; }
.bans-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between;
  margin-bottom: 8px; font-size: 0.875rem; color: var(--muted-color); }
.bans-list { list-style: none; margin: 0; padding: 0; background: var(--container-bg);
  border: 1px solid var(--server-border); border-radius: var(--radius); }
.ban-card { display: flex; align-items: flex-start; border-top: 1px solid var(--server-border); }
.ban-card:first-child { border-top: 0; }
.ban-card.is-pending, .bans-table tr.is-pending { opacity: 0.5; }
.ban-card-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px;
  padding: 10px 4px 10px 12px; min-height: var(--row-height); background: none; border: 0; color: inherit;
  font: inherit; text-align: left; cursor: pointer; }
.ban-card-main:hover { background: var(--surface-2); }
.ban-card-main:disabled { cursor: default; }
.ban-line { display: flex; flex-wrap: wrap; column-gap: 8px; align-items: baseline; min-width: 0; }
.ban-target { font-family: var(--font-mono); font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
.ban-ends { white-space: nowrap; font-size: 0.875rem; flex: none; margin-left: auto; }
.ban-sub { font-size: 0.875rem; overflow-wrap: anywhere; }
.ban-when { font-size: 0.8125rem; color: var(--muted-color); }
.ban-card .menu { flex: none; }
.bans-table-wrap { overflow-x: auto; background: var(--container-bg); border: 1px solid var(--server-border);
  border-radius: var(--radius); }
.bans-table { width: 100%; border-collapse: collapse; }
.bans-table th, .bans-table td { text-align: left; padding: 8px 10px; vertical-align: middle;
  border-top: 1px solid var(--server-border); }
.bans-table thead th { border-top: 0; font-size: 0.8125rem; font-weight: 600; color: var(--muted-color);
  background: var(--surface-2); white-space: nowrap; }
.bans-table tbody tr { cursor: pointer; }
.bans-table tbody tr:hover { background: var(--surface-2); }
.bans-table td.ban-col-menu { width: 52px; padding: 0 4px; text-align: right; }
.bans-table .ban-cell-wrap { overflow-wrap: anywhere; max-width: 22em; }
.ban-edit-link { background: none; border: 0; padding: 0; margin: 0; font: inherit; color: inherit; cursor: pointer;
  text-align: left; font-family: var(--font-mono); font-weight: 600; overflow-wrap: anywhere; }
.ban-edit-link:hover { text-decoration: underline; }
.bans-conflict { padding: 10px 12px; border-radius: var(--radius); border: 1px solid currentColor;
  background: var(--warn-bg); color: var(--warn); }
.bans-conflict strong { display: block; }
.bans-conflict p { margin: 4px 0 0; color: var(--text-color); }
.bans-expired-note { margin: 12px 0 0; font-size: 0.875rem; color: var(--muted-color); }
`;

let stylesAdopted = false;
function adoptStyles() {
  if (stylesAdopted) return;
  stylesAdopted = true;
  try {
    const s = new CSSStyleSheet();
    s.replaceSync(CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, s];
  } catch (e) {
    console.warn('bans: constructed stylesheets unavailable', e);
  }
}

// ------------------------------------------------------------------ helpers

/** @param {string} q */
function useMedia(q) {
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    on();
    return () => mq.removeEventListener('change', on);
  }, [q]);
  return m;
}

/** Re-render every `ms` (expiry is judged on the client, so it moves while the page is open). */
function useNow(ms) {
  const [now, setNow] = useState(nowSecs);
  useEffect(() => {
    const t = setInterval(() => setNow(nowSecs()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** @param {Ban} b @param {number} now */
const isExpired = (b, now) => b.expires_at != null && b.expires_at <= now;

/** Short label naming a ban in toasts and dialogs. @param {Ban} b */
function banLabel(b) {
  if (b.address) return formatAddress(b.address);
  return `cert ${shortHash(b.hash)}`;
}

/** @param {Ban} b @returns {BanInput} */
function inputOf(b) {
  return { address: b.address, name: b.name, hash: b.hash, reason: b.reason, start: b.start, duration: b.duration };
}

/** Same ban content (ignores start), for the create-replay duplicate check. @param {Ban} b @param {BanInput} i */
function sameContent(b, i) {
  return (b.address || null) === (i.address || null) && (b.hash || '') === (i.hash || '') && b.name === i.name && b.reason === i.reason;
}

/** "permanent" / "ends in 2d 4h" / "expired 3d ago". @param {Ban} b @param {number} now */
function endsText(b, now) {
  if (b.expires_at == null) return 'permanent';
  if (b.expires_at > now) return `ends in ${formatDuration(b.expires_at - now)}`;
  return `expired ${formatDuration(now - b.expires_at)} ago`;
}

/** @param {any} e */
const silent = (e) => Object.assign(e instanceof Error ? e : new Error(String(e)), { silent: true });

const FILTERS = /** @type {const} */ (['active', 'expired', 'all']);

// ------------------------------------------------------------------ page

/** @param {{params: {sid: number}}} props */
export default function BansPage({ params }) {
  adoptStyles();
  const sid = params.sid;
  const base = `/servers/${sid}/bans`;
  const desktop = useMedia('(min-width: 1024px)');
  const now = useNow(30000);
  const stream = useStream();
  const server = useServer(sid);
  const admin = isAdmin(useMe());

  /** @type {[{status: 'loading'|'ok'|'error', bans: Ban[], error: any, fetchedAt: number|null}, any]} */
  const [doc, setDoc] = useState({ status: 'loading', bans: [], error: null, fetchedAt: null });
  const [reloading, setReloading] = useState(false);
  const [filter, setFilter] = useState(/** @type {typeof FILTERS[number]} */ ('active'));
  const [query, setQuery] = useState('');
  /** @type {[null | {mode: 'create'} | {mode: 'edit', ban: Ban, reloaded?: boolean}, any]} */
  const [sheet, setSheet] = useState(null);
  const [pending, setPending] = useState(/** @type {Set<string>} */ (new Set()));
  const [bulkBusy, setBulkBusy] = useState(false);
  const [starting, setStarting] = useState(false);

  // Latest known etag and list (refs, so async flows read current values).
  const etagRef = useRef(/** @type {string|null} */ (null));
  const bansRef = useRef(/** @type {Ban[]} */ ([]));
  // Out-of-order protection: only the newest GET applies, and a GET that started before a
  // write finished is discarded (and re-issued) so it cannot roll the etag back.
  const fetchSeq = useRef(0);
  const writeEpoch = useRef(0);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  /** @param {Ban[]} bans @param {string|null} etag */
  const applyList = (bans, etag) => {
    bansRef.current = bans;
    etagRef.current = etag;
    if (mounted.current) setDoc({ status: 'ok', bans, error: null, fetchedAt: nowSecs() });
  };

  const latestLoad = useRef(/** @type {Promise<Ban[]|null>|null} */ (null));
  /**
   * GET the list. A call overtaken by a newer one resolves with the newer call's result.
   * @returns {Promise<Ban[]|null>} the fresh list, or null if the load failed
   */
  const load = useCallback(() => {
    const p = loadOnce();
    latestLoad.current = p;
    return p;
  }, [base]);
  /** @returns {Promise<Ban[]|null>} */
  async function loadOnce() {
    const id = ++fetchSeq.current;
    const epoch = writeEpoch.current;
    try {
      const { data, etag } = await api.get(base);
      if (id !== fetchSeq.current) return /** @type {Promise<Ban[]|null>} */ (latestLoad.current);
      if (epoch !== writeEpoch.current) return load();
      applyList(data.bans || [], etag || data.etag);
      return bansRef.current;
    } catch (e) {
      if (id !== fetchSeq.current) return /** @type {Promise<Ban[]|null>} */ (latestLoad.current);
      if (mounted.current) {
        setDoc((d) => (d.status === 'ok' ? d : { status: 'error', bans: [], error: e, fetchedAt: null }));
        if (bansRef.current.length || etagRef.current) toast(`Could not reload bans: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
      }
      return null;
    }
  }

  const reload = async () => {
    setReloading(true);
    await load();
    if (mounted.current) setReloading(false);
  };

  useEffect(() => {
    load();
  }, [load]);
  useInvalidate(sid, 'bans', undefined, () => {
    load();
  });
  // Stream back to live after an outage: invalidates may have been missed.
  const prevStream = useRef(stream.state);
  useEffect(() => {
    if (stream.state === 'live' && prevStream.current !== 'live' && etagRef.current) load();
    prevStream.current = stream.state;
  }, [stream.state]);
  // Server started/stopped: retry the load (a stopped server answers 409).
  const running = server ? server.server.running : undefined;
  const prevRunning = useRef(running);
  useEffect(() => {
    if (prevRunning.current !== undefined && running !== prevRunning.current) load();
    prevRunning.current = running;
  }, [running]);

  /** A write succeeded: record its etag and patch the local list. @param {string|null} etag @param {(l: Ban[]) => Ban[]} fn */
  const applyWrite = (etag, fn) => {
    writeEpoch.current++;
    applyList(fn(bansRef.current), etag);
  };

  const setRowPending = (/** @type {string} */ id, /** @type {boolean} */ on) =>
    setPending((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });

  // ---------------------------------------------------------------- writes

  /**
   * POST a ban. On 412 reload and replay once (B.8: create is the replayable action).
   * @param {BanInput} input
   * @param {{replayed?: boolean}} [o]
   * @returns {Promise<Ban|null>} null when an identical ban already existed after a reload
   */
  async function createBan(input, o = {}) {
    try {
      const { data, etag } = await api.post(base, { body: input, ifMatch: etagRef.current || '*' });
      applyWrite(etag || data.etag, (l) => [...l, data.ban]);
      return data.ban;
    } catch (e) {
      const ex = /** @type {any} */ (e);
      if (ex.code !== 'stale' || o.replayed) throw e;
      const fresh = await load();
      if (!fresh) throw e;
      const dup = fresh.find((b) => sameContent(b, input));
      if (dup) {
        toast('Ban list changed, reloaded. An identical ban already exists.', { kind: 'warn' });
        return null;
      }
      const ban = await createBan(input, { replayed: true });
      toast('Ban list changed, reloaded. Your ban was added to the new list.', { kind: 'warn' });
      return ban;
    }
  }

  /** @param {BanInput} input */
  async function submitCreate(input) {
    const ban = await createBan(input);
    setSheet(null);
    if (ban) toast(`Banned ${banLabel(ban)}`, { kind: 'success' });
  }

  /** @param {Ban} target @param {BanInput} input */
  async function submitEdit(target, input) {
    const present = bansRef.current.some((b) => b.id === target.id);
    if (!present) {
      // Changed or removed elsewhere: the button reads "Save as new ban".
      const ban = await createBan(input);
      setSheet(null);
      if (ban) toast(`Saved as a new ban for ${banLabel(ban)}`, { kind: 'success' });
      return;
    }
    try {
      const { data, etag } = await api.put(`${base}/${encodeURIComponent(target.id)}`, { body: input, ifMatch: etagRef.current || '*' });
      applyWrite(etag || data.etag, (l) => l.map((b) => (b.id === target.id ? data.ban : b)));
      setSheet(null);
      toast(`Saved ban for ${banLabel(data.ban)}`, { kind: 'success' });
    } catch (e) {
      const ex = /** @type {any} */ (e);
      if (ex.code !== 'stale' && !(ex.code === 'not_found' && ex.status === 404)) throw e;
      await load();
      if (mounted.current) setSheet({ mode: 'edit', ban: target, reloaded: true });
      throw silent(e);
    }
  }

  /** @param {Ban} ban @param {{fromSheet?: boolean}} [o] */
  async function removeBan(ban, o = {}) {
    setRowPending(ban.id, true);
    try {
      const { data, etag } = await api.del(`${base}/${encodeURIComponent(ban.id)}`, { ifMatch: etagRef.current || '*' });
      applyWrite(etag || (data && data.etag), (l) => l.filter((b) => b.id !== ban.id));
      if (o.fromSheet && mounted.current) setSheet(null);
      toast(`Removed ban for ${banLabel(ban)}`, {
        kind: 'success',
        undo: async () => {
          await createBan(inputOf(ban));
        },
      });
    } catch (e) {
      const ex = /** @type {any} */ (e);
      if (ex.code === 'stale' || ex.status === 404) {
        const fresh = await load();
        const still = fresh && fresh.some((b) => b.id === ban.id);
        if (!still) {
          if (o.fromSheet && mounted.current) setSheet(null);
          toast('Ban list changed, reloaded. That ban was already removed or changed elsewhere.', { kind: 'warn' });
        } else {
          setRowPending(ban.id, false);
          const again = await confirm({
            title: 'Ban list changed',
            body: html`<p>The ban list changed since it was loaded and has been reloaded.</p>
              <p>The ban for <strong>${banLabel(ban)}</strong> is still there. Remove it now?</p>`,
            confirmLabel: 'Remove',
            danger: true,
          });
          if (again) return removeBan(ban, o);
        }
      } else {
        toast(`Could not remove the ban: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
      }
    } finally {
      if (mounted.current) setRowPending(ban.id, false);
    }
    return undefined;
  }

  /** Remove every expired ban (sequential, etag-chained). Undo re-adds them. */
  async function removeExpired() {
    const targets = bansRef.current.filter((b) => isExpired(b, nowSecs()));
    if (!targets.length) return;
    setBulkBusy(true);
    /** @type {Ban[]} */
    const removed = [];
    let stopped = /** @type {any} */ (null);
    for (const b of targets) {
      try {
        const { data, etag } = await api.del(`${base}/${encodeURIComponent(b.id)}`, { ifMatch: etagRef.current || '*' });
        applyWrite(etag || (data && data.etag), (l) => l.filter((x) => x.id !== b.id));
        removed.push(b);
      } catch (e) {
        stopped = e;
        break;
      }
    }
    if (mounted.current) setBulkBusy(false);
    const undo = removed.length
      ? async () => {
          for (const b of removed) await createBan(inputOf(b));
        }
      : undefined;
    if (stopped) {
      await load();
      const why = stopped.code === 'stale' || stopped.status === 404
        ? 'Ban list changed, reloaded.'
        : `Stopped: ${describeError(stopped).message || describeError(stopped).title}.`;
      toast(`${why} Removed ${removed.length} of ${targets.length} expired bans; try again for the rest.`, { kind: 'warn', undo });
    } else {
      toast(`Removed ${plural(removed.length, 'expired ban')}`, { kind: 'success', undo });
    }
  }

  async function startServer() {
    setStarting(true);
    try {
      await api.post(`/servers/${sid}/start`, { body: {} });
      await load();
    } catch (e) {
      toast(`Start failed: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
    } finally {
      if (mounted.current) setStarting(false);
    }
  }

  // ---------------------------------------------------------------- derived

  const all = doc.bans;
  const counts = useMemo(() => {
    let expired = 0;
    for (const b of all) if (isExpired(b, now)) expired++;
    return { all: all.length, expired, active: all.length - expired };
  }, [all, now]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = all.filter((b) => {
      const exp = isExpired(b, now);
      if (filter === 'active' && exp) return false;
      if (filter === 'expired' && !exp) return false;
      if (!q) return true;
      return [formatAddress(b.address), b.hash, b.name, b.reason].some((f) => (f || '').toLowerCase().includes(q));
    });
    return list.sort((a, b) => b.start - a.start);
  }, [all, now, filter, query]);

  // ---------------------------------------------------------------- render

  const openEdit = (/** @type {Ban} */ b) => setSheet({ mode: 'edit', ban: b });
  const menuFor = (/** @type {Ban} */ b) => html`<${Menu} label=${`Actions for ban ${banLabel(b)}`} items=${[
    { label: 'Edit…', onSelect: () => openEdit(b) },
    { separator: true },
    { label: 'Remove', danger: true, onSelect: () => removeBan(b) },
  ]} />`;

  let body;
  if (doc.status === 'loading') {
    body = html`<${Skeleton} variant="rows" rows=${4} label="Loading bans" />`;
  } else if (doc.status === 'error') {
    const err = doc.error;
    body = html`<${ErrorState} error=${err} onRetry=${reload} retrying=${reloading}>
      ${err && err.code === 'server_stopped' && admin
        ? html`<${Button} variant="primary" busy=${starting} onClick=${startServer}>Start server</${Button}>`
        : null}
    </${ErrorState}>`;
  } else if (all.length === 0) {
    body = html`<${EmptyState} icon="∅" title="No bans"
      action=${html`<${Button} variant="primary" icon="+" onClick=${() => setSheet({ mode: 'create' })}>Ban</${Button}>`}>
      Bans block new connections by address range or certificate.
    </${EmptyState}>`;
  } else if (shown.length === 0) {
    const what = filter === 'active' ? 'active bans' : filter === 'expired' ? 'expired bans' : 'bans';
    body = html`<${EmptyState} compact title=${query.trim() ? `No ${what} match “${query.trim()}”` : `No ${what}`}>
      ${filter === 'active' && counts.expired > 0
        ? html`<${Button} variant="ghost" onClick=${() => setFilter('expired')}>Show ${plural(counts.expired, 'expired ban')}</${Button}>`
        : null}
    </${EmptyState}>`;
  } else if (desktop) {
    body = html`<div class="bans-table-wrap"><table class="bans-table">
      <thead><tr>
        <th scope="col">Address</th><th scope="col">Cert</th><th scope="col">Name</th><th scope="col">Reason</th>
        <th scope="col">Start</th><th scope="col">Ends</th><th scope="col"><span class="sr-only">Actions</span></th>
      </tr></thead>
      <tbody>
        ${shown.map((b) => html`<tr key=${b.id} class=${pending.has(b.id) ? 'is-pending' : ''}
            onClick=${(/** @type {MouseEvent} */ e) => {
              if (/** @type {HTMLElement} */ (e.target).closest('button, a, .menu')) return;
              openEdit(b);
            }}>
          <td><button type="button" class="ban-edit-link" onClick=${() => openEdit(b)}
              aria-label=${`Edit ban ${banLabel(b)}`}>${b.address ? formatAddress(b.address) : html`<span class="muted">—</span>`}</button></td>
          <td class="mono" title=${b.hash || undefined}>${b.hash ? shortHash(b.hash) : html`<span class="muted">—</span>`}</td>
          <td class="ban-cell-wrap">${b.name || html`<span class="muted">—</span>`}</td>
          <td class="ban-cell-wrap">${b.reason || html`<span class="muted">—</span>`}</td>
          <td class="nowrap" title=${formatAbsolute(b.start)}>${formatDateTime(b.start)}</td>
          <td class="nowrap" title=${b.expires_at ? formatAbsolute(b.expires_at) : undefined}>
            ${isExpired(b, now) ? html`<${Badge} kind="neutral" icon="⌛">${endsText(b, now)}</${Badge}>` : endsText(b, now)}
          </td>
          <td class="ban-col-menu">${menuFor(b)}</td>
        </tr>`)}
      </tbody>
    </table></div>`;
  } else {
    body = html`<ul class="bans-list">
      ${shown.map((b) => {
        const exp = isExpired(b, now);
        const sub = [b.reason ? `“${b.reason}”` : '', b.name ? `name: ${b.name}` : ''].filter(Boolean).join(' · ');
        return html`<li key=${b.id} class=${`ban-card ${exp ? 'is-expired' : ''} ${pending.has(b.id) ? 'is-pending' : ''}`}>
          <button type="button" class="ban-card-main" onClick=${() => openEdit(b)} aria-label=${`Edit ban ${banLabel(b)}`}>
            <span class="ban-line">
              <span class="ban-target">${b.address ? formatAddress(b.address) : `cert ${shortHash(b.hash)}`}</span>
              <span class="ban-ends" title=${b.expires_at ? formatAbsolute(b.expires_at) : undefined}>
                ${exp ? html`<${Badge} kind="neutral" icon="⌛">${endsText(b, now)}</${Badge}>` : endsText(b, now)}
              </span>
            </span>
            ${b.address && b.hash ? html`<span class="ban-sub mono">cert ${shortHash(b.hash)}</span>` : null}
            ${sub ? html`<span class="ban-sub">${sub}</span>` : null}
            <span class="ban-when" title=${formatAbsolute(b.start)}>since ${formatDate(b.start)}</span>
          </button>
          ${menuFor(b)}
        </li>`;
      })}
    </ul>`;
  }

  // Sheet: conflict banner for edits.
  let sheetBody = null;
  let sheetTitle = '';
  if (sheet && sheet.mode === 'create') {
    sheetTitle = 'New ban';
    sheetBody = html`<${BanForm} key="create" mode="create" onSubmit=${submitCreate} onCancel=${() => setSheet(null)} />`;
  } else if (sheet && sheet.mode === 'edit') {
    const target = sheet.ban;
    const present = doc.bans.some((b) => b.id === target.id);
    sheetTitle = `Edit ban · ${banLabel(target)}`;
    const banner = !present
      ? html`<div class="bans-conflict" role="alert"><strong><span aria-hidden="true">⚠ </span>Ban list changed, reloaded</strong>
          <p>This ban was changed or removed elsewhere. Your edits are kept here; saving adds them as a new ban.</p></div>`
      : sheet.reloaded
        ? html`<div class="bans-conflict" role="alert"><strong><span aria-hidden="true">⚠ </span>Ban list changed, reloaded</strong>
            <p>This ban is unchanged in the new list. Save again to apply your edit.</p></div>`
        : null;
    sheetBody = html`<${BanForm} key=${'edit:' + target.id} mode="edit" initial=${target} banner=${banner}
      submitLabel=${present ? (sheet.reloaded ? 'Save again' : 'Save') : 'Save as new ban'}
      onSubmit=${(/** @type {BanInput} */ input) => submitEdit(target, input)}
      onCancel=${() => setSheet(null)}
      onRemove=${present ? () => removeBan(target, { fromSheet: true }) : undefined} />`;
  }

  const showBulk = counts.expired > 0 && filter !== 'active' && doc.status === 'ok';

  return html`<section class="page bans-page" aria-labelledby="bans-title">
    <div class="bans-head">
      <h2 id="bans-title">Bans</h2>
      <${IconButton} label="Reload bans" icon="⟳" busy=${reloading} onClick=${reload} />
      <${Button} variant="primary" icon="+" disabled=${doc.status !== 'ok'} onClick=${() => setSheet({ mode: 'create' })}>Ban</${Button}>
    </div>
    ${doc.status === 'ok' && all.length > 0
      ? html`<div class="bans-toolbar">
          <${TextInput} class="bans-search" type="search" value=${query} onChange=${setQuery}
            placeholder="Search address, cert, name, reason" aria-label="Search bans" />
          <${Segmented} size="sm" aria-label="Show" value=${filter} onChange=${setFilter} options=${[
            { value: 'active', label: `Active (${counts.active})` },
            { value: 'expired', label: `Expired (${counts.expired})` },
            { value: 'all', label: `All (${counts.all})` },
          ]} />
        </div>
        <div class="bans-meta">
          <span>${doc.fetchedAt ? html`Loaded ${formatTimeShort(doc.fetchedAt)}` : null}${filter === 'active' && counts.expired > 0
            ? html` · ${plural(counts.expired, 'expired ban')} hidden`
            : null}</span>
          ${showBulk
            ? html`<${Button} variant="secondary" size="sm" busy=${bulkBusy} onClick=${removeExpired}>Remove expired (${counts.expired})</${Button}>`
            : null}
        </div>`
      : null}
    ${body}
    ${showBulk
      ? html`<p class="bans-expired-note">Mumble drops expired bans only when someone connects, so they stay in the list until then.</p>`
      : null}
    <${Sheet} open=${!!sheet} onClose=${() => setSheet(null)} title=${sheetTitle}>${sheetBody}</${Sheet}>
  </section>`;
}
