// @ts-check
/**
 * StatusIcons (spec C.6): a connected user's state as 16px Mumble theme icons.
 *
 *   <StatusIcons user=${liveUser} />                  every icon that applies (Live tree)
 *   <StatusIcons user=${liveUser} identity=${false} /> state icons only (Home: legacy look)
 *
 * Order (C.6, B.2): self-mute, server-mute, self-deaf, server-deaf (the legacy viewer's four,
 * in its order), then priority speaker, suppressed, recording, then the identity badges
 * registered and has-comment. Each is an <img class="icon user-icon"> with alt and title
 * text; the first four use the legacy viewer's exact strings ("Self-Muted", ...).
 *
 * Like the legacy viewer, a self-deafened user shows both self-mute and self-deaf (Mumble
 * sets both flags). `has_comment` is an admin-only field (D.2), so viewers never see it.
 *
 * userStatuses(user, {identity}) returns the same list as data ({key, src, label, text}),
 * for UserSheet's labelled list.
 */
import { html } from '../../vendor/preact-htm.mjs';

/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

/** @param {string} name */
const icon = (name) => new URL(`../../icons/${name}.svg`, import.meta.url).href;

/**
 * key: field test; label: alt/title (legacy strings for the first four); text: sentence-case
 * label for lists.
 * @type {{key: string, test: (u: LiveUser) => boolean, src: string, label: string, text: string, identity?: boolean}[]}
 */
const STATUSES = [
  { key: 'self_mute', test: (u) => !!u.self_mute, src: icon('muted_self'), label: 'Self-Muted', text: 'Self-muted' },
  { key: 'mute', test: (u) => !!u.mute, src: icon('muted_server'), label: 'Server-Muted', text: 'Server-muted' },
  { key: 'self_deaf', test: (u) => !!u.self_deaf, src: icon('deafened_self'), label: 'Self-Deafened', text: 'Self-deafened' },
  { key: 'deaf', test: (u) => !!u.deaf, src: icon('deafened_server'), label: 'Server-Deafened', text: 'Server-deafened' },
  { key: 'priority_speaker', test: (u) => !!u.priority_speaker, src: icon('priority_speaker'), label: 'Priority Speaker', text: 'Priority speaker' },
  { key: 'suppress', test: (u) => !!u.suppress, src: icon('muted_suppressed'), label: 'Suppressed', text: 'Suppressed (no speak permission here)' },
  { key: 'recording', test: (u) => !!u.recording, src: icon('media-record'), label: 'Recording', text: 'Recording' },
  { key: 'registered', test: (u) => u.userid >= 0, src: icon('authenticated'), label: 'Registered', text: 'Registered', identity: true },
  { key: 'has_comment', test: (u) => !!u.has_comment, src: icon('comment'), label: 'Has Comment', text: 'Has a comment', identity: true },
];

/**
 * @param {LiveUser} user
 * @param {{identity?: boolean}} [opts]
 * @returns {{key: string, src: string, label: string, text: string}[]}
 */
export function userStatuses(user, { identity = true } = {}) {
  const out = [];
  for (const s of STATUSES) {
    if ((identity || !s.identity) && s.test(user)) out.push({ key: s.key, src: s.src, label: s.label, text: s.text });
  }
  return out;
}

/** Icon URL by status key (e.g. 'registered'), for other components. @param {string} key */
export function statusIcon(key) {
  const s = STATUSES.find((x) => x.key === key);
  return s ? s.src : '';
}

/** @param {{user: LiveUser, identity?: boolean}} props */
export function StatusIcons({ user, identity = true }) {
  const list = userStatuses(user, { identity });
  if (list.length === 0) return null;
  return html`<span class="status-icons">${list.map(
    (s) => html`<img key=${s.key} class="icon user-icon" data-status=${s.key} src=${s.src} alt=${s.label} title=${s.label} width="16" height="16" />`,
  )}</span>`;
}

export default StatusIcons;
