// @ts-check
/**
 * Sheet (spec C.7) plus the modal infrastructure shared by ConfirmDialog and Menu.
 *
 *   <Sheet open onClose title size="auto"|"full" inline? onAfterClose? initialFocus?>
 *
 * - Phone (< 1024px): bottom sheet with a drag handle (drag down to close).
 * - Desktop (>= 1024px): right-side panel.
 * - inline: rendered in place as a panel (desktop inspector); no backdrop,
 *   no history entry, no focus trap.
 * - Modal sheets render through a Portal into <body>, so ancestors' opacity,
 *   overflow or transforms do not affect them. Preact context does NOT cross the
 *   portal (the standalone build has no createPortal).
 * - Esc closes the top-most modal. Focus is trapped in the top-most modal and is
 *   restored to the opener on close. Toasts (.toast-host) stay reachable.
 * - Back-button aware: opening pushes a history entry with the SAME URL and
 *   state {...history.state, mpaSheet: <id>}. Back closes the sheet; that
 *   popstate is swallowed (stopImmediatePropagation) so the router never sees
 *   it, PROVIDED this module was evaluated before the router added its own
 *   popstate listener (window listeners run in registration order). Closing by
 *   other means pops the entry again.
 * - onAfterClose runs once the sheet has closed AND its history entry has been
 *   popped. Navigate from there (not from inside the click handler) to avoid
 *   leaving an orphan same-URL entry behind the new page.
 */
import { html, render, useEffect, useLayoutEffect, useRef, useState } from '../../vendor/preact-htm.mjs';

/* ------------------------------------------------------------------ Portal */

/** Renders children into a fresh <div> appended to <body>. */
export function Portal({ children }) {
  const host = useRef(/** @type {HTMLDivElement|null} */ (null));
  if (!host.current) {
    host.current = document.createElement('div');
    host.current.className = 'portal';
  }
  useLayoutEffect(() => {
    const el = /** @type {HTMLDivElement} */ (host.current);
    document.body.appendChild(el);
    return () => {
      render(null, el);
      el.remove();
    };
  }, []);
  useLayoutEffect(() => {
    render(children, /** @type {HTMLDivElement} */ (host.current));
  });
  return null;
}

/* ----------------------------------------------------------- modal stack */

/**
 * @typedef {{id: number, panel: () => (HTMLElement|null), close: () => void,
 *   pushed: boolean, href: string, after: Array<() => void>}} ModalEntry
 */

/** @type {ModalEntry[]} open modals, bottom to top */
const stack = [];
/** ids whose history entries we pushed and believe are still on the history stack */
const pushedChain = [];
/** ids whose modal closed but whose history entry has not been popped yet */
const pendingClosed = new Set();
/** callbacks waiting for our own history.go() to land */
let afterPop = /** @type {Array<() => void>} */ ([]);
let selfPops = 0;
let flushScheduled = false;
// Ids grow across page loads (history.state survives a reload), so a stale
// entry from an earlier load always compares lower than any current modal.
let nextId = Date.now();
let scrollLocks = 0;

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
  'select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), ' +
  '[contenteditable="true"]';

/** @param {HTMLElement} root */
export function focusables(root) {
  return /** @type {HTMLElement[]} */ (Array.from(root.querySelectorAll(FOCUSABLE))).filter(
    (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
  );
}

function topEntry() {
  return stack[stack.length - 1];
}

/** @param {PopStateEvent} e */
function onPopState(e) {
  const depth = (e.state && e.state.mpaSheet) || 0;
  while (pushedChain.length && pushedChain[pushedChain.length - 1] > depth) {
    const id = /** @type {number} */ (pushedChain.pop());
    pendingClosed.delete(id);
  }
  let ours = false;
  let href = location.href;
  if (selfPops > 0) {
    selfPops--;
    ours = true;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    const m = stack[i];
    if (m.pushed && m.id > depth) {
      m.pushed = false;
      ours = true;
      href = m.href;
      m.close();
    }
  }
  if (ours && href === location.href) e.stopImmediatePropagation();
  if (selfPops === 0) {
    const cbs = afterPop;
    afterPop = [];
    cbs.forEach((fn) => fn());
  }
  // If we landed on the entry of a modal that already closed, pop it too.
  scheduleFlush();
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flushBack);
}

function flushBack() {
  flushScheduled = false;
  const cur = history.state && history.state.mpaSheet;
  const top = pushedChain[pushedChain.length - 1];
  if (!cur || cur !== top) {
    // The router navigated on top of our entries; they are stale now.
    pushedChain.length = 0;
    pendingClosed.clear();
    const cbs = afterPop;
    afterPop = [];
    cbs.forEach((fn) => fn());
    return;
  }
  let n = 0;
  for (let i = pushedChain.length - 1; i >= 0 && pendingClosed.has(pushedChain[i]); i--) n++;
  if (n === 0) {
    if (selfPops === 0) {
      const cbs = afterPop;
      afterPop = [];
      cbs.forEach((fn) => fn());
    }
    return;
  }
  for (let i = 0; i < n; i++) pendingClosed.delete(/** @type {number} */ (pushedChain.pop()));
  selfPops++;
  history.go(-n);
}

/** @param {KeyboardEvent} e */
function onKeyDown(e) {
  const top = topEntry();
  if (!top) return;
  const panel = top.panel();
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    top.close();
    return;
  }
  if (e.key !== 'Tab' || !panel) return;
  const active = /** @type {HTMLElement|null} */ (document.activeElement);
  if (active && active.closest('.toast-host')) return;
  const items = focusables(panel);
  if (items.length === 0) {
    e.preventDefault();
    panel.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && (active === first || active === panel || !panel.contains(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !panel.contains(active))) {
    e.preventDefault();
    first.focus();
  }
}

/** @param {FocusEvent} e */
function onFocusIn(e) {
  const top = topEntry();
  if (!top) return;
  const panel = top.panel();
  const t = /** @type {HTMLElement} */ (e.target);
  if (!panel || panel.contains(t) || (t.closest && t.closest('.toast-host'))) return;
  const items = focusables(panel);
  (items[0] || panel).focus();
}

// Installed when this module is evaluated. On window, listeners run in
// registration order even across capture/bubble, so this popstate listener
// only pre-empts the router if Sheet.js is evaluated before the router starts
// listening: main.js should statically import AppShell.js (which imports this).
window.addEventListener('popstate', onPopState, { capture: true });
document.addEventListener('keydown', onKeyDown, true);
document.addEventListener('focusin', onFocusIn, true);

function lockScroll(delta) {
  scrollLocks += delta;
  document.documentElement.classList.toggle('modal-open', scrollLocks > 0);
}

/**
 * Shared modal behaviour: stack membership, Esc, focus trap and restore,
 * scroll lock, optional history entry.
 * @param {{open: boolean, onClose?: () => void, panelRef: {current: HTMLElement|null},
 *   history?: boolean, lock?: boolean, initialFocus?: string, onAfterClose?: () => void}} opts
 */
export function useModal({ open, onClose, panelRef, history: useHistory = true, lock = true, initialFocus, onAfterClose }) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const afterRef = useRef(onAfterClose);
  afterRef.current = onAfterClose;

  useEffect(() => {
    if (!open) return undefined;
    const prevFocus = /** @type {HTMLElement|null} */ (document.activeElement);
    /** @type {ModalEntry} */
    const entry = {
      id: nextId++,
      panel: () => panelRef.current,
      close: () => onCloseRef.current && onCloseRef.current(),
      pushed: false,
      href: location.href,
      after: [],
    };
    stack.push(entry);
    if (useHistory) {
      history.pushState({ ...(history.state || {}), mpaSheet: entry.id }, '');
      pushedChain.push(entry.id);
      entry.pushed = true;
    }
    if (lock) lockScroll(1);

    const panel = panelRef.current;
    if (panel) {
      const target =
        (initialFocus && /** @type {HTMLElement|null} */ (panel.querySelector(initialFocus))) ||
        /** @type {HTMLElement|null} */ (panel.querySelector('[autofocus]')) ||
        panel;
      target.focus({ preventScroll: true });
    }

    return () => {
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      if (lock) lockScroll(-1);
      const after = () => afterRef.current && afterRef.current();
      if (entry.pushed) {
        entry.pushed = false;
        pendingClosed.add(entry.id);
        afterPop.push(after);
        scheduleFlush();
      } else {
        queueMicrotask(after);
      }
      // Runs before the portal content is removed, so focus may still be inside the panel.
      const active = document.activeElement;
      const panelNow = entry.panel();
      const focusWasInside = !active || active === document.body || !active.isConnected || (panelNow && panelNow.contains(active));
      if (prevFocus && prevFocus.isConnected && focusWasInside) {
        prevFocus.focus({ preventScroll: true });
      }
    };
  }, [open]);
}

/* ------------------------------------------------------------------ Sheet */

let titleSeq = 0;

const desktopQuery = () => window.matchMedia('(min-width: 1024px)').matches;

/**
 * @param {{open?: boolean, onClose?: () => void, title?: any, children?: any,
 *   size?: 'auto'|'full', inline?: boolean, onAfterClose?: () => void,
 *   initialFocus?: string, footer?: any, class?: string}} props
 */
export function Sheet(props) {
  const { open = false, onClose, title, children, size = 'auto', inline = false, footer } = props;
  const titleId = useRef('');
  if (!titleId.current) titleId.current = `sheet-title-${++titleSeq}`;

  if (inline) {
    return html`<section class=${`sheet sheet-inline ${props.class || ''}`} aria-labelledby=${titleId.current}>
      <${SheetHead} titleId=${titleId.current} title=${title} onClose=${onClose} />
      <div class="sheet-body">${children}</div>
      ${footer ? html`<div class="sheet-foot">${footer}</div>` : null}
    </section>`;
  }
  return open ? html`<${ModalSheet} ...${props} titleId=${titleId.current} />` : null;
}

function SheetHead({ titleId, title, onClose, onPointerDown }) {
  return html`<div class="sheet-head" onPointerDown=${onPointerDown}>
    <div class="sheet-grip" aria-hidden="true"></div>
    <h2 class="sheet-title" id=${titleId}>${title}</h2>
    ${onClose
      ? html`<button type="button" class="btn btn-ghost btn-icon-only sheet-close" aria-label="Close" title="Close"
          onClick=${onClose}>✕</button>`
      : null}
  </div>`;
}

function ModalSheet({ onClose, title, children, size = 'auto', titleId, onAfterClose, initialFocus, footer, class: cls }) {
  const panelRef = useRef(/** @type {HTMLElement|null} */ (null));
  const [dragY, setDragY] = useState(0);
  useModal({ open: true, onClose, panelRef, initialFocus, onAfterClose });

  /** @param {PointerEvent} e */
  const onPointerDown = (e) => {
    if (desktopQuery() || e.button !== 0) return;
    const t = /** @type {HTMLElement} */ (e.target);
    if (t.closest('button, a, input, select, textarea')) return;
    const panel = panelRef.current;
    if (!panel) return;
    const startY = e.clientY;
    const h = panel.getBoundingClientRect().height;
    let dy = 0;
    /** @param {PointerEvent} ev */
    const move = (ev) => {
      dy = Math.max(0, ev.clientY - startY);
      setDragY(dy);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      setDragY(0);
      if (dy > Math.min(120, h * 0.25) && onClose) onClose();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  return html`<${Portal}>
    <div class=${`sheet-layer sheet-size-${size}`}>
      <div class="sheet-backdrop" onClick=${onClose}></div>
      <div class=${`sheet ${dragY ? 'is-dragging' : ''} ${cls || ''}`} role="dialog" aria-modal="true"
        aria-labelledby=${titleId} tabindex="-1" ref=${panelRef}
        style=${dragY ? { transform: `translateY(${dragY}px)` } : undefined}>
        <${SheetHead} titleId=${titleId} title=${title} onClose=${onClose} onPointerDown=${onPointerDown} />
        <div class="sheet-body">${children}</div>
        ${footer ? html`<div class="sheet-foot">${footer}</div>` : null}
      </div>
    </div>
  </${Portal}>`;
}

export default Sheet;
