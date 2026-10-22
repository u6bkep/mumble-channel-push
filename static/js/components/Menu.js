// @ts-check
/**
 * Menu (spec C.20): a trigger button that opens a popover on desktop
 * (>= 1024px) or a bottom Sheet on phone.
 *
 *   <Menu label="Server actions" items=${[
 *     {label: 'Start', onSelect: () => ...},
 *     {label: 'Config', href: '/s/1/config'},
 *     {label: 'Gecko Main', hint: '7 online', checked: true, href: '/s/1/live'},
 *     {separator: true},
 *     {label: 'Delete…', danger: true, onSelect: ..., disabled?: bool, hidden?: bool},
 *   ]} />
 *
 * Props: label (accessible name of the trigger and title of the phone sheet),
 * items, icon (trigger glyph, default "⋮"), trigger (custom trigger content;
 * replaces the glyph), triggerClass (class for the trigger button),
 * triggerProps (extra attributes for the trigger), align "end"|"start".
 *
 * onSelect runs after the menu has closed (and, on phone, after its history
 * entry is gone). href items navigate the same way, by clicking a temporary
 * <a href> so a router that intercepts link clicks sees an ordinary click.
 */
import { html, useEffect, useLayoutEffect, useRef, useState } from '../../vendor/preact-htm.mjs';
import { Portal, Sheet, useModal } from './Sheet.js';
import { cx } from './Button.js';

const isDesktop = () => window.matchMedia('(min-width: 1024px)').matches;

/** Follow a link the way a user click would (lets a click-intercepting router handle it). */
export function followLink(href) {
  const a = document.createElement('a');
  a.href = href;
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

let menuSeq = 0;

export function Menu({
  label, items = [], icon = '⋮', trigger = null, triggerClass = '', triggerProps = {}, align = 'end', disabled = false,
}) {
  const [mode, setMode] = useState(/** @type {null|'popover'|'sheet'} */ (null));
  const btnRef = useRef(/** @type {HTMLButtonElement|null} */ (null));
  const pending = useRef(/** @type {null|(() => void)} */ (null));
  const idRef = useRef('');
  if (!idRef.current) idRef.current = `menu-${++menuSeq}`;
  const visible = items.filter((i) => i && !i.hidden);

  const close = () => setMode(null);
  const afterClose = () => {
    const fn = pending.current;
    pending.current = null;
    if (fn) fn();
  };
  /** @param {any} item @param {Event} e */
  const choose = (item, e) => {
    e.preventDefault();
    if (item.disabled) return;
    pending.current = item.href ? () => followLink(item.href) : item.onSelect || null;
    close();
  };

  const toggle = () => setMode((m) => (m ? null : isDesktop() ? 'popover' : 'sheet'));

  const list = (role) => html`<ul class="menu-list" role=${role} aria-label=${label}>
    ${visible.map((item, i) =>
      item.separator
        ? html`<li key=${`sep${i}`} class="menu-sep" role="separator"></li>`
        : html`<li key=${item.key || item.label} role="none">
            ${(() => {
              const content = html`<span class="menu-check" aria-hidden="true">${item.checked ? '✓' : ''}</span>
                <span class="menu-label">${item.label}</span>
                ${item.hint ? html`<span class="menu-hint">${item.hint}</span>` : null}`;
              const cls = cx('menu-item', item.danger && 'is-danger', item.disabled && 'is-disabled');
              const aria = {
                role: role === 'menu' ? 'menuitem' : undefined,
                'aria-current': item.checked ? 'true' : undefined,
                'aria-disabled': item.disabled ? 'true' : undefined,
              };
              return item.href && !item.disabled
                ? html`<a class=${cls} href=${item.href} ...${aria} onClick=${(e) => choose(item, e)}>${content}</a>`
                : html`<button type="button" class=${cls} ...${aria} disabled=${!!item.disabled}
                    onClick=${(e) => choose(item, e)}>${content}</button>`;
            })()}
          </li>`,
    )}
  </ul>`;

  return html`<span class="menu">
    <button type="button" ref=${btnRef} class=${cx(trigger ? '' : 'btn btn-ghost btn-icon-only', 'menu-trigger', triggerClass)}
      aria-haspopup="menu" aria-expanded=${mode ? 'true' : 'false'} aria-controls=${mode === 'popover' ? idRef.current : undefined}
      aria-label=${trigger ? undefined : label} title=${trigger ? undefined : label} disabled=${disabled}
      onClick=${toggle} ...${triggerProps}>
      ${trigger || html`<span aria-hidden="true">${icon}</span>`}
    </button>
    ${mode === 'popover'
      ? html`<${Popover} id=${idRef.current} anchor=${btnRef} align=${align} onClose=${close} onAfterClose=${afterClose}>
          ${list('menu')}
        </${Popover}>`
      : null}
    <${Sheet} open=${mode === 'sheet'} onClose=${close} onAfterClose=${afterClose} title=${label}>
      <div class="menu-sheet">${list('list')}</div>
    </${Sheet}>
  </span>`;
}

function Popover({ id, anchor, align, onClose, onAfterClose, children }) {
  const panelRef = useRef(/** @type {HTMLElement|null} */ (null));
  const [pos, setPos] = useState({ top: -9999, left: -9999 });
  useModal({ open: true, onClose, panelRef, history: false, lock: false, initialFocus: '.menu-item:not([disabled])', onAfterClose });

  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current;
      const p = panelRef.current;
      if (!a || !p) return;
      const r = a.getBoundingClientRect();
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      let top = r.bottom + 4;
      if (top + h > window.innerHeight - 8 && r.top - h - 4 > 8) top = r.top - h - 4;
      let left = align === 'start' ? r.left : r.right - w;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      setPos({ top, left });
    };
    place();
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', place, true);
    };
  }, []);

  useEffect(() => {
    /** @param {PointerEvent} e */
    const down = (e) => {
      const t = /** @type {Node} */ (e.target);
      if (panelRef.current && panelRef.current.contains(t)) return;
      if (anchor.current && anchor.current.contains(t)) return; // the trigger toggles itself
      onClose();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, []);

  /** @param {KeyboardEvent} e */
  const onKeyDown = (e) => {
    const p = panelRef.current;
    if (!p) return;
    const items = /** @type {HTMLElement[]} */ (Array.from(p.querySelectorAll('.menu-item:not([disabled])')));
    if (!items.length) return;
    const i = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    let n = -1;
    if (e.key === 'ArrowDown') n = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') n = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = items.length - 1;
    else if (e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (n >= 0) {
      e.preventDefault();
      items[n].focus();
    }
  };

  return html`<${Portal}>
    <div class="menu-popover" id=${id} ref=${panelRef} tabindex="-1" onKeyDown=${onKeyDown}
      style=${{ top: `${pos.top}px`, left: `${pos.left}px` }}>${children}</div>
  </${Portal}>`;
}

export default Menu;
