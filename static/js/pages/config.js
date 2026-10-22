// @ts-check
/**
 * Server config page (spec B.9, route /s/:sid/config, task F7).
 *
 * Data: on-demand GET /servers/:sid/config, refetched on `invalidate {resource: "config"}`,
 * when the server starts or stops, when its `restart_pending` list changes (a restart
 * elsewhere clears the rows' pending flags), when the stream comes back live, and from the
 * reload button. Works on stopped servers (getConf/setConf need no running server); there
 * every apply badge reads "applies at next start" and there is no pending-restart banner.
 * The `certificate` row's summary comes from GET /certificate (refetched on its invalidate).
 *
 * Rows are rendered generically by ConfigKeyRow (saves are per key). The page owns the
 * filter, the group collapse state, the restart-pending banner (from the live
 * ServerSummary), the read-only Global group, Other keys (+ Add key on desktop) and one
 * leave guard covering every row with an unsaved draft.
 *
 * "Restart now…" uses F5's restartServer flow (ServerCardMenu.js), i.e. Home's dialog.
 */
import { html, useState, useEffect, useMemo, useRef, useCallback } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { useServer, useStream, useInvalidate } from '../lib/store.js';
import { addLeaveGuard } from '../lib/router.js';
import { formatTimeShort, plural } from '../lib/format.js';
import { ConfigKeyRow, isCustom } from '../components/ConfigKeyRow.js';
import { Button, cx } from '../components/Button.js';
import { IconButton } from '../components/IconButton.js';
import { TextInput } from '../components/TextInput.js';
import { Checkbox } from '../components/Checkbox.js';
import { EmptyState } from '../components/EmptyState.js';
import { ErrorState, describeError } from '../components/ErrorState.js';
import { Skeleton } from '../components/Skeleton.js';
import { toast } from '../components/Toast.js';
import { restartServer } from '../components/ServerCardMenu.js';

/** @typedef {import('../lib/types.js').ConfigRow} ConfigRow */
/** @typedef {import('../lib/types.js').ConfigDoc} ConfigDoc */
/** @typedef {import('../lib/types.js').CertificateInfo} CertificateInfo */

/** Page stylesheet (config + certificate), loaded on demand like pages/keys.js. */
export const cssReady = new Promise((resolve) => {
  const href = new URL('../../css/config.css', import.meta.url).href;
  if (document.querySelector('link[data-mpa-css="config"]')) {
    resolve(undefined);
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.setAttribute('data-mpa-css', 'config');
  link.onload = () => resolve(undefined);
  link.onerror = () => resolve(undefined);
  document.head.appendChild(link);
  setTimeout(() => resolve(undefined), 3000);
});
await cssReady;

// ---------------------------------------------------------------- helpers

/** Display names for the backend's catalog groups; unknown groups show their id. */
const GROUP_LABELS = /** @type {Record<string, string>} */ ({
  identity: 'Identity',
  access: 'Access',
  limits: 'Limits',
  messages: 'Messages',
  channels: 'Channels & names',
  registration: 'Public listing',
  suggestions: 'Client hints',
  network: 'Network',
  security: 'Security',
  advanced: 'Advanced',
  other: 'Other keys',
  global: 'Global (read-only)',
});
const groupLabel = (/** @type {string} */ g) => GROUP_LABELS[g] || g.charAt(0).toUpperCase() + g.slice(1);
/** Groups open by default on a phone (B.9 mockup); desktop opens all. */
const PHONE_OPEN = new Set(['identity', 'access']);

/** @param {string} q */
export function useMedia(q) {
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

/** @param {ConfigRow} r @param {string} q */
function rowMatches(r, q) {
  if (!q) return true;
  return [r.key, r.label, r.help, groupLabel(r.group)].some((f) => (f || '').toLowerCase().includes(q));
}

/**
 * Banner shown while the running server has saved-but-not-applied keys.
 * @param {{st: import('../lib/store.js').SidState|undefined, keys: string[], onRestarted?: () => void}} props
 */
export function RestartBanner({ st, keys, onRestarted }) {
  const [busy, setBusy] = useState(false);
  if (!st || !keys.length) return null;
  const go = async () => {
    setBusy(true);
    try {
      if (await restartServer(st)) onRestarted && onRestarted();
    } finally {
      setBusy(false);
    }
  };
  return html`<div class="cfg-restart" role="status">
    <span class="cfg-restart-text"><span aria-hidden="true">⟳ </span>${plural(keys.length, 'change needs', 'changes need')} a restart${' '}<span class="cfg-restart-keys mono">(${keys.join(', ')})</span></span>
    <${Button} size="sm" variant="primary" busy=${busy} onClick=${go}>Restart now…</${Button}>
  </div>`;
}

/**
 * A collapsible group of rows. Module-level so its identity is stable (rows keep drafts).
 * @param {{id: string, title: any, count?: any, open: boolean, filtering: boolean,
 *   onToggle: (id: string) => void, hidden?: boolean, children?: any}} p
 */
function Group({ id, title, count = null, open, filtering, onToggle, hidden = false, children = null }) {
  return html`<section class=${cx('cfg-group', open && 'is-open')} aria-labelledby=${`cfg-g-${id}`} hidden=${hidden}>
    <h3 class="cfg-group-head">
      <button type="button" id=${`cfg-g-${id}`} class="cfg-group-toggle" aria-expanded=${String(open)}
        disabled=${filtering} onClick=${() => onToggle(id)}>
        <span class="cfg-chevron" aria-hidden="true">${open ? '▾' : '▸'}</span>
        <span class="cfg-group-title">${title}</span>
        ${count != null ? html`<span class="cfg-group-count">${count}</span>` : null}
      </button>
    </h3>
    <div class="cfg-group-body" hidden=${!open}>${children}</div>
  </section>`;
}

// ---------------------------------------------------------------- page

/** @param {{params: {sid: number}}} props */
export default function ConfigPage({ params }) {
  const sid = params.sid;
  const desktop = useMedia('(min-width: 1024px)');
  const st = useServer(sid);
  const stream = useStream();

  /** @type {[{status: 'loading'|'ok'|'error', data: ConfigDoc|null, error: any, fetchedAt: number|null}, any]} */
  const [doc, setDoc] = useState({ status: 'loading', data: null, error: null, fetchedAt: null });
  const [cert, setCert] = useState(/** @type {CertificateInfo|null} */ (null));
  const [reloading, setReloading] = useState(false);
  const [query, setQuery] = useState('');
  const [onlyCustom, setOnlyCustom] = useState(false);
  /** Groups the user toggled away from their default open state. */
  const [toggled, setToggled] = useState(/** @type {Set<string>} */ (new Set()));
  const [dirtyKeys, setDirtyKeys] = useState(/** @type {Set<string>} */ (new Set()));
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
  }, []);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const id = ++seq.current;
    try {
      const { data } = await api.get(`/servers/${sid}/config`);
      if (id !== seq.current || !mounted.current) return;
      setDoc({ status: 'ok', data, error: null, fetchedAt: Date.now() / 1000 });
    } catch (e) {
      if (id !== seq.current || !mounted.current) return;
      setDoc((d) => {
        if (d.status === 'ok') {
          toast(`Could not reload config: ${describeError(e).message || describeError(e).title}`, { kind: 'error' });
          return d;
        }
        return { status: 'error', data: null, error: e, fetchedAt: null };
      });
    }
  }, [sid]);
  const certSeq = useRef(0);
  const loadCert = useCallback(async () => {
    const id = ++certSeq.current;
    try {
      const { data } = await api.get(`/servers/${sid}/certificate`);
      if (id === certSeq.current && mounted.current) setCert(data);
    } catch (_) {
      /* the summary falls back to the row's own source */
    }
  }, [sid]);

  const reload = async () => {
    setReloading(true);
    await Promise.all([load(), loadCert()]);
    if (mounted.current) setReloading(false);
  };

  useEffect(() => {
    load();
    loadCert();
  }, [load, loadCert]);
  useInvalidate(sid, 'config', undefined, () => load());
  useInvalidate(sid, 'certificate', undefined, () => loadCert());

  // Server-level changes that alter rows without a config invalidate.
  const running = st ? st.server.running : doc.data ? doc.data.running : true;
  const pendingSig = st ? (st.server.restart_pending || []).join(',') : '';
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    load();
  }, [running, pendingSig]);
  const prevStream = useRef(stream.state);
  useEffect(() => {
    if (prevStream.current !== 'live' && stream.state === 'live' && doc.status === 'ok') load();
    prevStream.current = stream.state;
  }, [stream.state]);

  // One leave guard for every dirty row.
  const onDirtyChange = useCallback((/** @type {string} */ key, /** @type {boolean} */ d) => {
    setDirtyKeys((s) => {
      if (s.has(key) === d) return s;
      const n = new Set(s);
      if (d) n.add(key);
      else n.delete(key);
      return n;
    });
  }, []);
  const dirtyCount = dirtyKeys.size;
  useEffect(() => {
    if (!dirtyCount) return undefined;
    const off = addLeaveGuard(() => `${plural(dirtyCount, 'unsaved config change')} will be lost. Leave this page?`);
    /** @param {BeforeUnloadEvent} e */
    const bu = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', bu);
    return () => {
      off();
      window.removeEventListener('beforeunload', bu);
    };
  }, [dirtyCount]);

  /** Replace (or add/remove, for Other keys) a row with a write response. @param {ConfigRow} row */
  const onSaved = useCallback((row) => {
    if (!mounted.current) return;
    setDoc((d) => {
      if (!d.data) return d;
      const data = d.data;
      if (data.keys.some((r) => r.key === row.key)) {
        return { ...d, data: { ...data, keys: data.keys.map((r) => (r.key === row.key ? row : r)) } };
      }
      const others = data.other.filter((r) => r.key !== row.key);
      if (row.value != null) {
        others.push(row);
        others.sort((a, b) => a.key.localeCompare(b.key));
      }
      return { ...d, data: { ...data, other: others } };
    });
  }, []);

  // ---------------------------------------------------------------- derived

  const data = doc.data;
  const q = query.trim().toLowerCase();
  const filtering = !!q || onlyCustom;
  const groups = useMemo(() => {
    if (!data) return [];
    /** @type {Map<string, ConfigRow[]>} */
    const m = new Map();
    for (const r of data.keys) {
      if (!m.has(r.group)) m.set(r.group, []);
      /** @type {ConfigRow[]} */ (m.get(r.group)).push(r);
    }
    // Every row stays mounted (hidden when filtered out or collapsed) so drafts survive.
    return [...m.entries()].map(([id, rows]) => {
      const visible = new Set(rows.filter((r) => rowMatches(r, q) && (!onlyCustom || isCustom(r))).map((r) => r.key));
      return { id, rows, visible, custom: rows.filter(isCustom).length };
    });
  }, [data, q, onlyCustom]);
  const others = data ? data.other.filter((r) => rowMatches(r, q)) : [];
  const globals = data
    ? data.global.filter((g) => !onlyCustom && (!q || g.key.toLowerCase().includes(q) || 'global'.includes(q)))
    : [];
  const allowHtml = data ? (data.keys.find((r) => r.key === 'allowhtml')?.effective ?? 'true') !== 'false' : true;
  const pendingKeys = running
    ? st
      ? st.server.restart_pending || []
      : data
        ? data.keys.filter((r) => r.pending_restart).map((r) => r.key)
        : []
    : [];

  /** @param {string} id */
  const isOpen = (id) => {
    if (filtering) return true;
    const dflt = desktop ? id !== 'global' : PHONE_OPEN.has(id);
    return toggled.has(id) ? !dflt : dflt;
  };
  /** @param {string} id */
  const toggle = (id) => setToggled((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const gp = (/** @type {string} */ id) => ({ id, open: isOpen(id), filtering, onToggle: toggle });

  // ---------------------------------------------------------------- render

  const rowProps = { sid, running, desktop, onSaved, onDirtyChange, cert, allowHtml };
  let body;
  if (doc.status === 'loading') {
    body = html`<${Skeleton} variant="rows" rows=${8} label="Loading config" />`;
  } else if (doc.status === 'error') {
    body = html`<${ErrorState} error=${doc.error} onRetry=${reload} retrying=${reloading} />`;
  } else if (data) {
    const anyRow = groups.some((g) => g.visible.size > 0);
    const nothing = filtering && !anyRow && !others.length && !globals.length;
    body = html`
      ${nothing
        ? html`<${EmptyState} compact title=${onlyCustom && !q ? 'No customised keys' : `No keys match “${query.trim()}”`}>
            ${onlyCustom ? html`<${Button} variant="ghost" onClick=${() => setOnlyCustom(false)}>Show all keys</${Button}>` : null}
          </${EmptyState}>`
        : null}
      ${groups.map((g) => html`<${Group} key=${g.id} ...${gp(g.id)} hidden=${g.visible.size === 0}
          title=${groupLabel(g.id)} count=${g.custom ? `${g.custom} custom` : null}>
          ${g.rows.map((r) => html`<div class="cfg-row-wrap" key=${r.key} hidden=${!g.visible.has(r.key)}>
            <${ConfigKeyRow} row=${r} forceOpen=${!!q && !desktop && g.visible.size <= 2} ...${rowProps} />
          </div>`)}
        </${Group}>`)}
      ${!filtering || others.length
        ? (others.length || desktop)
          ? html`<${Group} ...${gp('other')} title="Other keys" count=${String(data.other.length)}>
              <p class="cfg-group-note">Overrides stored for this server that the panel’s catalog does not know, e.g. left behind by another admin tool. Edited as raw strings.</p>
              ${data.other.map((r) => html`<div class="cfg-row-wrap" key=${r.key} hidden=${!others.includes(r)}>
                <${ConfigKeyRow} row=${r} ...${rowProps} /></div>`)}
              ${data.other.length ? null : html`<p class="cfg-group-note muted">None.</p>`}
              ${desktop && !filtering ? html`<${AddKey} sid=${sid} known=${data} onSaved=${onSaved} />` : null}
            </${Group}>`
          : null
        : null}
      ${globals.length
        ? html`<${Group} ...${gp('global')} title="Global (read-only)" count=${String(globals.length)}>
            <p class="cfg-group-note">Daemon-wide settings from the ini file. Mumble ignores per-server overrides of these.</p>
            <dl class="cfg-global">
              ${globals.map((g) => html`<div class="cfg-global-row" key=${g.key}>
                <dt class="mono">${g.key}</dt>
                <dd class=${cx('mono', g.value == null && 'muted')}>${g.value == null ? 'not set (built-in default)' : g.value === '' ? '(empty)' : g.value}</dd>
              </div>`)}
            </dl>
          </${Group}>`
        : null}`;
  }

  return html`<section class="page cfg-page" aria-labelledby="cfg-title">
    <div class="cfg-head">
      <h2 id="cfg-title">Config</h2>
      ${doc.fetchedAt ? html`<span class="cfg-loaded">Loaded ${formatTimeShort(doc.fetchedAt)}</span>` : null}
      <${IconButton} label="Reload config" icon="⟳" busy=${reloading} onClick=${reload} />
    </div>
    ${doc.status === 'ok'
      ? html`<div class="cfg-toolbar">
          <${TextInput} class="cfg-search" type="search" value=${query} onChange=${setQuery}
            placeholder="Filter keys" aria-label="Filter keys" />
          <${Checkbox} label="Only customised" checked=${onlyCustom} onChange=${setOnlyCustom} />
        </div>`
      : null}
    ${!running && doc.status === 'ok'
      ? html`<p class="cfg-stopped" role="status"><span aria-hidden="true">⏹ </span>This server is stopped. Changes are saved now and apply when it starts.</p>`
      : null}
    <${RestartBanner} st=${st} keys=${pendingKeys} onRestarted=${() => { load(); loadCert(); }} />
    ${body}
  </section>`;
}

// ---------------------------------------------------------------- add key (desktop)

/** @param {{sid: number, known: ConfigDoc, onSaved: (row: ConfigRow) => void}} props */
function AddKey({ sid, known, onSaved }) {
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [errs, setErrs] = useState(/** @type {{key?: string, value?: string}} */ ({}));
  const k = key.trim();
  const keyErr = k && !/^[A-Za-z0-9_.-]{1,64}$/.test(k)
    ? 'Keys are 1-64 characters of A-Z, a-z, 0-9, _ - .'
    : k && known.keys.some((r) => r.key.toLowerCase() === k.toLowerCase())
      ? 'This key is in the catalog above; edit it there'
      : k && known.other.some((r) => r.key === k)
        ? 'Already set; edit it above'
        : null;
  const submit = async (/** @type {Event} */ e) => {
    e.preventDefault();
    if (!k || keyErr || !value.trim()) return;
    setBusy(true);
    setErrs({});
    try {
      const { data } = await api.put(`/servers/${sid}/config/${encodeURIComponent(k)}`, { body: { value } });
      onSaved(data);
      toast(`Added ${k}`, { kind: 'success' });
      setKey('');
      setValue('');
    } catch (err) {
      const f = (/** @type {any} */ (err).details || {}).fields || {};
      if (f.key || f.value) setErrs({ key: f.key, value: f.value });
      else toast(`Could not add ${k}: ${describeError(err).message || describeError(err).title}`, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };
  return html`<form class="cfg-addkey" onSubmit=${submit}>
    <${TextInput} label="Key" value=${key} onChange=${setKey} mono error=${keyErr || errs.key}
      autocapitalize="off" autocomplete="off" spellcheck=${false} />
    <${TextInput} label="Value" value=${value} onChange=${setValue} mono error=${errs.value}
      autocapitalize="off" autocomplete="off" spellcheck=${false} />
    <${Button} type="submit" variant="secondary" icon="+" busy=${busy} disabled=${!k || !!keyErr || !value.trim()}>Add key</${Button}>
  </form>`;
}
