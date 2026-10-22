// @ts-check
/**
 * GroupEditor (spec C.23, B.5 "Groups tab"): one channel group.
 *
 *   <GroupEditor sid=${sid} name="admins"
 *     group=${ownDraftGroup|null}        this channel's own definition (editable), or null
 *     source=${docEntry|null}            the group as loaded (AclGroupEntry): members as murmur
 *                                        computed them; inherited=true when only a parent defines it
 *     userNames=${{uid: name}} UserPicker=${Comp}   {sid, onPick(uid, name), exclude: Set, label}
 *     onChange=${(g) => ...} onDelete=${() => ...} onOverride=${() => ...}
 *     stale=${bool}                      the document has unsaved edits (members are stale) />
 *
 * Member lists (murmur getACL semantics: members = parent's members + add − remove):
 *   - Members added here: `add`, each removable; "+ Add member" picks a registered user.
 *   - Inherited members: the parent's members as far as the document shows them
 *     (members − add) minus the current add/remove. Each has "Exclude" (adds to `remove`).
 *   - Excluded: `remove`, each with "Un-exclude". A loaded `remove` entry may or may not be
 *     a parent member (murmur keeps any uid there), so an un-excluded uid is not listed as
 *     inherited; it is named in a note instead ("member here only if the parent group has
 *     them", known after saving).
 *   - Effective members: read-only, as murmur computed them at load time (corrected for a
 *     non-inheriting own group, where getACL still counts the parent's members).
 * Limits of a single getACL document: a parent member who is also in `add` cannot be told
 * apart from a plain addition, so removing them from `add` does not move them to
 * "Inherited members" until after saving; and a parent definition that is not inheritable
 * is still counted by murmur in `members`.
 * Temporary memberships added by clients are not visible through Ice and are not shown;
 * setACL keeps them.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { Switch } from './Switch.js';
import { Button } from './Button.js';
import { Chip } from './Chip.js';
import { Badge } from './Badge.js';

/** @typedef {import('../lib/types.js').AclGroup} AclGroup */
/** @typedef {import('../lib/types.js').AclGroupEntry} AclGroupEntry */

/** @param {Iterable<number>} xs */
const sorted = (xs) => [...new Set(xs)].sort((a, b) => a - b);

/**
 * The parent's members as far as the loaded entry tells (see header).
 * @param {AclGroupEntry|null} source
 */
export function parentMembers(source) {
  if (!source) return [];
  if (source.inherited) return sorted(source.members);
  const add = new Set(source.add);
  return sorted(source.members.filter((u) => !add.has(u)));
}

/**
 * @param {{sid: number, name: string, group: AclGroup|null, source: AclGroupEntry|null,
 *   userNames?: Object<string,string>, UserPicker?: any, onChange?: (g: AclGroup) => void,
 *   onDelete?: () => void, onOverride?: () => void, stale?: boolean}} props
 */
export function GroupEditor({
  sid, name, group, source, userNames = {}, UserPicker = null, onChange = undefined, onDelete = undefined,
  onOverride = undefined, stale = false,
}) {
  /** @param {number} uid */
  const who = (uid) => userNames[String(uid)] ?? `#${uid}`;
  /** @param {number[]} uids */
  const byName = (uids) => [...uids].sort((a, b) => who(a).localeCompare(who(b)) || a - b);
  // murmur's getACL adds the parent's members even when this definition does not inherit
  // (MumbleServerIce.cpp impl_Server_getACL ignores bInherit), but real membership stops
  // there: for a non-inheriting own group the effective members are add − remove.
  const noInherit = !!source && !source.inherited && !source.inherit;
  const effectiveIds = !source ? [] : noInherit ? source.add.filter((u) => !source.remove.includes(u)) : source.members;
  const effective = byName(effectiveIds);

  const effectiveBlock = html`<section class="grp-section">
    <h3 class="grp-h">Effective members${source ? ` (${effective.length})` : ''}</h3>
    ${!source
      ? html`<p class="muted small">Shown after the group is saved.</p>`
      : effective.length
        ? html`<ul class="grp-members">${effective.map((u) => html`<li key=${u}><${Chip}>${who(u)}</${Chip}></li>`)}</ul>`
        : html`<p class="muted small">Nobody.</p>`}
    ${source && stale ? html`<p class="small muted">Effective members update after saving.</p>` : null}
  </section>`;

  // ------------------------------------------------ inherited-only (read-only)
  if (!group) {
    return html`<div class="grp-editor stack">
      <div class="acl-note">
        <p>Inherited from a parent channel. Override it here to add or exclude members for this channel
          and its sub-channels.</p>
        ${onOverride ? html`<${Button} variant="secondary" onClick=${onOverride}>Override here</${Button}>` : null}
      </div>
      ${effectiveBlock}
    </div>`;
  }

  // ------------------------------------------------ own definition
  /** @param {Partial<AclGroup>} patch */
  const set = (patch) => onChange && onChange({ ...group, ...patch });
  const addSet = new Set(group.add);
  const removeSet = new Set(group.remove);
  const inheritedList = byName(parentMembers(source).filter((u) => !addSet.has(u) && !removeSet.has(u)));
  // Loaded exclusions taken back: whether they are parent members is unknown until saved.
  const unexcluded = source && !source.inherited
    ? byName(source.remove.filter((u) => !addSet.has(u) && !removeSet.has(u)))
    : [];

  return html`<div class="grp-editor stack">
    <div class="grp-name-row row">
      <span class="field-label">Name</span>
      <span class="mono grp-name">${name}</span>
      ${source && source.inherited ? html`<${Badge} kind="accent">overrides parent</${Badge}>` : null}
      ${!source ? html`<${Badge} kind="accent">new</${Badge}>` : null}
    </div>

    <div class="stack-sm">
      <${Switch} label="Inherit members from parent group" checked=${group.inherit} onChange=${(b) => set({ inherit: b })} />
      <${Switch} label="Sub-channels may inherit this group" checked=${group.inheritable} onChange=${(b) => set({ inheritable: b })} />
    </div>

    <section class="grp-section">
      <h3 class="grp-h">Members added here (${group.add.length})</h3>
      ${group.add.length
        ? html`<ul class="grp-members">${byName(group.add).map((u) => html`<li key=${u}>
            <${Chip} onRemove=${() => set({ add: group.add.filter((x) => x !== u) })} removeLabel=${`Remove ${who(u)}`}>${who(u)}</${Chip}>
          </li>`)}</ul>`
        : html`<p class="muted small">None.</p>`}
      ${UserPicker
        ? html`<${UserPicker} sid=${sid} label="+ Add member" exclude=${addSet}
            onPick=${(uid) => set({ add: sorted([...group.add, uid]), remove: group.remove.filter((x) => x !== uid) })} />`
        : null}
    </section>

    <section class=${`grp-section ${group.inherit ? '' : 'is-dimmed'}`}>
      <h3 class="grp-h">Inherited members (${inheritedList.length})</h3>
      ${!group.inherit
        ? html`<p class="small acl-warn"><span aria-hidden="true">⚠ </span>Inheriting is off, so the parent's members do not apply here.</p>`
        : null}
      ${inheritedList.length
        ? html`<ul class="grp-list">${inheritedList.map((u) => html`<li key=${u} class="grp-li">
            <span class="grow">${who(u)}</span>
            <${Button} size="sm" variant="ghost" onClick=${() => set({ remove: sorted([...group.remove, u]) })}
              aria-label=${`Exclude ${who(u)}`}>Exclude</${Button}>
          </li>`)}</ul>`
        : html`<p class="muted small">${source ? 'None.' : 'Known after saving.'}</p>`}
      ${unexcluded.length
        ? html`<p class="small muted">No longer excluded: ${unexcluded.map(who).join(', ')}. Each is a member here
            only if the parent group has them (shown after saving).</p>`
        : null}
    </section>

    <section class="grp-section">
      <h3 class="grp-h">Excluded (${group.remove.length})</h3>
      ${group.remove.length
        ? html`<ul class="grp-list">${byName(group.remove).map((u) => html`<li key=${u} class="grp-li">
            <span class="grow"><s>${who(u)}</s></span>
            <${Button} size="sm" variant="ghost" onClick=${() => set({ remove: group.remove.filter((x) => x !== u) })}
              aria-label=${`Un-exclude ${who(u)}`}>Un-exclude</${Button}>
          </li>`)}</ul>`
        : html`<p class="muted small">None.</p>`}
    </section>

    ${effectiveBlock}

    ${onDelete
      ? html`<section class="grp-section">
          <${Button} variant="danger" onClick=${onDelete}>Delete group</${Button}>
          <p class="small muted">If a parent defines this group, the inherited definition will apply again.</p>
        </section>`
      : null}
  </div>`;
}

export default GroupEditor;
