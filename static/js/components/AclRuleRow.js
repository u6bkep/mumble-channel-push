// @ts-check
/**
 * AclRuleRow (spec C.23, B.5): one ACL rule as a compact summary row, plus the rule
 * helpers the ACL page and AclRuleEditor share.
 *
 *   <AclRuleRow rule=${r} userNames=${names} selected? onSelect=${fn}
 *     inherited? source="Root"? dimmed? isPassword? error? warn?
 *     drag=${{onDragStart, onDragOver, onDrop, onDragEnd}}? actions=${vnode}? />
 *
 * Summary notation (B.5): target (`@group`, `@~in`, `@!auth`, `#token`, `$hash`,
 * `user:name`), then H (applies here) and S (applies to sub-channels), then `+Perm` for each
 * allowed bit and `−Perm` for each denied bit, truncated with "+N more".
 *
 * `rule` is an AclRule-shaped object ({apply_here, apply_subs, userid, group, allow, deny});
 * a group rule has userid -1, a user rule has group "".
 */
import { html } from '../../vendor/preact-htm.mjs';
import { permsIn, unknownBits, PERM, CHANNEL_PASSWORD_MASK } from '../lib/perms.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/types.js').AclRule} AclRule */

// ---------------------------------------------------------------- group target syntax

/**
 * Split a raw group string into its `!` (invert) / `~` (context) prefix flags and the rest.
 * Murmur accepts these prefixes in any order before the name; the raw text is what is
 * stored, the flags are derived from it.
 * @param {string} raw
 */
export function parseGroup(raw) {
  const m = /^[!~]*/.exec(raw);
  const pre = m ? m[0] : '';
  return { invert: pre.includes('!'), context: pre.includes('~'), base: raw.slice(pre.length) };
}

/**
 * Rebuild the raw text with the given flags, keeping the rest verbatim.
 * @param {string} raw @param {{invert?: boolean, context?: boolean}} flags
 */
export function withGroupFlags(raw, flags) {
  const p = parseGroup(raw);
  const invert = flags.invert ?? p.invert;
  const context = flags.context ?? p.context;
  return `${invert ? '!' : ''}${context ? '~' : ''}${p.base}`;
}

/** Built-in group names offered by the target picker (B.5). */
export const BUILTIN_GROUPS = Object.freeze(['all', 'auth', 'in', 'out', 'sub']);

/**
 * Display label for a rule's target.
 * @param {{userid: number, group: string, target?: string}} rule
 * @param {Object<string, string>} [userNames]
 */
export function targetLabel(rule, userNames = {}) {
  if (rule.userid >= 0) return `user:${userNames[String(rule.userid)] ?? `#${rule.userid}`}`;
  if (/** @type {any} */ (rule).target === 'user') return 'user:?'; // draft rule, no user picked yet
  const g = rule.group || '';
  const { base } = parseGroup(g);
  if (base.startsWith('#') || base.startsWith('$')) return g; // access token / cert hash
  return `@${g}`;
}

// ---------------------------------------------------------------- password convention

const PW_MASKS = [CHANNEL_PASSWORD_MASK, CHANNEL_PASSWORD_MASK | PERM.TRAVERSE];
const isPwMask = (/** @type {number} */ m) => PW_MASKS.includes(m);

/**
 * Channel-password convention flags for a list of OWN rules, matching the backend
 * (src/api/channels.rs password_flags): a `#token` entry applying here that allows 0x38C
 * (or 0x38E, Mumble 1.6) and denies nothing; the `@all` entry denying the same is flagged
 * only when such a token entry exists.
 * @param {AclRule[]} rules
 * @returns {boolean[]}
 */
export function passwordFlags(rules) {
  const isTok = (/** @type {AclRule} */ a) => a.userid < 0 && a.group.startsWith('#') && a.apply_here && a.deny === 0 && isPwMask(a.allow);
  const isAll = (/** @type {AclRule} */ a) => a.userid < 0 && a.group === 'all' && a.apply_here && a.allow === 0 && isPwMask(a.deny);
  const hasTok = rules.some(isTok);
  return rules.map((a) => isTok(a) || (hasTok && isAll(a)));
}

// ---------------------------------------------------------------- summary

/**
 * Permission tokens for the summary: +Perm for allow, −Perm for deny, ±Perm for both.
 * @param {number} allow @param {number} deny
 */
export function permTokens(allow, deny) {
  /** @type {{text: string, kind: 'allow'|'deny'|'both'}[]} */
  const out = [];
  for (const p of permsIn(allow | deny)) {
    const a = (allow & p.bit) !== 0;
    const d = (deny & p.bit) !== 0;
    out.push(a && d ? { text: `±${p.label}`, kind: 'both' } : a ? { text: `+${p.label}`, kind: 'allow' } : { text: `−${p.label}`, kind: 'deny' });
  }
  const ua = unknownBits(allow);
  const ud = unknownBits(deny);
  if (ua) out.push({ text: `+0x${ua.toString(16)}`, kind: 'allow' });
  if (ud) out.push({ text: `−0x${ud.toString(16)}`, kind: 'deny' });
  return out;
}

const MAX_TOKENS = 4;

/**
 * @param {{rule: AclRule, userNames?: Object<string,string>, selected?: boolean,
 *   onSelect?: () => void, inherited?: boolean, source?: string|null, dimmed?: boolean,
 *   isPassword?: boolean, error?: string|null, drag?: any, actions?: any, label?: string}} props
 */
export function AclRuleRow({
  rule, userNames = {}, selected = false, onSelect = undefined, inherited = false, source = null, dimmed = false,
  isPassword = false, error = null, drag = null, actions = null,
}) {
  const toks = permTokens(rule.allow, rule.deny);
  const shown = toks.slice(0, MAX_TOKENS);
  const more = toks.length - shown.length;
  const nowhere = !rule.apply_here && !rule.apply_subs;
  const target = targetLabel(rule, userNames);
  const desc = `${target}, ${rule.apply_here ? 'applies here' : 'not here'}, ${rule.apply_subs ? 'applies to sub-channels' : 'not sub-channels'}`;

  return html`<li class=${cx('acl-rule', inherited && 'is-inherited', dimmed && 'is-dimmed', selected && 'is-selected', error && 'has-error')}
    ...${drag || {}}>
    <button type="button" class="acl-rule-main" aria-pressed=${onSelect ? String(!!selected) : undefined}
      aria-label=${`${desc}${isPassword ? ', channel password' : ''}${inherited ? ', inherited' : ''}; ${toks.length ? toks.map((t) => t.text).join(', ') : 'no permissions'}${nowhere ? '; applies nowhere' : ''}${error ? `; error: ${error}` : ''}`}
      onClick=${onSelect}>
      <span class="acl-rule-line">
        ${drag ? html`<span class="acl-grip" aria-hidden="true" title="Drag to reorder">⋮⋮</span>` : null}
        <span class="acl-target mono">${target}</span>
        <span class="acl-flags" aria-hidden="true">
          <span class=${cx('acl-flag', !rule.apply_here && 'is-off')} title="Applies to this channel">H</span>
          <span class=${cx('acl-flag', !rule.apply_subs && 'is-off')} title="Applies to sub-channels">S</span>
        </span>
        ${isPassword ? html`<span class="badge badge-warn acl-pw" title="Channel password convention: edit it from Channel detail">🔒 password</span>` : null}
        ${inherited ? html`<span class="acl-source small muted">${source || 'inherited'}</span>` : null}
      </span>
      <span class="acl-perms">
        ${shown.length === 0 ? html`<span class="muted small">no permissions</span>` : null}
        ${shown.map((t) => html`<span class=${`acl-tok acl-tok-${t.kind}`}>${t.text}</span>`)}
        ${more > 0 ? html`<span class="acl-tok acl-tok-more">+${more} more</span>` : null}
      </span>
      ${nowhere ? html`<span class="acl-warn-inline small"><span aria-hidden="true">⚠ </span>This rule applies nowhere</span>` : null}
      ${error ? html`<span class="field-error small"><span aria-hidden="true">⚠ </span>${error}</span>` : null}
    </button>
    ${actions ? html`<span class="acl-rule-actions">${actions}</span>` : null}
  </li>`;
}

export default AclRuleRow;
