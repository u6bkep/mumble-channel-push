// @ts-check
/**
 * ChannelSheet (spec B.2 "ChannelSheet, admin"): the channel ⋯ menu. A bottom sheet on
 * phone, a right panel on desktop, or rendered in place with `inline` (desktop inspector).
 *
 *   <ChannelSheet sid=${1} cid=${3} open=${bool} onClose=${fn} inline=${bool}? />
 *
 * Items: Properties… (/s/:sid/channel/:cid), Permissions (ACL)… (/s/:sid/channel/:cid/acl),
 * Add sub-channel… (hidden on temporary channels; POST /channels, then the new channel's
 * page as B.4 "Create" says), Send message to channel… (MessageComposer with "Include
 * sub-channels"), Set as default channel (hidden when it already is; undo toast), and
 * Delete… (hidden for root; the delete flow with its counts lives on the channel page, F6,
 * so this links there).
 *
 * Links in a modal sheet close it first and navigate after the close (Sheet's onAfterClose
 * rule). If the channel is removed while the sheet is open it keeps the last known state,
 * says "<name> was removed" and disables the actions.
 */
import { html, useRef, useState } from '../../vendor/preact-htm.mjs';
import { api } from '../lib/api.js';
import { applyMutation, getSid, useServer } from '../lib/store.js';
import { navigate } from '../lib/router.js';
import { plural } from '../lib/format.js';
import { Sheet } from './Sheet.js';
import { Button, cx } from './Button.js';
import { TextInput } from './TextInput.js';
import { Textarea } from './Textarea.js';
import { NumberInput } from './NumberInput.js';
import { MessageComposer } from './MessageComposer.js';
import { ChannelBadges } from './ChannelRow.js';
import { toast } from './Toast.js';
import { errorText, checkPattern, useNamePatterns } from './UserActions.js';
import { subtreeIds } from './ChannelPicker.js';

/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */

/** Users in the channel itself and in its whole subtree. @param {any} st @param {number} cid */
function occupancy(st, cid) {
  const ids = subtreeIds(st.channels, cid);
  let here = 0;
  let total = 0;
  for (const u of st.users.values()) {
    if (u.channel === cid) here++;
    if (ids.has(u.channel)) total++;
  }
  return { here, total, subs: ids.size - 1 };
}

/**
 * Set the server's default channel, with an undo toast that restores the previous one.
 * @param {number} sid @param {number} cid @param {string} name
 */
async function setDefaultChannel(sid, cid, name) {
  const st = getSid(sid);
  const prev = st ? st.server.default_channel : 0;
  try {
    await api.put(`/servers/${sid}/config/defaultchannel`, { body: { value: String(cid) } });
  } catch (err) {
    toast(`Default channel not changed. ${errorText(err)}`, { kind: 'error' });
    return;
  }
  toast(`${name} is now the default channel`, {
    kind: 'success',
    undo: async () => {
      // 0 is murmur's default, so restore it by resetting the key rather than pinning "0".
      if (prev === 0) await api.del(`/servers/${sid}/config/defaultchannel`);
      else await api.put(`/servers/${sid}/config/defaultchannel`, { body: { value: String(prev) } });
    },
  });
}

/**
 * @param {{sid: number, cid: number, open?: boolean, onClose?: () => void, inline?: boolean}} props
 */
export function ChannelSheet({ sid, cid, open = true, onClose, inline = false }) {
  const st = useServer(sid);
  const live = st ? st.channels.get(cid) : undefined;
  const last = useRef(/** @type {{cid: number|null, ch: LiveChannel|null}} */ ({ cid: null, ch: null }));
  if (last.current.cid !== cid) last.current = { cid, ch: null };
  if (live) last.current.ch = live;
  const ch = live || last.current.ch;
  const [flow, setFlow] = useState(/** @type {null|'add'|'message'} */ (null));
  const [busyDefault, setBusyDefault] = useState(false);
  const pendingHref = useRef(/** @type {string|null} */ (null));

  if (!ch || !(inline || open)) return null;
  const removed = !live;
  const isRoot = ch.parent < 0 || ch.id === 0;
  const isDefault = !!st && st.server.default_channel === ch.id;
  const occ = st && live ? occupancy(st, ch.id) : null;

  /** @param {string} href */
  const go = (href) => {
    if (inline || !onClose) {
      navigate(href);
      return;
    }
    pendingHref.current = href;
    onClose();
  };
  const afterClose = () => {
    const h = pendingHref.current;
    pendingHref.current = null;
    if (h) navigate(h);
  };

  /** @param {{label: string, href?: string, onClick?: () => void, danger?: boolean, hint?: string, disabled?: boolean, busy?: boolean}} it */
  const item = (it) => {
    const content = html`<span class="menu-label">${it.label}</span>${it.hint ? html`<span class="menu-hint">${it.hint}</span>` : null}${it.busy
        ? html`<span class="spinner" aria-hidden="true"></span>`
        : html`<span class="ua-chev" aria-hidden="true">›</span>`}`;
    const cls = cx('menu-item', it.danger && 'is-danger', (it.disabled || it.busy) && 'is-disabled');
    if (it.href && !it.disabled) {
      const href = it.href;
      return html`<li key=${it.label}><a class=${cls} href=${href} onClick=${(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        go(href);
      }}>${content}</a></li>`;
    }
    return html`<li key=${it.label}><button type="button" class=${cls} disabled=${!!(it.disabled || it.busy)}
      aria-busy=${it.busy ? 'true' : undefined} onClick=${it.onClick}>${content}</button></li>`;
  };

  const base = `/s/${sid}/channel/${ch.id}`;
  const makeDefault = async () => {
    setBusyDefault(true);
    await setDefaultChannel(sid, ch.id, ch.name);
    setBusyDefault(false);
  };

  return html`<${Sheet} open=${true} inline=${inline} onClose=${onClose} onAfterClose=${afterClose}
    class="channel-sheet" title=${html`<span class="channel-sheet-title">${ch.name}</span>`}>
    ${removed
      ? html`<p class="banner banner-warn ua-gone" role="status"><span aria-hidden="true">⚠ </span>${ch.name} was removed.</p>`
      : null}
    <p class="cs-facts muted small">
      ${isRoot ? 'Root channel' : html`Channel #${ch.id}`}
      ${occ ? html` · ${plural(occ.here, 'user')} here${occ.subs ? html`, ${occ.total} in ${plural(occ.subs, 'sub-channel')}` : ''}` : ''}
      ${' '}<${ChannelBadges} channel=${ch} isDefault=${isDefault} />
    </p>
    <ul class="menu-list ua-list" aria-label=${`Actions for ${ch.name}`}>
      ${item({ label: 'Properties…', href: base, disabled: removed })}
      ${item({ label: 'Permissions (ACL)…', href: `${base}/acl`, disabled: removed })}
      ${ch.temporary ? null : item({ label: 'Add sub-channel…', onClick: () => setFlow('add'), disabled: removed })}
      ${item({ label: 'Send message to channel…', onClick: () => setFlow('message'), disabled: removed })}
      ${isDefault ? null : item({ label: 'Set as default channel', onClick: makeDefault, disabled: removed, busy: busyDefault })}
      ${isRoot
        ? null
        : html`<li class="menu-sep" role="separator"></li>
          ${item({ label: 'Delete…', href: base, danger: true, disabled: removed, hint: 'on the channel page' })}`}
    </ul>

    <${Sheet} open=${flow === 'add'} onClose=${() => setFlow(null)} onAfterClose=${afterClose} initialFocus="input" title=${`New channel in ${ch.name}`}>
      <${AddChannelForm} sid=${sid} parent=${ch} removed=${removed}
        onCancel=${() => setFlow(null)}
        onCreated=${(newCid) => {
          // B.4 "Create": wait for the store (applyMutation did it), then open the new channel.
          pendingHref.current = `/s/${sid}/channel/${newCid}`;
          setFlow(null);
          if (!inline && onClose) onClose();
        }} />
    </${Sheet}>

    <${Sheet} open=${flow === 'message'} onClose=${() => setFlow(null)} title=${`Message to ${ch.name}`}>
      ${removed ? html`<p class="banner banner-warn ua-gone" role="status">${ch.name} was removed.</p>` : null}
      <${MessageComposer} allowTree label="Message" sendLabel="Send"
        onSend=${async ({ message, tree }) => {
          if (removed) {
            toast(`${ch.name} was removed`, { kind: 'error' });
            throw new Error('removed');
          }
          try {
            await api.post(`/servers/${sid}/channels/${ch.id}/message`, { body: { text: message, tree } });
          } catch (err) {
            toast(`Message not sent. ${errorText(err)}`, { kind: 'error' });
            throw err;
          }
          toast(`Message sent to ${ch.name}${tree ? ' and its sub-channels' : ''}`, { kind: 'success' });
          setFlow(null);
        }} />
    </${Sheet}>
  </${Sheet}>`;
}

/**
 * Add sub-channel (B.2): name checked against the effective `channelname` pattern, with a
 * warning on a sibling of the same name (Ice checks neither), optional description and
 * position.
 * @param {{sid: number, parent: LiveChannel, removed: boolean, onCancel: () => void, onCreated: (cid: number) => void}} p
 */
function AddChannelForm({ sid, parent, removed, onCancel, onCreated }) {
  const st = useServer(sid);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [position, setPosition] = useState(/** @type {number|null} */ (null));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(/** @type {{field: string|null, message: string}|null} */ (null));
  const patterns = useNamePatterns(sid, true);

  const trimmed = name.trim();
  const check = checkPattern(patterns.channelname, trimmed);
  const sibling = !!st && trimmed !== '' && [...st.channels.values()].some((c) => c.parent === parent.id && c.name === trimmed);
  const nameError = err && err.field === 'name' ? err.message : trimmed !== '' && check === 'bad' ? 'Does not match the server’s channel name pattern.' : null;
  const nameHelp = sibling
    ? html`<span class="ua-warn"><span aria-hidden="true">⚠ </span>${parent.name} already has a sub-channel named “${trimmed}”. Mumble allows it, but clients cannot tell them apart.</span>`
    : check === 'unsure'
      ? 'This name may not match the server’s channel name pattern; the server decides.'
      : null;

  const submit = async (e) => {
    e.preventDefault();
    if (saving || removed || trimmed === '' || check === 'bad') return;
    setSaving(true);
    setErr(null);
    try {
      const { data } = await api.post(`/servers/${sid}/channels`, {
        body: { parent: parent.id, name: trimmed, description: description.trim() ? description : null, position },
      });
      applyMutation(sid, data);
      toast(`Created ${data.channel.name}`, { kind: 'success' });
      onCreated(data.channel.id);
    } catch (e2) {
      const ae = /** @type {any} */ (e2);
      const f = ae && ae.details && ae.details.fields;
      if (ae && ae.code === 'invalid_input' && f && f.name) setErr({ field: 'name', message: f.name });
      else setErr({ field: null, message: errorText(ae) });
    } finally {
      setSaving(false);
    }
  };

  return html`<form class="stack" onSubmit=${submit}>
    ${removed ? html`<p class="banner banner-warn ua-gone" role="status">${parent.name} was removed.</p>` : null}
    <${TextInput} label="Name" value=${name} onChange=${(v) => { setName(v); if (err && err.field === 'name') setErr(null); }}
      required error=${nameError} help=${nameHelp} disabled=${saving} autocomplete="off" />
    <${Textarea} label="Description (optional, HTML)" value=${description} onChange=${setDescription} rows=${3} disabled=${saving} />
    <${NumberInput} label="Position (optional)" value=${position} onChange=${setPosition} disabled=${saving}
      help="Lower positions sort first; equal positions sort by name." />
    ${err && !err.field ? html`<p class="banner banner-danger ua-note" role="alert"><span aria-hidden="true">⚠ </span>${err.message}</p>` : null}
    <div class="row ua-form-actions">
      <span class="grow"></span>
      <${Button} variant="secondary" onClick=${onCancel}>Cancel</${Button}>
      <${Button} type="submit" variant="primary" busy=${saving} disabled=${removed || trimmed === '' || check === 'bad'}>Create channel</${Button}>
    </div>
  </form>`;
}

export default ChannelSheet;
