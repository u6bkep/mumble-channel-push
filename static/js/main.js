// @ts-check
/**
 * App entry point. Loaded by theme-init.js as a module from <asset base>js/main.js, where the
 * asset base is /assets/<BUILD_ID>/ in production and / on a plain static server.
 * Everything else is imported relatively, so it inherits the same base.
 *
 * Boot order:
 *   1. mock backend (?mock=1 | ?mock=viewer; remembered for the tab in sessionStorage,
 *      ?mock=0 turns it off) -- installed before anything fetches
 *   2. A.4 legacy query parameters (minimal, servers; theme is handled by theme-init.js)
 *   3. router, then the first render
 *   4. GET /api/v1/me, GET /api/v1/servers, and the one SSE stream for this tab
 *
 * Pages receive props {route, params, query, loc, me} and render inside AppShell (F0b).
 * If AppShell cannot be loaded, a plain fallback shell is used so routing still works.
 */

import { html, render, useState, useEffect, useMemo } from '../vendor/preact-htm.mjs';
import { routes } from './routes.js';
import { startRouter, useRoute, getRoute, onRouteChange } from './lib/router.js';
import { connect, currentConnection } from './lib/events.js';
import {
  loadMe, useMe, useStream, useUi, useServers, setUi, getUi, seedServers, isAdmin, onlineCount, getMe,
} from './lib/store.js';
import { api } from './lib/api.js';
import { getSessionPref, setSessionPref, removeSessionPref } from './lib/prefs.js';
import { serverActionItems } from './components/ServerCardMenu.js';

/** Asset base URL: 'https://host/assets/<id>/' in production, 'https://host/' in dev. */
export const ASSET_BASE = new URL('../', import.meta.url).href;

/**
 * Absolute URL of a static asset, e.g. assetUrl('icons/muted_self.svg'). Modules inside
 * js/ can equally use new URL('../../icons/x.svg', import.meta.url).
 * @param {string} path
 */
export function assetUrl(path) {
  return new URL(path.replace(/^\//, ''), ASSET_BASE).href;
}

// ---------------------------------------------------------------- mock selection

/** @returns {{role: 'admin'|'viewer', latencyMs: number}|null} */
function mockConfig() {
  const q = new URLSearchParams(location.search);
  const v = q.get('mock');
  if (v !== null) {
    if (v === '0' || v === 'off' || v === 'false') {
      removeSessionPref('mock');
      return null;
    }
    setSessionPref('mock', v === 'viewer' ? 'viewer' : 'admin');
  }
  const role = getSessionPref('mock', null);
  if (role !== 'admin' && role !== 'viewer') return null;
  const lat = Number(q.get('mock_latency'));
  return { role, latencyMs: Number.isFinite(lat) && q.has('mock_latency') ? lat : 60 };
}

// ---------------------------------------------------------------- stale build handling

/**
 * A lazily imported module failed. In production that usually means the build changed
 * under an open tab (E.4): reload once per build id. Returns true if a reload started.
 */
function reloadForNewBuild() {
  const b = /** @type {any} */ (window).__mpaBuild;
  if (!b || b.dev || !b.id) return false;
  if (getSessionPref('reload', null) === b.id) return false;
  setSessionPref('reload', b.id);
  location.reload();
  return true;
}

// ---------------------------------------------------------------- A.4 legacy parameters

/** `servers=1,3` on Home narrows Home and the stream. @param {import('./lib/router.js').Location} loc */
function serversFilterFor(loc) {
  if (loc.name !== 'home') return null;
  const raw = loc.query.get('servers');
  if (!raw) return null;
  const ids = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
  return ids.length ? ids : null;
}

// ---------------------------------------------------------------- stream lifecycle

let streamKey = /** @type {string|null} */ (null);

/** Open/replace the SSE stream to match the current route's server filter. */
function syncStream() {
  const loc = getRoute();
  if (loc.route && loc.route.public) return;
  if (getMe().status !== 'ok') return;
  const filter = serversFilterFor(loc);
  const ui = getUi();
  if (JSON.stringify(ui.serversFilter) !== JSON.stringify(filter)) setUi({ serversFilter: filter });
  const key = filter ? filter.join(',') : '*';
  if (key === streamKey && currentConnection()) return;
  streamKey = key;
  connect({ servers: filter });
}

async function startData() {
  const me = await loadMe();
  if (me.status !== 'ok') return;
  syncStream();
  try {
    const { data } = await api.get('/servers');
    seedServers(data.servers || []);
  } catch (e) {
    console.warn('mpa: GET /servers failed', e);
  }
}

// ---------------------------------------------------------------- shell and pages

/** Plain shell used when components/AppShell.js is unavailable. */
function FallbackShell({ title = 'Mumble', sid = undefined, tab = 'live', stream = undefined, minimal = false, children = null }) {
  return html`<div class="app fallback-shell">
    ${!minimal &&
    html`<header>
      <a href="/">Home</a>
      ${sid != null && html` · <a href=${`/s/${sid}/${tab}`}>${title}</a>`}
      · <a href="/settings">Settings</a>
      · <span>stream: ${stream ? stream.state : 'connecting'}</span>
    </header>`}
    <main id="main">${children}</main>
  </div>`;
}

/** @type {any} */
let ShellComponent = null;
/** @type {Set<() => void>} */
const shellWaiters = new Set();
const shellPromise = import('./components/AppShell.js').then(
  (m) => {
    ShellComponent = m.AppShell || m.default;
  },
  (e) => {
    console.warn('mpa: AppShell unavailable, using the fallback shell', e);
    ShellComponent = FallbackShell;
  },
).finally(() => shellWaiters.forEach((fn) => fn()));

function useShell() {
  const [, force] = useState(0);
  useEffect(() => {
    if (ShellComponent) return undefined;
    const fn = () => force((n) => n + 1);
    shellWaiters.add(fn);
    return () => {
      shellWaiters.delete(fn);
    };
  }, []);
  return ShellComponent;
}

/** @type {Map<string, any>} */
const pageCache = new Map();

/** @param {import('./lib/router.js').RouteDef|null} route */
function usePage(route) {
  const [state, setState] = useState(/** @type {{name: string|null, Comp: any, error: any}} */ ({ name: null, Comp: null, error: null }));
  useEffect(() => {
    if (!route || !route.load) return undefined;
    if (pageCache.has(route.name)) {
      setState({ name: route.name, Comp: pageCache.get(route.name), error: null });
      return undefined;
    }
    let cancelled = false;
    route.load().then(
      (m) => {
        pageCache.set(route.name, m.default);
        // A page serving several routes (Comp.routes, e.g. live + session) is cached under
        // each, so moving between them neither shows "Loading…" nor remounts the page.
        for (const n of (m.default && m.default.routes) || []) if (!pageCache.has(n)) pageCache.set(n, m.default);
        if (!cancelled) setState({ name: route.name, Comp: m.default, error: null });
      },
      (error) => {
        console.error(`mpa: failed to load page ${route.name}`, error);
        if (reloadForNewBuild()) return;
        if (!cancelled) setState({ name: route.name, Comp: null, error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [route]);
  if (!route) return { Comp: null, error: null };
  if (state.name === route.name) return state;
  return { Comp: pageCache.get(route.name) || null, error: null };
}

/** @param {{title: string, children?: any}} p */
function Notice({ title, children = null }) {
  return html`<section class="page-notice"><h1>${title}</h1>${children}</section>`;
}

function App() {
  const loc = useRoute();
  const meSt = useMe();
  const stream = useStream();
  const ui = useUi();
  const servers = useServers();
  const Shell = useShell();
  const page = usePage(loc.route);
  const admin = isAdmin(meSt);
  const me = meSt.me;
  const route = loc.route;

  const switcher = useMemo(
    () => servers.map((s) => ({ sid: s.sid, name: s.server.name, online: onlineCount(s), running: s.server.running })),
    [servers],
  );

  const sid = loc.params.sid;
  const current = sid != null ? servers.find((s) => s.sid === sid) : undefined;
  useEffect(() => {
    const parts = [route ? route.title || route.name : 'Not found'];
    if (current) parts.push(current.server.name);
    parts.push('Mumble');
    document.title = parts.join(' · ');
  }, [route, current && current.server.name]);

  let body;
  if (!route) {
    body = html`<${Notice} title="Not found"><p>No page at <code>${loc.path}</code>. <a href="/">Home</a></p></${Notice}>`;
  } else if (!route.public && meSt.status !== 'ok') {
    body = meSt.status === 'error'
      ? html`<${Notice} title="Cannot reach the panel"><p>${String(meSt.error && meSt.error.message || meSt.error)}</p>
          <button type="button" onClick=${() => startData()}>Retry</button></${Notice}>`
      : html`<p class="page-loading" aria-busy="true">Loading…</p>`;
  } else if ((route.admin && !admin) || (route.adminAll && !(me && me.servers === '*'))) {
    body = html`<${Notice} title="Not permitted"><p>You do not have access to this page. <a href="/">Home</a></p></${Notice}>`;
  } else if (page.error) {
    body = html`<${Notice} title="This page failed to load"><p>${String(page.error)}</p></${Notice}>`;
  } else if (!page.Comp) {
    body = html`<p class="page-loading" aria-busy="true">Loading…</p>`;
  } else {
    const Comp = page.Comp;
    // Comp.pageKey(loc) lets a page keep its instance across routes (live <-> session detail).
    const key = typeof Comp.pageKey === 'function' ? Comp.pageKey(loc) : loc.name + ':' + JSON.stringify(loc.params);
    body = html`<${Comp} key=${key}
      route=${route} params=${loc.params} query=${loc.query} loc=${loc} me=${me} />`;
  }

  if (route && route.public) return body;
  if (!Shell) return null; // AppShell import in flight (one tick)
  const serverActions = admin && current
    ? serverActionItems(current, { canDelete: me && me.servers === '*', copy: false })
    : [];
  return html`<${Shell}
    title=${current ? current.server.name : 'Mumble'}
    sid=${sid}
    servers=${switcher}
    tab=${(route && route.tab) || 'live'}
    stream=${stream}
    admin=${admin}
    serverActions=${serverActions}
    minimal=${ui.minimal}
    onExitMinimal=${exitMinimal}
  >${body}</${Shell}>`;
}

function exitMinimal() {
  setUi({ minimal: false });
}

// ---------------------------------------------------------------- boot

async function boot() {
  const mock = mockConfig();
  if (mock) {
    try {
      const m = await import('./mock/index.js');
      m.installMock({ role: mock.role, latencyMs: mock.latencyMs });
    } catch (e) {
      console.error('mpa: mock backend unavailable (release build?)', e);
    }
  }

  const q = new URLSearchParams(location.search);
  setUi({ minimal: q.get('minimal') === 'true' });

  startRouter(routes);
  onRouteChange(syncStream);

  const root = document.getElementById('app');
  if (!root) throw new Error('#app missing');
  await shellPromise;
  render(html`<${App} />`, root);

  const loc = getRoute();
  if (!(loc.route && loc.route.public)) startData();
  else onRouteChange(function once() {
    const l = getRoute();
    if (!(l.route && l.route.public) && getMe().status === 'idle') startData();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
