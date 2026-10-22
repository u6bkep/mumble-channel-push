// @ts-check
/**
 * Panel activity (/activity, admin): the backend's audit log of actions taken
 * through this panel or its API, newest first (G.5).
 *
 * API: GET /api/v1/audit?limit=100&before=<id>&sid=<n> ->
 *   {entries: [{id, ts, principal, action, sid, detail}], next_before: int|null}
 * `principal` is "<kind>:<name>" (session:ben, key:grafana, dev:dev); `action` is
 * "<resource>.<verb>" (server.stop, ban.create, config.set). On-demand: there is no
 * push event for it, so the page fetches on mount and has a Refresh control.
 * The server filter lives in the URL (?sid=1) so it survives reloads.
 */

import { html, useState, useEffect, useRef } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { navigate } from '../lib/router.js';
import { formatAbsolute, formatDate, formatRelative, formatTime, nowSecs } from '../lib/format.js';
import { Button } from '../components/Button.js';
import { Badge } from '../components/Badge.js';
import { Select } from '../components/Select.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';
import { useServerChoices } from './keys.js';

/**
 * @typedef {Object} AuditEntry
 * @property {number} id
 * @property {number} ts
 * @property {string} principal
 * @property {string} action
 * @property {number|null} sid
 * @property {string} detail
 */

const PAGE = 100;

/** @type {Object<string, string>} */
const KIND_LABEL = { session: 'user', key: 'API key', kiosk: 'kiosk', jwt: 'token', dev: 'dev' };

/** "session:ben" -> {kind: 'session', name: 'ben'} @param {string} p */
export function parsePrincipal(p) {
  const i = p.indexOf(':');
  return i < 0 ? { kind: '', name: p } : { kind: p.slice(0, i), name: p.slice(i + 1) };
}

/** @param {{e: AuditEntry, now: number, serverName: (sid: number) => string}} p */
function EntryRow({ e, now, serverName }) {
  const who = parsePrincipal(e.principal);
  const fresh = now - e.ts < 86400;
  return html`<li>
    <time class="st-act-time" datetime=${new Date(e.ts * 1000).toISOString()} title=${formatAbsolute(e.ts)}>
      ${fresh ? formatRelative(e.ts, now) : formatTime(e.ts)}
    </time>
    <div class="st-act-body">
      <div class="st-act-line">
        <span class="st-act-action">${e.action}</span>
        ${e.sid != null ? html`<a href=${`/s/${e.sid}/live`} class="small">${serverName(e.sid)}</a>` : null}
      </div>
      <div class="st-act-line st-act-who">
        <span class="muted">by</span>
        ${who.kind ? html`<${Badge} kind=${who.kind === 'key' ? 'warn' : 'neutral'}>${KIND_LABEL[who.kind] || who.kind}</${Badge}>` : null}
        <strong>${who.name}</strong>
      </div>
      ${e.detail ? html`<div class="st-act-detail">${e.detail}</div>` : null}
    </div>
  </li>`;
}

/** @param {{query: URLSearchParams}} props */
export default function ActivityPage({ query }) {
  const raw = query.get('sid');
  const sid = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const choices = useServerChoices();
  const [entries, setEntries] = useState(/** @type {AuditEntry[]|null} */ (null));
  const [next, setNext] = useState(/** @type {number|null} */ (null));
  const [loading, setLoading] = useState(true);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState(/** @type {any} */ (null));
  const [now, setNow] = useState(nowSecs);
  const gen = useRef(0);

  const load = async () => {
    const g = ++gen.current;
    setLoading(true);
    setError(null);
    try {
      const { data } = await api.get('/audit', { query: { limit: PAGE, sid } });
      if (g !== gen.current) return;
      setEntries(data.entries || []);
      setNext(data.next_before ?? null);
      setNow(nowSecs());
    } catch (e) {
      if (g !== gen.current) return;
      setError(e);
    } finally {
      if (g === gen.current) setLoading(false);
    }
  };

  const loadOlder = async () => {
    if (next == null) return;
    const g = gen.current;
    setOlder(true);
    try {
      const { data } = await api.get('/audit', { query: { limit: PAGE, sid, before: next } });
      if (g !== gen.current) return;
      setEntries((list) => {
        const seen = new Set((list || []).map((x) => x.id));
        return [...(list || []), ...(data.entries || []).filter((x) => !seen.has(x.id))];
      });
      setNext(data.next_before ?? null);
    } catch (e) {
      const d = describeError(e);
      toast(`Loading older entries failed: ${d.message || d.title}`, { kind: 'error' });
    } finally {
      setOlder(false);
    }
  };

  useEffect(() => {
    load();
  }, [sid]);

  useEffect(() => {
    const t = setInterval(() => setNow(nowSecs()), 30_000);
    return () => clearInterval(t);
  }, []);

  const names = new Map(choices.map((c) => [c.sid, c.name]));
  const serverName = (/** @type {number} */ s) => names.get(s) || `Server ${s}`;
  const filterOptions = [{ value: 'all', label: 'All servers' }, ...choices.map((c) => ({ value: c.sid, label: `${c.name} (${c.sid})` }))];
  if (sid != null && !names.has(sid)) filterOptions.push({ value: sid, label: `Server ${sid}` });

  let body;
  if (loading && !entries) body = html`<${Skeleton} variant="rows" rows=${6} label="Loading activity" />`;
  else if (error && !entries) body = html`<${ErrorState} error=${error} onRetry=${load} retrying=${loading} />`;
  else if (entries && entries.length === 0) {
    body = html`<${EmptyState} icon="∅" title=${sid != null ? `No activity on ${serverName(sid)}` : 'No panel activity yet'}>
      Admin actions taken through this panel or its API (kicks, bans, config changes, keys and so on) are recorded here.
      ${sid != null ? ' Actions not tied to a server, such as key changes, appear only under All servers.' : ''}
    </${EmptyState}>`;
  } else if (entries) {
    /** @type {any[]} */
    const rows = [];
    let day = '';
    for (const e of entries) {
      const d = formatDate(e.ts);
      if (d !== day) {
        day = d;
        rows.push(html`<li class="st-day-row" key=${'d' + d}><h2 class="st-day">${d === formatDate(now) ? 'Today' : d}</h2></li>`);
      }
      rows.push(html`<${EntryRow} key=${e.id} e=${e} now=${now} serverName=${serverName} />`);
    }
    body = html`<section class="st-section" aria-label="Activity entries">
      <ul class="st-act">${rows}</ul>
      <div class="st-more">
        ${next != null
          ? html`<${Button} variant="secondary" busy=${older} onClick=${loadOlder}>Load older</${Button}>`
          : html`<span class="st-note">${entries.length === 1 ? '1 entry' : `${entries.length} entries`}, beginning of the log.</span>`}
      </div>
    </section>`;
  }

  return html`<div class="st-page">
    <a class="st-crumb" href="/settings">‹ Settings</a>
    <div class="st-head">
      <h1>Panel activity</h1>
      <${Button} variant="ghost" busy=${loading && !!entries} onClick=${load} aria-label="Refresh">↻ Refresh</${Button}>
    </div>
    <p class="st-lead">Who did what through this panel or its API, newest first. Changes made with a Mumble
      client or other tools are not listed here; see each server's Log for those.</p>
    <div class="st-filters">
      <${Select} label="Server" value=${sid ?? 'all'} options=${filterOptions}
        onChange=${(v) => navigate(v === 'all' ? '/activity' : `/activity?sid=${v}`, { replace: true })} />
    </div>
    ${error && entries ? html`<${ErrorState} compact error=${error} onRetry=${load} retrying=${loading} />` : null}
    ${body}
  </div>`;
}
