/*
 * theme-init.js -- the app shell's only classic (non-module) script. Loaded synchronously
 * from <head> at the stable, unversioned URL /theme-init.js. It does two things:
 *
 * 1. Theme (E.5), before first paint: `?theme=` (this load only) wins, then localStorage
 *    `mpa.theme`, then prefers-color-scheme. Sets <html data-theme="light|dark|monochrome">.
 *    'auto' follows matchMedia changes. Exposes window.__mpaTheme for prefs.js.
 *
 * 2. Asset bootstrap (E.4). index.html carries <meta name="mpa-build" content="{{BUILD}}">.
 *    The backend replaces the literal {{BUILD}} with BUILD_ID when it serves index.html.
 *      substituted   -> asset base "/assets/<BUILD_ID>/"   (production, immutable caching)
 *      unsubstituted -> asset base "/"                     (plain static server in dev)
 *    It then appends the stylesheets (render-blocking) and the js/main.js module under that
 *    base. Every other module is imported relatively, so it inherits the base; code that
 *    needs an asset URL resolves it against its own import.meta.url.
 *    If main.js fails to load in production (an old index.html asking for a build id the
 *    server no longer has), it hard-reloads once per build id.
 *
 * No inline script anywhere: the CSP is script-src 'self'.
 */
(function () {
  'use strict';
  var THEMES = ['light', 'dark', 'monochrome'];
  var root = document.documentElement;

  var override = null;
  try {
    override = new URLSearchParams(location.search).get('theme');
  } catch (e) { /* ignore */ }
  if (THEMES.indexOf(override) < 0) override = null;

  function storedPref() {
    try {
      var v = localStorage.getItem('mpa.theme');
      if (v == null) return 'auto';
      try { v = JSON.parse(v); } catch (e) { /* plain string */ }
      return v === 'auto' || THEMES.indexOf(v) >= 0 ? v : 'auto';
    } catch (e) {
      return 'auto';
    }
  }

  var mq = null;
  try { mq = window.matchMedia('(prefers-color-scheme: dark)'); } catch (e) { /* ignore */ }

  var state = { pref: storedPref(), override: override };

  function resolved() {
    var p = state.override || state.pref;
    if (p === 'auto') return mq && mq.matches ? 'dark' : 'light';
    return p;
  }
  function apply() {
    root.setAttribute('data-theme', resolved());
  }
  apply();

  function onSchemeChange() {
    if (!state.override && state.pref === 'auto') apply();
  }
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', onSchemeChange);
    else if (mq.addListener) mq.addListener(onSchemeChange);
  }

  window.__mpaTheme = {
    /** stored preference: 'auto'|'light'|'dark'|'monochrome' */
    get: function () { return state.pref; },
    /** apply a new preference; prefs.setThemePref persists it. Clears the URL override. */
    set: function (p) {
      state.pref = p === 'auto' || THEMES.indexOf(p) >= 0 ? p : 'auto';
      state.override = null;
      apply();
    },
    /** the ?theme= override for this load, or null */
    override: function () { return state.override; },
    resolved: resolved,
  };

  // ------------------------------------------------------------ asset bootstrap
  var meta = document.querySelector('meta[name="mpa-build"]');
  var build = meta ? meta.getAttribute('content') || '' : '';
  var dev = build === '' || build.indexOf('{{') === 0;
  var base = dev ? '/' : '/assets/' + build + '/';
  window.__mpaBuild = { id: dev ? null : build, base: base, dev: dev };

  // Stylesheets are owned by the design-system task (F0b). Order matters.
  var CSS = ['css/theme.css', 'css/base.css', 'css/components.css'];
  var head = document.head;
  for (var i = 0; i < CSS.length; i++) {
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = base + CSS[i];
    // Script-inserted stylesheets are not render-blocking by default; ask for it.
    link.setAttribute('blocking', 'render');
    head.appendChild(link);
  }

  var script = document.createElement('script');
  script.type = 'module';
  script.src = base + 'js/main.js';
  script.onerror = function () {
    if (dev) {
      console.error('mpa: failed to load ' + script.src);
      return;
    }
    var already = null;
    try { already = sessionStorage.getItem('mpa.reload'); } catch (e) { /* ignore */ }
    if (already !== JSON.stringify(build)) {
      try { sessionStorage.setItem('mpa.reload', JSON.stringify(build)); } catch (e) { /* ignore */ }
      location.reload();
    } else {
      if (document.body) document.body.textContent = 'The panel failed to load (build ' + build + '). Try reloading.';
    }
  };
  head.appendChild(script);
})();
