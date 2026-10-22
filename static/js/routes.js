// @ts-check
/**
 * Route table (A.1). The backend serves index.html for /, /s/*, /servers/new, /settings*
 * and /login; everything else in A.1 (/web, /auth/*, /api/v1/*, /assets/*, legacy JSON)
 * is not a client route and is not listed here.
 *
 * Registering a page (E.3): a page lives in js/pages/<name>.js and exports
 * `default function Page(props)`. Replace its `load: placeholder` line with
 *     load: () => import('./pages/<name>.js'),
 * Pages receive props {route, params, query, me} (see main.js).
 *
 * Metadata used by main.js and the shell:
 *   admin     viewers get the "Not permitted" page (A.3)
 *   adminAll  admin with servers "*" (daemon-level actions)
 *   public    rendered without waiting for /me (the login chooser)
 *   tab       the server tab the page belongs to (ServerNav highlight, server switcher)
 */

import { html } from '../vendor/preact-htm.mjs';

/**
 * Placeholder page: shows the route name and the parsed params. Deliberately plain markup
 * so it works with or without the design-system components.
 * @param {{route: import('./lib/router.js').RouteDef, params: Object<string, number>, query: URLSearchParams}} props
 */
function PlaceholderPage({ route, params, query }) {
  const q = [...query.entries()];
  return html`
    <section class="placeholder-page" data-route=${route.name}>
      <h1>${route.title || route.name}</h1>
      <p>Placeholder for route <code>${route.name}</code> (<code>${route.path}</code>). Not built yet.</p>
      <dl>
        <dt>params</dt>
        <dd><code data-testid="route-params">${JSON.stringify(params)}</code></dd>
        ${q.length > 0 && html`<dt>query</dt><dd><code>${JSON.stringify(Object.fromEntries(q))}</code></dd>`}
      </dl>
    </section>
  `;
}

const placeholder = () => Promise.resolve({ default: PlaceholderPage });

/** @type {import('./lib/router.js').RouteDef[]} */
export const routes = [
  { name: 'home', path: '/', title: 'Home', load: () => import('./pages/home.js') },
  { name: 'server', path: '/s/:sid', redirect: (p) => `/s/${p.sid}/live` },
  { name: 'live', path: '/s/:sid/live', title: 'Live', tab: 'live', load: () => import('./pages/live.js') },
  { name: 'session', path: '/s/:sid/session/:session', title: 'Session', tab: 'live', admin: true, load: () => import('./pages/session.js') },
  { name: 'channel', path: '/s/:sid/channel/:cid', title: 'Channel', tab: 'live', admin: true, load: () => import('./pages/channel.js') },
  { name: 'acl', path: '/s/:sid/channel/:cid/acl', title: 'Permissions', tab: 'live', admin: true, load: () => import('./pages/acl.js') },
  { name: 'users', path: '/s/:sid/users', title: 'Users', tab: 'users', admin: true, load: () => import('./pages/users.js') },
  { name: 'user-new', path: '/s/:sid/users/new', title: 'Register user', tab: 'users', admin: true, load: () => import('./pages/user-new.js') },
  { name: 'user', path: '/s/:sid/users/:uid', title: 'Registration', tab: 'users', admin: true, load: () => import('./pages/user.js') },
  { name: 'bans', path: '/s/:sid/bans', title: 'Bans', tab: 'bans', admin: true, load: () => import('./pages/bans.js') },
  { name: 'config', path: '/s/:sid/config', title: 'Config', tab: 'config', admin: true, load: () => import('./pages/config.js') },
  { name: 'certificate', path: '/s/:sid/certificate', title: 'Certificate', tab: 'certificate', admin: true, load: () => import('./pages/certificate.js') },
  { name: 'log', path: '/s/:sid/log', title: 'Log', tab: 'log', admin: true, load: () => import('./pages/log.js') },
  { name: 'server-new', path: '/servers/new', title: 'New server', admin: true, adminAll: true, load: () => import('./pages/server-new.js') },
  { name: 'settings', path: '/settings', title: 'Settings', load: () => import('./pages/settings.js') },
  { name: 'keys', path: '/settings/keys', title: 'API keys', admin: true, load: () => import('./pages/keys.js') },
  { name: 'activity', path: '/activity', title: 'Panel activity', admin: true, load: () => import('./pages/activity.js') },
  { name: 'login', path: '/login', title: 'Sign in', public: true, load: () => import('./pages/login.js') },
];

export { PlaceholderPage };
