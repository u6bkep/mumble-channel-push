// @ts-check
/**
 * Toast / ToastHost (spec C.15).
 *
 *   import { toast } from './Toast.js';
 *   toast('Kicked alice');                                   // info, 4s
 *   toast('Ban failed: …', {kind: 'error'});                 // error, 6s, role=alert
 *   toast('Unmuted alice', {kind: 'success', undo: () => api.patch(...)});  // 8s with Undo
 *   const t = toast('Saving…', {timeout: 0}); t.dismiss();   // timeout 0 = sticky
 *
 * kind: 'info'|'success'|'warn'|'error'. undo: () => Promise; while it runs the
 * toast shows "Undoing…"; on rejection the toast turns into an error with the
 * message. At most 3 toasts are shown (the oldest is dropped). Timers pause
 * while the pointer is over the toast or it holds focus.
 *
 * <ToastHost/> is mounted by AppShell. If toast() is called with no host
 * mounted, a host is created in <body> automatically.
 */
import { html, render, useEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { cx } from './Button.js';

/** @typedef {{id: number, message: any, kind: string, undo?: () => Promise<any>, timeout: number, busy?: boolean}} ToastItem */

/** @type {ToastItem[]} */
let toasts = [];
let seq = 0;
const subs = new Set();
/** @type {object[]} mounted hosts; only the first renders */
const hosts = [];

function emit() {
  subs.forEach((fn) => fn(toasts));
}

function ensureHost() {
  queueMicrotask(() => {
    if (hosts.length) return;
    const el = document.createElement('div');
    document.body.appendChild(el);
    render(html`<${ToastHost} />`, el);
  });
}

/**
 * @param {any} message
 * @param {{kind?: string, undo?: () => Promise<any>, timeout?: number}} [opts]
 */
export function toast(message, opts = {}) {
  const { kind = 'info', undo, timeout } = opts;
  const id = ++seq;
  const t = { id, message, kind, undo, timeout: timeout ?? (undo ? 8000 : kind === 'error' ? 6000 : 4000) };
  toasts = [...toasts, t].slice(-3);
  emit();
  ensureHost();
  return { id, dismiss: () => dismissToast(id) };
}

/** @param {number} id */
export function dismissToast(id) {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length !== toasts.length) {
    toasts = next;
    emit();
  }
}

/** @param {number} id @param {Partial<ToastItem>} patch */
function updateToast(id, patch) {
  toasts = toasts.map((t) => (t.id === id ? { ...t, ...patch } : t));
  emit();
}

const GLYPH = { info: 'ℹ', success: '✓', warn: '⚠', error: '✕' };

function ToastView({ t }) {
  const [paused, setPaused] = useState(false);
  const remaining = useRef(t.timeout);
  const startedAt = useRef(0);

  useEffect(() => {
    if (!t.timeout || paused || t.busy) return undefined;
    startedAt.current = Date.now();
    const timer = setTimeout(() => dismissToast(t.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(1000, remaining.current - (Date.now() - startedAt.current));
    };
  }, [paused, t.busy, t.timeout]);

  const onUndo = async () => {
    if (!t.undo) return;
    updateToast(t.id, { busy: true });
    try {
      await t.undo();
      dismissToast(t.id);
    } catch (err) {
      const msg = (err && /** @type {any} */ (err).message) || String(err);
      remaining.current = 6000;
      updateToast(t.id, { busy: false, undo: undefined, kind: 'error', message: `Undo failed: ${msg}`, timeout: 6000 });
    }
  };

  const isError = t.kind === 'error';
  return html`<div class=${cx('toast', `toast-${t.kind}`)} role=${isError ? 'alert' : 'status'}
    onMouseEnter=${() => setPaused(true)} onMouseLeave=${() => setPaused(false)}
    onfocusin=${() => setPaused(true)} onfocusout=${() => setPaused(false)}>
    <span class="toast-glyph" aria-hidden="true">${GLYPH[t.kind] || GLYPH.info}</span>
    <span class="toast-msg">${t.message}</span>
    ${t.undo
      ? html`<button type="button" class="btn btn-ghost btn-sm toast-undo" disabled=${t.busy} onClick=${onUndo}>
          ${t.busy ? 'Undoing…' : 'Undo'}</button>`
      : null}
    <button type="button" class="btn btn-ghost btn-icon-only btn-sm toast-close" aria-label="Dismiss" title="Dismiss"
      onClick=${() => dismissToast(t.id)}>✕</button>
  </div>`;
}

export function ToastHost() {
  const [list, setList] = useState(toasts);
  const me = useRef({});
  const [primary, setPrimary] = useState(false);
  useEffect(() => {
    hosts.push(me.current);
    const update = () => setPrimary(hosts[0] === me.current);
    subs.add(setList);
    subs.add(update);
    update();
    setList(toasts);
    return () => {
      subs.delete(setList);
      subs.delete(update);
      hosts.splice(hosts.indexOf(me.current), 1);
      emit();
    };
  }, []);
  // The live region stays mounted (empty) so additions are announced.
  return html`<div class="toast-host" aria-label="Notifications" hidden=${!primary}>
    <div class="toast-list" aria-live="polite" aria-relevant="additions">
      ${primary ? list.map((t) => html`<${ToastView} key=${t.id} t=${t} />`) : null}
    </div>
  </div>`;
}

export default toast;
