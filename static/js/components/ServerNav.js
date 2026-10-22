// @ts-check
/**
 * ServerNav (spec C.2): per-server navigation. AppShell places it as bottom
 * tabs on phone (< 1024px) and as a left rail on desktop; the markup is the same.
 *
 *   <ServerNav sid=${1} active="live"|"users"|"bans"|"log"|"config"|"certificate"
 *              admin=${bool} serverActions=${[{label: 'Restart…', onSelect}, {label: 'Delete…', danger: true, onSelect}]} />
 *
 * Tabs: Live, Users, Bans, Log, More. More is a Menu with Config, Certificate
 * and then `serverActions` (Menu items, owned by F5). Viewers (admin=false)
 * see only Live. Tabs are plain <a href="/s/:sid/<tab>"> links; the router is
 * expected to intercept same-origin link clicks.
 */
import { html } from '../../vendor/preact-htm.mjs';
import { Menu } from './Menu.js';
import { cx } from './Button.js';

const TABS = [
  { key: 'live', label: 'Live', glyph: '◉' },
  { key: 'users', label: 'Users', glyph: '☰' },
  { key: 'bans', label: 'Bans', glyph: '⊘' },
  { key: 'log', label: 'Log', glyph: '≡' },
];

export function ServerNav({ sid, active = 'live', admin = false, serverActions = [] }) {
  const tabs = admin ? TABS : TABS.slice(0, 1);
  const moreActive = active === 'config' || active === 'certificate';
  const moreItems = [
    { label: 'Config', href: `/s/${sid}/config`, checked: active === 'config' },
    { label: 'Certificate', href: `/s/${sid}/certificate`, checked: active === 'certificate' },
    ...(serverActions.length ? [{ separator: true }, ...serverActions] : []),
  ];
  return html`<nav class="server-nav" aria-label="Server">
    <ul class="server-nav-list">
      ${tabs.map(
        (t) => html`<li key=${t.key}>
          <a class=${cx('server-nav-tab', active === t.key && 'is-active')} href=${`/s/${sid}/${t.key}`}
            aria-current=${active === t.key ? 'page' : undefined}>
            <span class="server-nav-glyph" aria-hidden="true">${t.glyph}</span>
            <span class="server-nav-label">${t.label}</span>
          </a>
        </li>`,
      )}
      ${admin
        ? html`<li key="more">
            <${Menu} label="More" items=${moreItems} align="start"
              triggerClass=${cx('server-nav-tab', moreActive && 'is-active')}
              triggerProps=${moreActive ? { 'aria-current': 'page' } : {}}
              trigger=${html`<span class="server-nav-glyph" aria-hidden="true">⋯</span><span class="server-nav-label">More</span>`} />
          </li>`
        : null}
    </ul>
  </nav>`;
}

export default ServerNav;
