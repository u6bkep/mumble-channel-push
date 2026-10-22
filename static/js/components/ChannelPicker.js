// @ts-check
/**
 * ChannelPicker (spec C.11): a Sheet holding a searchable, channels-only ChannelTree.
 *
 *   <ChannelPicker sid=${1} open=${bool} onClose=${() => setOpen(false)}
 *     onPick=${(cid) => ...}            single mode: the chosen channel id
 *     exclude=${Set<cid>}?              rows shown disabled (e.g. the user's current channel,
 *                                       or subtreeIds(channels, cid) for "change parent")
 *     value=${cid}?                     single mode: highlighted as the current choice
 *     multi=${bool}?  value=${[cid]}?   multi mode: value is the initial selection; the chosen
 *                                       channels show as removable chips and Done calls
 *                                       onPick([cid, ...]) (links editor)
 *     title="Move alice to…"?  note=${"text" | vnode}?  doneLabel="Done"? />
 *
 * Controlled: the caller owns `open`. Picking (single) or Done (multi) calls onClose() and
 * then, once the sheet has closed and its history entry is gone, onPick(...). So onPick may
 * navigate or open another sheet safely. Cancelling (✕, Esc, backdrop, Back) calls only
 * onClose().
 *
 * Name taps pick; the chevrons collapse (local state, everything starts expanded). The
 * search box filters by channel name (ChannelTree's filter also keeps channels whose users
 * match, so typing a user's name finds the channel they are in). Excluded and, in multi mode,
 * already chosen channels are disabled.
 *
 * Also exported: subtreeIds(channels, cid) -> Set of cid and all its descendants.
 */
import { html, useEffect, useMemo, useRef, useState } from '../../vendor/preact-htm.mjs';
import { useServer } from '../lib/store.js';
import { Sheet } from './Sheet.js';
import { ChannelTree } from './ChannelTree.js';
import { TextInput } from './TextInput.js';
import { Chip } from './Chip.js';
import { Button } from './Button.js';
import { EmptyState } from './EmptyState.js';

/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */

/**
 * The channel and every descendant (for "exclude self and descendants").
 * @param {Map<number, LiveChannel>} channels
 * @param {number} cid
 * @returns {Set<number>}
 */
export function subtreeIds(channels, cid) {
  /** @type {Map<number, number[]>} */
  const kids = new Map();
  for (const c of channels.values()) {
    if (c.id === c.parent) continue;
    let l = kids.get(c.parent);
    if (!l) kids.set(c.parent, (l = []));
    l.push(c.id);
  }
  const out = new Set([cid]);
  const stack = [cid];
  while (stack.length) {
    const id = /** @type {number} */ (stack.pop());
    for (const k of kids.get(id) || []) {
      if (out.has(k)) continue;
      out.add(k);
      stack.push(k);
    }
  }
  return out;
}

const isDesktop = () => window.matchMedia('(min-width: 1024px)').matches;

/**
 * @param {{sid: number, open: boolean, onClose: () => void, onPick: (v: any) => void,
 *   exclude?: Set<number>|null, value?: number|number[]|null, multi?: boolean, title?: any,
 *   note?: any, doneLabel?: string}} props
 */
export function ChannelPicker({
  sid, open, onClose, onPick, exclude = null, value = null, multi = false,
  title = 'Choose a channel', note = null, doneLabel = 'Done',
}) {
  const st = useServer(sid);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState(/** @type {Set<number>} */ (new Set()));
  const [chosen, setChosen] = useState(/** @type {number[]} */ ([]));
  const pending = useRef(/** @type {null | {v: any}} */ (null));
  const pickRef = useRef(onPick);
  pickRef.current = onPick;

  // Fresh state each time the picker opens.
  useEffect(() => {
    if (!open) return;
    setFilter('');
    setCollapsed(new Set());
    setChosen(multi && Array.isArray(value) ? [...value] : []);
    pending.current = null;
  }, [open]);

  const disabled = useMemo(() => {
    if (!multi || chosen.length === 0) return exclude;
    const s = new Set(exclude || []);
    chosen.forEach((c) => s.add(c));
    return s;
  }, [exclude, multi, chosen]);

  const selected = useMemo(
    () => (!multi && typeof value === 'number' ? { channel: value } : null),
    [multi, value],
  );

  /** @param {any} v */
  const finish = (v) => {
    pending.current = { v };
    onClose();
  };
  const afterClose = () => {
    const p = pending.current;
    pending.current = null;
    if (p) pickRef.current(p.v);
  };

  /** @param {LiveChannel} c */
  const onTap = (c) => {
    if (exclude && exclude.has(c.id)) return;
    if (multi) setChosen((cur) => (cur.includes(c.id) ? cur : [...cur, c.id]));
    else finish(c.id);
  };
  /** @param {number} cid */
  const toggle = (cid) =>
    setCollapsed((cur) => {
      const n = new Set(cur);
      if (n.has(cid)) n.delete(cid);
      else n.add(cid);
      return n;
    });

  let body;
  if (!st || !st.server.running) {
    body = html`<${EmptyState} compact title="Server is not running">Channels are only available while it runs.</${EmptyState}>`;
  } else {
    body = html`<${ChannelTree} sid=${sid} mode="full" density="comfortable" showUsers=${false}
      filter=${filter} collapsed=${collapsed} onToggle=${toggle} onChannelTap=${onTap}
      disabled=${disabled} selected=${selected} class="picker-tree" />`;
  }

  const footer = multi
    ? html`<${Button} variant="secondary" onClick=${onClose}>Cancel</${Button}>
        <${Button} variant="primary" onClick=${() => finish([...chosen])}>${doneLabel}${chosen.length ? ` (${chosen.length})` : ''}</${Button}>`
    : null;

  return html`<${Sheet} open=${open} onClose=${onClose} onAfterClose=${afterClose} title=${title} footer=${footer}
    class="channel-picker" initialFocus=${isDesktop() ? 'input[type="search"]' : undefined}>
    <div class="stack-sm">
      ${note ? html`<div class="muted small">${note}</div>` : null}
      <${TextInput} type="search" value=${filter} onChange=${setFilter} placeholder="Search channels"
        aria-label="Search channels" autocomplete="off" />
      ${multi
        ? html`<div class="row" aria-live="polite">
            ${chosen.length
              ? chosen.map((cid) => {
                  const c = st && st.channels.get(cid);
                  return html`<${Chip} key=${cid} onRemove=${() => setChosen((cur) => cur.filter((x) => x !== cid))}
                    removeLabel=${`Remove ${c ? c.name : '#' + cid}`}>${c ? c.name : `#${cid}`}</${Chip}>`;
                })
              : html`<span class="muted small">Nothing chosen yet. Tap channels to add them.</span>`}
          </div>`
        : null}
      ${body}
    </div>
  </${Sheet}>`;
}

export default ChannelPicker;
