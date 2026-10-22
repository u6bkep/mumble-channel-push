// @ts-check
/**
 * HtmlPreview (spec C.16): the ONLY way user-supplied HTML (comments,
 * channel descriptions, welcome text) is rendered.
 *
 *   <HtmlPreview html=${comment} maxHeight=${320} title="Comment" />
 *
 * Isolation:
 * - <iframe sandbox="allow-same-origin" srcdoc>: no allow-scripts, so no script,
 *   inline handler or javascript: URL runs; no allow-forms / allow-popups /
 *   allow-top-navigation. allow-same-origin (without allow-scripts) only lets
 *   THIS component read the frame's DOM to auto-size and theme it.
 * - srcdoc carries <meta http-equiv="Content-Security-Policy"
 *   content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">,
 *   so remote images, fonts, CSS and frames are blocked; data: images work.
 * - Link clicks (<a>, <area> and SVG <a href | xlink:href>) are intercepted and opened
 *   in a new tab with noopener,noreferrer (absolute http, https and mumble URLs only;
 *   relative ones would resolve into this panel and are ignored), so the frame itself
 *   never navigates.
 * - <meta> elements are removed from the content before it goes into srcdoc: a
 *   <meta http-equiv="refresh"> would navigate the frame (the sandbox and CSP allow a
 *   frame to navigate itself). The stripped markup is re-parsed in the same context to
 *   check no <meta> reappears; if one does, the content is shown as text.
 *
 * Theming: srcdoc documents inherit the app's CSP (style-src 'self'), which
 * blocks inline <style> and style="" there. So theme CSS and the content's own
 * <style> rules are applied through a constructed stylesheet, and style=""
 * attributes are re-applied through CSSOM, from this (trusted) side. Remote
 * url() references in them stay blocked by the meta CSP.
 */
import { html, useEffect, useMemo, useRef, useState } from '../../vendor/preact-htm.mjs';

export const PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

const SRCDOC_HEAD =
  '<!DOCTYPE html><html><head><meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
  '<meta name="referrer" content="no-referrer">' +
  '</head><body>';
const HEAD_METAS = 3;

/** @param {string} s */
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Remove every <meta> from user content, parsed exactly where srcdoc puts it (DOMParser
 * documents run no script and load nothing). Serialising and re-parsing can differ, so the
 * result is checked again; content that keeps producing a <meta> is returned escaped.
 * @param {string} body
 */
export function stripMeta(body) {
  if (!/<meta/i.test(body)) return body;
  const parser = new DOMParser();
  let s = body;
  for (let i = 0; i < 3; i++) {
    const doc = parser.parseFromString(SRCDOC_HEAD + s + '</body></html>', 'text/html');
    const metas = Array.from(doc.querySelectorAll('meta')).slice(HEAD_METAS);
    if (!metas.length) return s;
    metas.forEach((m) => m.remove());
    s = doc.body.innerHTML;
  }
  return escapeHtml(body);
}

/** @param {string} body */
export function buildSrcdoc(body) {
  return `${SRCDOC_HEAD}${stripMeta(body)}</body></html>`;
}

function themeCss() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  const mono = document.documentElement.getAttribute('data-theme') === 'monochrome';
  return `html{color-scheme:${v('color-scheme', 'light')};}
body{margin:0;padding:8px 10px;font-family:${v('--font', 'sans-serif')};font-size:14px;line-height:1.4;
color:${v('--text-color', '#333')};background:${v('--container-bg', '#fff')};overflow-wrap:anywhere;}
a{color:${v('--server-name-color', '#2a5885')};}
img{max-width:100%;height:auto;${mono ? 'filter:grayscale(1);' : ''}}
table{border-collapse:collapse;max-width:100%;}
p:first-child{margin-top:0;}p:last-child{margin-bottom:0;}`;
}

/** @param {Document} doc @param {string[]} userCss */
function applyStyles(doc, userCss) {
  const win = /** @type {any} */ (doc.defaultView);
  try {
    const sheets = [themeCss(), ...userCss].map((css) => {
      const s = new win.CSSStyleSheet();
      s.replaceSync(css);
      return s;
    });
    /** @type {any} */ (doc).adoptedStyleSheets = sheets;
  } catch (_) {
    // Fallback: body colours only.
    const cs = getComputedStyle(document.documentElement);
    doc.body.style.color = cs.getPropertyValue('--text-color');
    doc.body.style.background = cs.getPropertyValue('--container-bg');
  }
}

export function HtmlPreview({ html: content = '', maxHeight = 320, minHeight = 24, title = 'Preview', class: cls = '' }) {
  const ref = useRef(/** @type {HTMLIFrameElement|null} */ (null));
  const [height, setHeight] = useState(minHeight);
  const srcdoc = useMemo(() => buildSrcdoc(content || ''), [content]);

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return undefined;
    /** @type {ResizeObserver|null} */
    let ro = null;
    /** @type {MutationObserver|null} */
    let mo = null;
    let userCss = /** @type {string[]} */ ([]);

    const measure = () => {
      const doc = frame.contentDocument;
      if (!doc || !doc.documentElement) return;
      // The iframe is border-box with a 1px border: add it, or short content
      // gets a 2px-too-small viewport and a scrollbar.
      const border = frame.offsetHeight - frame.clientHeight;
      const h = Math.ceil(doc.documentElement.scrollHeight) + Math.max(0, border);
      setHeight(Math.max(minHeight, Math.min(h, maxHeight)));
    };

    /** @param {MouseEvent} e */
    const onClick = (e) => {
      const t = /** @type {any} */ (e.target);
      // `a` also matches SVG <a>, whose href (plain or xlink:) is an SVGAnimatedString.
      const a = t && t.closest ? t.closest('a, area') : null;
      if (!a) return;
      e.preventDefault();
      const href = a.href && typeof a.href === 'object' ? a.href.baseVal : a.getAttribute('href');
      if (!href) return;
      let url;
      try {
        url = new URL(href); // absolute only: a relative URL would point into this panel
      } catch (_) {
        return;
      }
      if (['http:', 'https:', 'mumble:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer');
    };

    const onLoad = () => {
      const doc = frame.contentDocument;
      if (!doc || !doc.body) return;
      userCss = Array.from(doc.querySelectorAll('style')).map((s) => s.textContent || '');
      doc.querySelectorAll('[style]').forEach((el) => {
        /** @type {HTMLElement} */ (el).style.cssText = el.getAttribute('style') || '';
      });
      applyStyles(doc, userCss);
      doc.addEventListener('click', onClick);
      doc.addEventListener('auxclick', onClick);
      ro && ro.disconnect();
      ro = new ResizeObserver(measure);
      ro.observe(doc.documentElement);
      ro.observe(doc.body);
      measure();
    };

    frame.addEventListener('load', onLoad);
    // The theme can change while the preview is shown.
    mo = new MutationObserver(() => {
      const doc = frame.contentDocument;
      if (doc && doc.body) applyStyles(doc, userCss);
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    if (frame.contentDocument && frame.contentDocument.readyState === 'complete' && frame.contentDocument.body?.childNodes.length) onLoad();
    return () => {
      frame.removeEventListener('load', onLoad);
      ro && ro.disconnect();
      mo && mo.disconnect();
    };
  }, [srcdoc, maxHeight]);

  return html`<iframe ref=${ref} class=${`html-preview ${cls}`} title=${title} sandbox="allow-same-origin"
    referrerpolicy="no-referrer" srcdoc=${srcdoc} style=${{ height: `${height}px` }}></iframe>`;
}

export default HtmlPreview;
