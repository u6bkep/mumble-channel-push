// @ts-check
/**
 * AclRuleEditor (spec C.23, B.5): edit one ACL rule — target, where it applies, and its
 * permission masks.
 *
 *   <AclRuleEditor rule=${r} onChange=${(r) => ...} isRoot=${cid === 0} sid=${sid}
 *     userNames=${names} groupSuggestions=${['all', 'auth', ...]}
 *     UserPicker=${Comp}                 {sid, value, onPick(uid, name), label} (page-provided)
 *     readOnly? inherited? source="Root"? onCopyHere?   inherited rules: read-only + "Copy here"
 *     isPassword? passwordHref?          channel-password convention hint (B.5)
 *     onNavigate?                        (href) => void: follow the hint's link this way
 *                                        (inside a modal Sheet: close it, then navigate
 *                                        from onAfterClose); default a plain router link
 *     error?                             server-side validation message for this rule
 *     actions=${vnode}?                  ↑ ↓ Duplicate Delete (the page decides where they go) />
 *
 * Group targets are stored raw (`sub,1,2`, `#token`, `$certhash`, `!~in` …). The invert
 * (`!`) and context (`~`) checkboxes are derived from, and rewrite, the raw text's prefix.
 * A draft rule may carry `target: 'group'|'user'` (kept by onChange, stripped by the page
 * before saving) so clearing the group field does not turn it into a user rule.
 * onChange always receives a whole new rule object; the masks are only changed by the
 * PermissionMaskEditor, which never touches unknown bits.
 */
import { html, useRef } from '../../vendor/preact-htm.mjs';
import { PermissionMaskEditor } from './PermissionMaskEditor.js';
import { parseGroup, withGroupFlags, targetLabel } from './AclRuleRow.js';
import { Segmented } from './Segmented.js';
import { Checkbox } from './Checkbox.js';
import { TextInput } from './TextInput.js';
import { Button } from './Button.js';

/** @typedef {import('../lib/types.js').AclRule} AclRule */

let seq = 0;

/**
 * @param {{rule: AclRule, onChange?: (r: AclRule) => void, isRoot?: boolean, sid: number,
 *   userNames?: Object<string,string>, groupSuggestions?: string[], UserPicker?: any,
 *   readOnly?: boolean, inherited?: boolean, source?: string|null, onCopyHere?: () => void,
 *   isPassword?: boolean, passwordHref?: string, onNavigate?: (href: string) => void,
 *   error?: string|null, actions?: any}} props
 */
export function AclRuleEditor({
  rule, onChange = undefined, isRoot = false, sid, userNames = {}, groupSuggestions = [], UserPicker = null,
  readOnly = false, inherited = false, source = null, onCopyHere = undefined, isPassword = false, passwordHref = '',
  onNavigate = undefined, error = null, actions = null,
}) {
  const idRef = useRef('');
  if (!idRef.current) idRef.current = `are${++seq}`;
  const id = idRef.current;
  // Remember the last group text so flipping User -> Group -> User -> Group keeps it.
  const lastGroup = useRef(rule.userid < 0 ? rule.group : 'all');
  if (rule.userid < 0 && rule.group) lastGroup.current = rule.group;
  const lastUser = useRef(rule.userid >= 0 ? rule.userid : -1);
  if (rule.userid >= 0) lastUser.current = rule.userid;

  const ro = readOnly || !onChange;
  /** @param {Partial<AclRule>} patch */
  const set = (patch) => {
    if (!ro && onChange) onChange({ ...rule, ...patch });
  };
  // A draft rule may carry `target` so an empty group field does not flip it to "user".
  const kind = /** @type {any} */ (rule).target || (rule.userid >= 0 ? 'user' : 'group');
  const g = parseGroup(rule.group || '');
  // Target problems are shown inline; the page-level `error` only when it says something else.
  const inlineErr = !ro && ((kind === 'group' && !rule.group.trim()) || (kind === 'user' && rule.userid < 0));

  return html`<div class="acl-editor stack">
    ${inherited
      ? html`<div class="acl-note">
          <p>Inherited from <strong>${source || 'a parent channel'}</strong>. Edit it there, or copy it into this channel.</p>
          ${onCopyHere ? html`<${Button} variant="secondary" onClick=${onCopyHere}>Copy here</${Button}>` : null}
        </div>`
      : null}
    ${isPassword
      ? html`<div class="acl-note acl-note-pw">
          <p><span aria-hidden="true">🔒 </span>This rule is part of the channel password (Mumble's <code>#password</code>
            access-token convention). Change the password from
            ${passwordHref
              ? html`<a href=${passwordHref} onClick=${(/** @type {MouseEvent} */ e) => {
                  if (!onNavigate || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  onNavigate(passwordHref);
                }}>Channel detail</a>`
              : 'Channel detail'}; editing it here also works.</p>
        </div>`
      : null}
    ${error && !inlineErr ? html`<p class="field-error" role="alert"><span aria-hidden="true">⚠ </span>${error}</p>` : null}

    <fieldset class="acl-fieldset" disabled=${ro}>
      <legend class="field-label">Applies to</legend>
      <${Segmented} size="sm" value=${kind} disabled=${ro} aria-label="Target kind"
        options=${[{ value: 'group', label: 'Group' }, { value: 'user', label: 'User' }]}
        onChange=${(v) => {
          if (v === 'group') set(/** @type {any} */ ({ target: 'group', userid: -1, group: lastGroup.current || 'all' }));
          else set(/** @type {any} */ ({ target: 'user', userid: lastUser.current, group: '' }));
        }} />
      ${kind === 'group'
        ? html`<div class="acl-target-group">
            <${TextInput} label="Group" mono value=${rule.group} list=${`${id}-groups`} disabled=${ro}
              autocapitalize="off" autocomplete="off" spellcheck=${false}
              help=${html`Stored as typed. Also accepts <code>#token</code>, <code>$certhash</code> and <code>sub,a,b,c</code>.`}
              error=${!ro && !rule.group.trim() ? 'Enter a group name' : null}
              onChange=${(v) => set({ group: v })} />
            <datalist id=${`${id}-groups`}>
              ${groupSuggestions.map((s) => html`<option key=${s} value=${s} />`)}
            </datalist>
            <div class="row">
              <${Checkbox} label=${html`Invert (<code>!</code>)`} checked=${g.invert} disabled=${ro}
                onChange=${(b) => set({ group: withGroupFlags(rule.group, { invert: b }) })} />
              <${Checkbox} label=${html`Context (<code>~</code>)`} checked=${g.context} disabled=${ro}
                onChange=${(b) => set({ group: withGroupFlags(rule.group, { context: b }) })} />
            </div>
          </div>`
        : html`<div class="acl-target-user stack-sm">
            <span class="field-label">User</span>
            ${rule.userid >= 0
              ? html`<span class="mono">${targetLabel(rule, userNames)}</span>`
              : html`<span class="field-error"><span aria-hidden="true">⚠ </span>Pick a registered user</span>`}
            ${!ro && UserPicker
              ? html`<${UserPicker} sid=${sid} value=${rule.userid} label=${rule.userid >= 0 ? 'Change user…' : 'Choose user…'}
                  onPick=${(uid) => set({ userid: uid, group: '' })} />`
              : null}
          </div>`}
    </fieldset>

    <fieldset class="acl-fieldset" disabled=${ro}>
      <legend class="field-label">Applies</legend>
      <div class="row">
        <${Checkbox} label="This channel" checked=${rule.apply_here} disabled=${ro} onChange=${(b) => set({ apply_here: b })} />
        <${Checkbox} label="Sub-channels" checked=${rule.apply_subs} disabled=${ro} onChange=${(b) => set({ apply_subs: b })} />
      </div>
      ${!rule.apply_here && !rule.apply_subs
        ? html`<p class="acl-warn small"><span aria-hidden="true">⚠ </span>This rule applies nowhere.</p>`
        : null}
    </fieldset>

    <fieldset class="acl-fieldset">
      <legend class="field-label">Permissions</legend>
      <${PermissionMaskEditor} allow=${rule.allow} deny=${rule.deny} isRoot=${isRoot} readOnly=${ro} idPrefix=${`${id}-p`}
        onChange=${(allow, deny) => set({ allow, deny })} />
    </fieldset>

    ${actions ? html`<div class="acl-editor-actions row">${actions}</div>` : null}
  </div>`;
}

export default AclRuleEditor;
