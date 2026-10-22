// @ts-check
/**
 * localStorage / sessionStorage wrappers. Every key is stored under the `mpa.` prefix,
 * values are JSON-encoded, and every access is wrapped in try/catch: private windows,
 * blocked site data and quota errors fall back to the default silently.
 *
 * Known keys (keep this list current):
 *   mpa.theme              'auto'|'light'|'dark'|'monochrome'   (read by theme-init.js too)
 *   mpa.collapse.<sid>     number[] of collapsed channel ids     (B.2)
 *   mpa.hideEmpty.<sid>    boolean                               (B.2)
 *   mpa.home.hideEmpty     boolean, default true                 (B.13)
 *   mpa.home.showDuration  boolean, default false                (B.13)
 *   mpa.log.hide           LogKind[]                             (B.11)
 * Session-scoped (sessionStorage):
 *   mpa.mock               mock mode string, see main.js
 *   mpa.reload             build id we already hard-reloaded for
 */

const PREFIX = 'mpa.';

/**
 * @param {Storage|undefined} store
 * @param {string} key
 * @param {any} fallback
 */
function read(store, key, fallback) {
  try {
    if (!store) return fallback;
    const raw = store.getItem(PREFIX + key);
    if (raw == null) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return raw; // tolerate a hand-written plain string
    }
  } catch {
    return fallback;
  }
}

/**
 * @param {Storage|undefined} store
 * @param {string} key
 * @param {any} value  undefined removes the key
 */
function write(store, key, value) {
  try {
    if (!store) return false;
    if (value === undefined) store.removeItem(PREFIX + key);
    else store.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function local() {
  try { return globalThis.localStorage; } catch { return undefined; }
}
function session() {
  try { return globalThis.sessionStorage; } catch { return undefined; }
}

/** @template T @param {string} key @param {T} fallback @returns {T} */
export function getPref(key, fallback) { return read(local(), key, fallback); }
/** @param {string} key @param {any} value @returns {boolean} false if storage is unavailable */
export function setPref(key, value) { return write(local(), key, value); }
/** @param {string} key */
export function removePref(key) { return write(local(), key, undefined); }

/** @template T @param {string} key @param {T} fallback @returns {T} */
export function getSessionPref(key, fallback) { return read(session(), key, fallback); }
/** @param {string} key @param {any} value */
export function setSessionPref(key, value) { return write(session(), key, value); }
/** @param {string} key */
export function removeSessionPref(key) { return write(session(), key, undefined); }

// ---------------------------------------------------------------- theme (E.5)

export const THEMES = /** @type {const} */ (['light', 'dark', 'monochrome']);
/** @typedef {'auto'|'light'|'dark'|'monochrome'} ThemePref */

/**
 * The stored theme preference ('auto' when unset). A `?theme=` URL override is not a
 * preference; see getThemeOverride().
 * @returns {ThemePref}
 */
export function getThemePref() {
  const v = getPref('theme', 'auto');
  return v === 'auto' || THEMES.includes(v) ? v : 'auto';
}

/** The per-load `?theme=` override, or null. @returns {'light'|'dark'|'monochrome'|null} */
export function getThemeOverride() {
  const bridge = /** @type {any} */ (globalThis).__mpaTheme;
  if (bridge) return bridge.override();
  return null;
}

/**
 * Persist and apply a theme preference. Clears any `?theme=` override for the rest of
 * this page load (the user just chose explicitly). theme-init.js owns the matchMedia
 * listener for 'auto'; this goes through its bridge when present.
 * @param {ThemePref} pref
 */
export function setThemePref(pref) {
  setPref('theme', pref);
  const bridge = /** @type {any} */ (globalThis).__mpaTheme;
  if (bridge) {
    bridge.set(pref);
    return;
  }
  // No theme-init.js (e.g. a dev page): apply directly.
  const dark = globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const resolved = pref === 'auto' ? (dark ? 'dark' : 'light') : pref;
  document.documentElement.setAttribute('data-theme', resolved);
}

/** The theme actually applied right now. @returns {'light'|'dark'|'monochrome'} */
export function getAppliedTheme() {
  const t = document.documentElement.getAttribute('data-theme');
  return t === 'dark' || t === 'monochrome' ? t : 'light';
}
