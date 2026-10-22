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
 * - Link clicks are intercepted and opened in a new tab with noopener,noreferrer
 *   (http, https and mumble URLs only), so the frame itself never navigates.
 *
 * Theming: srcdoc documents inherit the app's CSP (style-src 'self'), which
 * blocks inline <style> and style="" there. So theme CSS and the content's own
 * <style> rules are applied through a constructed stylesheet, and style=""
 * attributes are re-applied through CSSOM, from this (trusted) side. Remote
 * url() references in them stay blocked by the meta CSP.
 */
import { html, useEffect, useMemo, useRef, useState } from '../../vendor/preact-htm.mjs';

export const PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

/** @param {string} body */
export function buildSrcdoc(body) {
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    `</head><body>${body}</body></html>`
  );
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
      const a = t && t.closest ? t.closest('a[href]') : null;
      if (!a) return;
      e.preventDefault();
      let url;
      try {
        url = new URL(a.getAttribute('href'), window.location.href);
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
