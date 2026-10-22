// @ts-check
/**
 * DirtyBar (spec C.24): sticky bottom bar for unsaved edits.
 *
 *   <DirtyBar count=${n} onSave=${save} onDiscard=${discard} saving=${busy}
 *             leaveGuard=${router.addLeaveGuard}? message? />
 *
 * Renders nothing while count is 0. While count > 0 it registers a
 * beforeunload handler and, when `leaveGuard` is given, a router leave guard:
 * leaveGuard(check) must register `check` and return an unregister function;
 * check() returns a confirmation message (string) while there are unsaved
 * changes. DirtyBar does not import router.js (F0a) so the guard is injected.
 */
import { html, useEffect, useRef } from '../../vendor/preact-htm.mjs';

export function DirtyBar({
  count = 0, onSave = undefined, onDiscard = undefined, saving = false, leaveGuard = undefined,
  message = undefined, saveLabel = 'Save', discardLabel = 'Discard',
}) {
  const countRef = useRef(count);
  countRef.current = count;
  const active = count > 0;
  const text = message || `${count} unsaved change${count === 1 ? '' : 's'}`;

  useEffect(() => {
    if (!active) return undefined;
    /** @param {BeforeUnloadEvent} e */
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
      return '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    const unguard = leaveGuard
      ? leaveGuard(() => (countRef.current > 0 ? `Discard ${countRef.current} unsaved change${countRef.current === 1 ? '' : 's'}?` : null))
      : null;
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (typeof unguard === 'function') unguard();
    };
  }, [active, leaveGuard]);

  if (!active) return null;
  return html`<div class="dirty-bar" role="region" aria-label="Unsaved changes">
    <span class="dirty-bar-text" aria-live="polite"><span aria-hidden="true">● </span>${text}</span>
    <span class="dirty-bar-actions">
      <button type="button" class="btn btn-secondary" disabled=${saving} onClick=${onDiscard}>${discardLabel}</button>
      <button type="button" class=${`btn btn-primary ${saving ? 'is-busy' : ''}`} disabled=${saving}
        aria-busy=${saving ? 'true' : undefined} onClick=${onSave}>
        ${saving ? html`<span class="spinner" aria-hidden="true"></span>` : null}<span class="btn-label">${saveLabel}</span></button>
    </span>
  </div>`;
}

export default DirtyBar;
