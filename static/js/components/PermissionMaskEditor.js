// @ts-check
/**
 * PermissionMaskEditor (spec C.8, B.5): one ACL rule's allow/deny masks as a list of
 * three-state rows (— not set, Allow, Deny).
 *
 *   <PermissionMaskEditor allow=${n} deny=${n} isRoot=${cid === 0}
 *     onChange=${(allow, deny) => ...} readOnly? idPrefix? />
 *
 * - Rows come from perms.js visiblePerms(): root-only bits (Kick, Ban, Register…) are listed
 *   on the root channel, or anywhere when already set in either mask.
 * - A bit set in BOTH masks shows a fourth, display-only "Both" state with a warning. The
 *   value is left exactly as loaded until the user picks one of the three real states.
 * - Unknown bits (outside perms.js KNOWN_MASK) are never touched by any control, bulk
 *   actions included, and are listed as "Other bits: 0x…". Note that murmur 1.5's setACL
 *   masks with ChanACL::All (= KNOWN_MASK), so the server itself drops them on save.
 * - Bulk actions (Allow all / Deny all / Clear) act on the visible known bits only.
 *
 * Every change calls onChange(allow, deny) with the whole new masks. Bit arithmetic stays
 * in signed 32-bit (JS bitwise ops), which matches the backend's i32 masks.
 *
 * Layout: a label + segmented control per row; acl.css turns the list into a two-column
 * grid where there is room. The selected state is inverted and bold (monochrome safe).
 */
import { html, useRef } from '../../vendor/preact-htm.mjs';
import { visiblePerms, unknownBits, hexMask, KNOWN_MASK } from '../lib/perms.js';
import { cx } from './Button.js';

/** @typedef {'none'|'allow'|'deny'|'both'} BitState */

/** @param {number} allow @param {number} deny @param {number} bit @returns {BitState} */
export function bitState(allow, deny, bit) {
  const a = (allow & bit) !== 0;
  const d = (deny & bit) !== 0;
  return a && d ? 'both' : a ? 'allow' : d ? 'deny' : 'none';
}

/**
 * New masks with `bit` set to `state` (unknown and other bits untouched).
 * @param {number} allow @param {number} deny @param {number} bit @param {'none'|'allow'|'deny'} state
 * @returns {[number, number]}
 */
export function setBit(allow, deny, bit, state) {
  let a = allow & ~bit;
  let d = deny & ~bit;
  if (state === 'allow') a |= bit;
  if (state === 'deny') d |= bit;
  return [a, d];
}

const STATES = /** @type {const} */ ([
  { value: 'none', label: '—', title: 'Not set' },
  { value: 'allow', label: 'Allow', title: 'Allow' },
  { value: 'deny', label: 'Deny', title: 'Deny' },
]);

let seq = 0;

/**
 * @param {{allow: number, deny: number, isRoot?: boolean, readOnly?: boolean,
 *   onChange?: (allow: number, deny: number) => void, idPrefix?: string}} props
 */
export function PermissionMaskEditor({ allow, deny, isRoot = false, readOnly = false, onChange = undefined, idPrefix = '' }) {
  const seqRef = useRef('');
  if (!seqRef.current) seqRef.current = `pme${++seq}`;
  const prefix = idPrefix || seqRef.current;
  const rows = visiblePerms(isRoot, allow, deny);
  const visibleMask = rows.reduce((m, p) => m | p.bit, 0);
  const otherAllow = unknownBits(allow);
  const otherDeny = unknownBits(deny);
  const both = rows.filter((p) => bitState(allow, deny, p.bit) === 'both');

  /** @param {number} bit @param {'none'|'allow'|'deny'} state */
  const pick = (bit, state) => {
    if (readOnly || !onChange) return;
    const [a, d] = setBit(allow, deny, bit, state);
    onChange(a, d);
  };
  /** @param {'allow'|'deny'|'none'} state */
  const bulk = (state) => {
    if (readOnly || !onChange) return;
    const m = visibleMask & KNOWN_MASK;
    let a = allow & ~m;
    let d = deny & ~m;
    if (state === 'allow') a |= m;
    if (state === 'deny') d |= m;
    onChange(a, d);
  };

  return html`<div class=${cx('pme', readOnly && 'is-readonly')}>
    ${readOnly
      ? null
      : html`<div class="pme-bulk" role="group" aria-label="Bulk actions">
          <button type="button" class="btn btn-secondary btn-sm" onClick=${() => bulk('allow')}>Allow all</button>
          <button type="button" class="btn btn-secondary btn-sm" onClick=${() => bulk('deny')}>Deny all</button>
          <button type="button" class="btn btn-secondary btn-sm" onClick=${() => bulk('none')}>Clear</button>
        </div>`}
    ${both.length
      ? html`<p class="acl-warn" role="note"><span aria-hidden="true">⚠ </span>
          ${both.map((p) => p.label).join(', ')} ${both.length === 1 ? 'is' : 'are'} both allowed and denied.
          Murmur applies deny. Pick a state to resolve it; until then the loaded value is kept.</p>`
      : null}
    <ul class="pme-list">
      ${rows.map((p) => {
        const st = bitState(allow, deny, p.bit);
        const name = `${prefix}-${p.bit}`;
        const labelId = `${name}-label`;
        return html`<li key=${p.bit} class=${cx('pme-row', `is-${st}`)}>
          <span class="pme-label" id=${labelId}>${p.label}${p.rootOnly
            ? html`<span class="pme-root" title="Only meaningful on the root channel"> (root)</span>`
            : null}</span>
          <div class="segmented segmented-sm pme-seg" role="radiogroup" aria-labelledby=${labelId}>
            ${STATES.map((s) => html`<label key=${s.value} class=${cx('seg', st === s.value && 'is-selected', readOnly && 'is-disabled')}>
              <input type="radio" class="seg-input" name=${name} value=${s.value} checked=${st === s.value}
                disabled=${readOnly} onChange=${() => pick(p.bit, s.value)} />
              <span class="seg-label" title=${s.title}>${s.label}</span>
            </label>`)}
            ${st === 'both'
              ? html`<label class="seg is-selected is-both">
                  <input type="radio" class="seg-input" name=${name} value="both" checked disabled />
                  <span class="seg-label" title="Both allowed and denied (as loaded)">⚠ Both</span>
                </label>`
              : null}
          </div>
        </li>`;
      })}
    </ul>
    ${otherAllow || otherDeny
      ? html`<p class="pme-other small" title="Sent back unchanged by this editor. Murmur 1.5 masks rules to the bits it knows on save, so it drops them.">Other bits (unknown, sent back unchanged; murmur drops them on save): ${otherAllow ? html`allow <code>${hexMask(otherAllow)}</code>` : null}${otherAllow && otherDeny
          ? ', '
          : ''}${otherDeny ? html`deny <code>${hexMask(otherDeny)}</code>` : null}</p>`
      : null}
  </div>`;
}

export default PermissionMaskEditor;
