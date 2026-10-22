// @ts-check
/**
 * History-API router (C lib table).
 *
 *   startRouter(routes)                 once, from main.js (routes from js/routes.js)
 *   const loc = useRoute()              {name, route, params, query, path, search, href}
 *   navigate('/s/1/bans')               push; {replace: true} to replace
 *   pathFor('bans', {sid: 1})           -> '/s/1/bans'
 *   addLeaveGuard(check)                DirtyBar (C.24): see addLeaveGuard for return values
 *
 * Plain <a href="/s/1/live"> links are intercepted (same origin, app route, left click
 * without modifiers, no target/download), so components can use ordinary anchors.
 *
 * Back-button handling for sheets is NOT here: Sheet.js (F0b) pushes its own same-URL
 * history entries ({...history.state, mpaSheet}) and swallows their popstate events in a
 * capture listener, so this router only ever sees real page changes.
 *
 * Route params are integers: every A.1 parameter is an id (sid, session, cid, uid), so
 * patterns only match digits and `/s/1/users/new` can never be read as uid "new".
 */

import { useState, useEffect } from '../../vendor/preact-htm.mjs';

/**
 * @typedef {Object} RouteDef
 * @property {string} name
 * @property {string} path                  pattern, e.g. '/s/:sid/users/:uid'
 * @property {string} [title]
 * @property {string} [tab]                 server tab this page belongs to (server switcher)
 * @property {boolean} [admin]              viewers get "Not permitted" (A.3)
 * @property {boolean} [adminAll]           admin with servers "*" (A.3)
 * @property {boolean} [public]             rendered without /me (login)
 * @property {(params: Object<string, number>) => string} [redirect]
 * @property {() => Promise<{default: any}>} [load]
 */

/**
 * @typedef {Object} Location
 * @property {string} name          route name, 'not-found' when nothing matched
 * @property {RouteDef|null} route
 * @property {Object<string, number>} params
 * @property {URLSearchParams} query
 * @property {string} path          pathname
 * @property {string} search        '?a=b' or ''
 * @property {string} href          path + search
 */

/** @typedef {RouteDef & {re: RegExp, keys: string[]}} CompiledRoute */

/** @type {CompiledRoute[]} */
let table = [];
/** @type {Location} */
let current = makeLocation('/', '', null, {});
/** @type {Set<() => void>} */
const listeners = new Set();
/** @typedef {boolean|string|null|undefined|void} GuardResult */
/** @type {Set<() => GuardResult|Promise<GuardResult>>} */
const guards = new Set();
/** history index of the current entry (stored in history.state.mpaIdx) */
let idx = 0;
/** popstate events we caused ourselves and must ignore */
let suppressPops = 0;
/** the next popstate skips the leave guards (the user already confirmed) */
let bypassGuards = false;
let started = false;

// ---------------------------------------------------------------- patterns

/** @param {string} s */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {RouteDef} def
 * @returns {CompiledRoute}
 */
function compile(def) {
  /** @type {string[]} */
  const keys = [];
  const body = def.path
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        keys.push(seg.slice(1));
        return '(\\d+)';
      }
      return escapeRe(seg);
    })
    .join('/');
  const re = def.path === '/' ? /^\/$/ : new RegExp('^' + body + '/?$');
  return { ...def, re, keys };
}

/**
 * Match a pathname against the route table.
 * @param {string} pathname
 * @returns {{route: CompiledRoute, params: Object<string, number>}|null}
 */
export function matchPath(pathname) {
  for (const r of table) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    /** @type {Object<string, number>} */
    const params = {};
    r.keys.forEach((k, i) => {
      params[k] = Number(m[i + 1]);
    });
    if (Object.values(params).every((v) => Number.isSafeInteger(v))) return { route: r, params };
  }
  return null;
}

/**
 * Build a path from a route name and params: pathFor('user', {sid: 1, uid: 42}).
 * @param {string} name
 * @param {Object<string, number|string>} [params]
 */
export function pathFor(name, params = {}) {
  const r = table.find((t) => t.name === name);
  if (!r) throw new Error(`pathFor: unknown route ${name}`);
  return r.path.replace(/:(\w+)/g, (_, k) => {
    if (params[k] === undefined) throw new Error(`pathFor(${name}): missing param ${k}`);
    return encodeURIComponent(String(params[k]));
  });
}

/**
 * The same tab on another server, for the server switcher (A.2): /s/1/bans -> /s/2/bans.
 * Detail pages map to their tab's list (/s/1/users/42 -> /s/2/users).
 * @param {number} sid
 * @param {Location} [loc]
 */
export function switchServerPath(sid, loc = current) {
  const tab = loc.route?.tab || 'live';
  return `/s/${sid}/${tab}`;
}

/**
 * @param {string} path
 * @param {string} search
 * @param {RouteDef|null} route
 * @param {Object<string, number>} params
 * @returns {Location}
 */
function makeLocation(path, search, route, params) {
  return {
    name: route ? route.name : 'not-found',
    route,
    params,
    query: new URLSearchParams(search),
    path,
    search,
    href: path + search,
  };
}

// ---------------------------------------------------------------- state

/** @returns {Location} */
export function getRoute() {
  return current;
}

/** @param {() => void} fn @returns {() => void} */
export function onRouteChange(fn) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Current location as a hook; re-renders on every navigation. @returns {Location} */
export function useRoute() {
  const [loc, setLoc] = useState(current);
  useEffect(() => {
    const off = onRouteChange(() => setLoc(current));
    if (loc !== current) setLoc(current);
    return off;
  }, []);
  return loc;
}

function emit() {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (e) {
      console.error('route listener failed', e);
    }
  }
}

/** @param {any} extra */
function histState(extra = {}) {
  return { ...(history.state && typeof history.state === 'object' ? history.state : {}), mpaIdx: idx, ...extra };
}

/**
 * Resolve location.* into `current`, following redirect routes (with replaceState).
 */
function resolve() {
  let path = location.pathname;
  if (path === '/index.html') {
    // Plain static servers serve the shell here; treat it as Home.
    path = '/';
    history.replaceState(histState(), '', '/' + location.search + location.hash);
  }
  const m = matchPath(path);
  if (m && m.route.redirect) {
    const to = m.route.redirect(m.params);
    history.replaceState(histState(), '', to + location.search);
    resolve();
    return;
  }
  const next = makeLocation(path, location.search, m ? m.route : null, m ? m.params : {});
  if (next.href === current.href && next.name === current.name) return;
  current = next;
  emit();
}

// ---------------------------------------------------------------- leave guards

/**
 * Register a guard consulted before leaving the current page (DirtyBar, C.24).
 * The guard returns (or resolves to):
 *   true / null / undefined  allow leaving
 *   false                    stay (the guard already asked, e.g. with ConfirmDialog)
 *   a string                 ask window.confirm(string); leave only if confirmed
 * This matches DirtyBar's `leaveGuard` prop: pass `addLeaveGuard` directly.
 * @param {() => GuardResult|Promise<GuardResult>} fn
 * @returns {() => void} remove
 */
export function addLeaveGuard(fn) {
  guards.add(fn);
  return () => {
    guards.delete(fn);
  };
}

async function guardsAllow() {
  for (const g of [...guards]) {
    try {
      const r = await g();
      if (r === false) return false;
      if (typeof r === 'string' && r && !window.confirm(r)) return false;
    } catch (e) {
      console.error('leave guard failed', e);
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------- navigation

/**
 * Navigate within the app. Resolves false if a leave guard kept the user on the page.
 * Non-app paths (e.g. /web, /auth/login) do a full page load.
 * @param {string} to   path with optional ?query and #hash
 * @param {{replace?: boolean, force?: boolean}} [opts]  force skips leave guards
 * @returns {Promise<boolean>}
 */
export async function navigate(to, { replace = false, force = false } = {}) {
  const url = new URL(to, location.href);
  if (url.origin !== location.origin || !matchPath(url.pathname)) {
    location.assign(url.href);
    return true;
  }
  const href = url.pathname + url.search + url.hash;
  if (href === location.pathname + location.search + location.hash && !replace) return true;
  if (!force && guards.size && !(await guardsAllow())) return false;

  if (replace) {
    history.replaceState({ mpaIdx: idx }, '', href);
  } else {
    idx += 1;
    history.pushState({ mpaIdx: idx }, '', href);
  }
  resolve();
  if (!url.hash) window.scrollTo(0, 0);
  return true;
}

/** @param {PopStateEvent} e */
async function onPopState(e) {
  const newIdx = e.state && typeof e.state.mpaIdx === 'number' ? e.state.mpaIdx : 0;
  if (suppressPops > 0) {
    suppressPops -= 1;
    idx = newIdx;
    return;
  }

  const href = location.pathname + location.search;
  if (href === current.href) {
    idx = newIdx;
    return; // hash change or a same-URL entry: same page
  }

  if (guards.size && !bypassGuards) {
    // Undo the browser's move, ask, then redo it if allowed.
    const delta = newIdx - idx;
    suppressPops += 1;
    history.go(-delta);
    if (await guardsAllow()) {
      bypassGuards = true;
      history.go(delta);
    }
    return;
  }
  bypassGuards = false;
  idx = newIdx;
  resolve();
}

/** @param {MouseEvent} e */
function onClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const target = /** @type {Element|null} */ (e.target instanceof Element ? e.target : null);
  const a = /** @type {HTMLAnchorElement|null} */ (target && target.closest('a[href]'));
  if (!a) return;
  if ((a.target && a.target !== '_self') || a.hasAttribute('download') || a.getAttribute('rel') === 'external') return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || !matchPath(url.pathname)) return;
  e.preventDefault();
  navigate(url.pathname + url.search + url.hash);
}

// ---------------------------------------------------------------- start

/**
 * Install the route table and start listening. Safe to call once.
 * @param {RouteDef[]} routes
 */
export function startRouter(routes) {
  table = routes.map(compile);
  if (started) {
    resolve();
    return;
  }
  started = true;
  idx = history.state && typeof history.state.mpaIdx === 'number' ? history.state.mpaIdx : 0;
  history.replaceState(histState(), '', location.href);
  window.addEventListener('popstate', onPopState);
  document.addEventListener('click', onClick);
  current = makeLocation('', '', null, {}); // force the first resolve to emit
  resolve();
}
