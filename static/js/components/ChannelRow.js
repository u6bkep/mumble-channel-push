// @ts-check
/**
 * ChannelRow (spec C.4): one channel line in ChannelTree.
 *
 *   <ChannelRow channel=${liveChannel} depth=${n}
 *     density="compact"|"comfortable"   compact = the legacy viewer's bold name only (Home)
 *     userCount=${n}                      users in the whole subtree; shown "(n)" in comfortable rows
 *     collapsible=${bool} collapsed=${bool} onToggle=${(cid) => ...}   ▾/▸ chevron (aria-expanded)
 *     onTap=${(channel) => ...}?          the name area becomes a button (viewer: toggle; picker: pick)
 *     tapExpands=${bool}?                 onTap toggles collapse (adds aria-expanded to the name button)
 *     onMenu=${(channel) => ...}?         ⋯ button at the end of the row. ChannelTree passes it only
 *                                         when its caller passed onChannel, i.e. admins (C.4)
 *     isDefault=${bool}                   ⌂ badge (server.default_channel)
 *     query="lob"?  selected=${bool}?  disabled=${bool}?  dropProps=${{onDragOver, onDrop, ...}}? />
 *
 * Badges (B.2): ⛓ linked (channel_linked.svg), ⌂ default channel, ⏱ temporary, ℹ has
 * description. Each has a text alternative, so monochrome never depends on colour. There is
 * deliberately no password badge (B.2).
 */
import { html } from '../../vendor/preact-htm.mjs';
import { Highlight } from './UserRow.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */

const LINK_ICON = new URL('../../icons/channel_linked.svg', import.meta.url).href;

/** @param {{channel: LiveChannel, isDefault: boolean}} p */
export function ChannelBadges({ channel, isDefault }) {
  const out = [];
  if (channel.links && channel.links.length > 0) {
    const t = `Linked to ${channel.links.length} channel${channel.links.length === 1 ? '' : 's'}`;
    out.push(html`<img key="l" class="icon channel-badge-icon" src=${LINK_ICON} alt=${t} title=${t} width="16" height="16" />`);
  }
  if (isDefault) out.push(html`<span key="d" class="channel-badge" title="Default channel"><span aria-hidden="true">⌂</span><span class="sr-only">Default channel</span></span>`);
  if (channel.temporary) out.push(html`<span key="t" class="channel-badge" title="Temporary channel"><span aria-hidden="true">⏱</span><span class="sr-only">Temporary</span></span>`);
  if (channel.has_description) out.push(html`<span key="i" class="channel-badge" title="Has a description"><span aria-hidden="true">ℹ</span><span class="sr-only">Has a description</span></span>`);
  return out.length ? html`<span class="channel-badges">${out}</span>` : null;
}

/**
 * @param {{channel: LiveChannel, depth?: number, density?: 'compact'|'comfortable', userCount?: number,
 *   collapsible?: boolean, collapsed?: boolean, onToggle?: (cid: number) => void,
 *   onTap?: (c: LiveChannel) => void, onMenu?: (c: LiveChannel) => void, isDefault?: boolean,
 *   query?: string, selected?: boolean, disabled?: boolean, dropProps?: any, tapExpands?: boolean}} props
 */
export function ChannelRow({
  channel, depth = 0, density = 'comfortable', userCount = 0, collapsible = false, collapsed = false,
  onToggle, onTap, onMenu, isDefault = false, query = '', selected = false, disabled = false, dropProps = null,
  tapExpands = false,
}) {
  const style = depth ? { '--depth': String(depth) } : undefined;
  const name = html`<span class="channel-name"><${Highlight} text=${channel.name} query=${query} /></span>`;

  if (density === 'compact') {
    return html`<div class="channel-row is-compact" style=${style} ...${dropProps}>${name}</div>`;
  }

  const label = html`${name}${userCount > 0
      ? html`<span class="channel-count" title=${`${userCount} user${userCount === 1 ? '' : 's'} in this channel and below`}>(${userCount})</span>`
      : null}<${ChannelBadges} channel=${channel} isDefault=${isDefault} />`;

  return html`<div class=${cx('channel-row', selected && 'is-selected', disabled && 'is-disabled')} style=${style} ...${dropProps}>
    ${collapsible
      ? html`<button type="button" class="channel-toggle" aria-expanded=${collapsed ? 'false' : 'true'}
          aria-label=${`${collapsed ? 'Expand' : 'Collapse'} ${channel.name}`} title=${collapsed ? 'Expand' : 'Collapse'}
          onClick=${() => onToggle && onToggle(channel.id)}><span aria-hidden="true">${collapsed ? '▸' : '▾'}</span></button>`
      : html`<span class="channel-toggle is-spacer" aria-hidden="true"></span>`}
    ${onTap
      ? html`<button type="button" class="channel-main" disabled=${disabled} aria-current=${selected ? 'true' : undefined}
          aria-expanded=${tapExpands && collapsible ? (collapsed ? 'false' : 'true') : undefined}
          onClick=${() => onTap(channel)}>${label}</button>`
      : html`<span class="channel-main">${label}</span>`}
    ${onMenu
      ? html`<button type="button" class="btn btn-ghost btn-icon-only btn-sm channel-menu"
          aria-label=${`Channel actions for ${channel.name}`} title="Channel actions"
          onClick=${() => onMenu(channel)}>⋯</button>`
      : null}
  </div>`;
}

export default ChannelRow;
