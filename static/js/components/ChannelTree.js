// @ts-check
/**
 * ChannelTree (spec C.3): one server's channels and users, read from the live store.
 *
 *   <ChannelTree sid=${1}
 *     mode="occupied"|"full"        occupied hides channels whose subtree has no users (Home)
 *     density="compact"|"comfortable"
 *                                   compact = the legacy viewer look: bold names, "• name" rows,
 *                                   5px nesting steps, no chevrons/counts/badges (Home).
 *                                   comfortable = 44px rows, chevrons, counts, badges (Live)
 *     showRoot=${bool}              render the root channel's own row (default true). Home passes
 *                                   false: the card header already shows the server name, which
 *                                   is also the root's name (registername)
 *     filter="text"                 case-insensitive substring over user and channel names (B.2).
 *                                   Matching channels show their whole subtree, other matches
 *                                   show with their ancestors; matches are highlighted and
 *                                   collapse is ignored while filtering
 *     collapsed=${Set<cid>} onToggle=${(cid) => ...}
 *                                   collapse state is the caller's (Live persists it per server)
 *     onUser=${(user) => ...}       user row tap (UserSheet). Omit for display-only rows
 *     onChannel=${(channel) => ...} channel ⋯ menu (admin ChannelSheet, F3). Omit for viewers:
 *                                   the ⋯ button only renders when this is given
 *     onChannelTap=${(channel) => ...}
 *                                   name tap. Default: toggle collapse when onToggle is given
 *                                   (viewer behaviour, A.3); ChannelPicker passes "pick"
 *     selected=${{session?: n, channel?: n}}   inspector selection highlight
 *     disabled=${Set<cid>}          channel rows rendered disabled (ChannelPicker exclusions)
 *     showUsers=${bool}             default true; a channel-only picker passes false
 *     showDuration=${bool}          ticking online duration on user rows
 *     identity=${bool}              registered/comment icons on user rows (default true)
 *     onDropUser=${(session, cid) => ...}
 *                                   enables HTML5 drag of user rows onto channel rows (desktop
 *                                   drag-to-move, F3 decides when to pass it)
 *     emptyText="No active users on this server" />
 *
 * Sorting matches the backend mirror (tracker order, B.2): channels by position, then
 * case-insensitive name, then name, then id; users by case-insensitive name, then name, then
 * session. React keys are `c:<id>` and `u:<session>`.
 *
 * Performance: buildTreeIndex() rebuilds the per-channel nodes when the store's channel or
 * user Map changes (both are copy-on-write), reusing the previous node object for every
 * subtree whose content is unchanged. ChannelNode skips rendering when its node and the
 * shared render context are unchanged, so a user event re-renders only the path from the
 * user's channel to the root. Callbacks go through a ref, so callers may pass fresh closures.
 *
 * buildTreeIndex(channels, users, prev?) is exported for pages that need subtree counts
 * (e.g. a delete-channel dialog).
 */
import { html, Component, useMemo, useRef } from '../../vendor/preact-htm.mjs';
import { useServer } from '../lib/store.js';
import { ChannelRow } from './ChannelRow.js';
import { UserRow } from './UserRow.js';
import { Skeleton } from './Skeleton.js';
import { cx } from './Button.js';

/** @typedef {import('../lib/types.js').LiveChannel} LiveChannel */
/** @typedef {import('../lib/types.js').LiveUser} LiveUser */

/**
 * @typedef {Object} TreeNode
 * @property {number} id
 * @property {LiveChannel} channel
 * @property {LiveUser[]} users       users directly in this channel, sorted
 * @property {TreeNode[]} children    sub-channels, sorted
 * @property {number} total           users in this channel and every descendant
 */

/**
 * @typedef {Object} TreeIndex
 * @property {TreeNode|null} root
 * @property {Map<number, TreeNode>} nodes   every channel reachable from the root
 * @property {number} total
 */

// ---------------------------------------------------------------- sorting (mirror.rs order)

/** @param {string} a @param {string} b */
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {LiveChannel} a @param {LiveChannel} b */
export function compareChannels(a, b) {
  return a.position - b.position || cmpStr(a.name.toLowerCase(), b.name.toLowerCase()) || cmpStr(a.name, b.name) || a.id - b.id;
}

/** @param {LiveUser} a @param {LiveUser} b */
export function compareUsers(a, b) {
  return cmpStr(a.name.toLowerCase(), b.name.toLowerCase()) || cmpStr(a.name, b.name) || a.session - b.session;
}

/** @template T @param {T[]} a @param {T[]} b */
function sameItems(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** @type {LiveUser[]} */
const NO_USERS = [];
/** @type {LiveChannel[]} */
const NO_CHANNELS = [];

// ---------------------------------------------------------------- index

/**
 * @param {Map<number, LiveChannel>} channels
 * @param {Map<number, LiveUser>} users
 * @param {TreeIndex|null} [prev]  previous index; unchanged subtrees keep their node identity
 * @returns {TreeIndex}
 */
export function buildTreeIndex(channels, users, prev = null) {
  /** @type {Map<number, LiveChannel[]>} */
  const byParent = new Map();
  /** @type {LiveChannel|undefined} */
  let root = channels.get(0);
  for (const c of channels.values()) {
    if (c.id === 0) continue;
    if (!root && (c.parent < 0 || !channels.has(c.parent))) root = c;
    let list = byParent.get(c.parent);
    if (!list) byParent.set(c.parent, (list = []));
    list.push(c);
  }
  /** @type {Map<number, LiveUser[]>} */
  const byChannel = new Map();
  for (const u of users.values()) {
    let list = byChannel.get(u.channel);
    if (!list) byChannel.set(u.channel, (list = []));
    list.push(u);
  }

  /** @type {Map<number, TreeNode>} */
  const nodes = new Map();
  const prevNodes = prev ? prev.nodes : null;

  /** @param {LiveChannel} c @returns {TreeNode} */
  const build = (c) => {
    nodes.set(c.id, /** @type {any} */ (null)); // visited mark for the cycle guard
    const us = byChannel.get(c.id);
    const sortedUsers = us ? us.sort(compareUsers) : NO_USERS;
    const kids = byParent.get(c.id) || NO_CHANNELS;
    /** @type {TreeNode[]} */
    const children = [];
    let total = sortedUsers.length;
    if (kids.length) {
      kids.sort(compareChannels);
      for (const k of kids) {
        if (nodes.has(k.id)) continue; // cycle guard (cannot happen with a sane mirror)
        const n = build(k);
        children.push(n);
        total += n.total;
      }
    }
    const old = prevNodes && prevNodes.get(c.id);
    /** @type {TreeNode} */
    let node;
    if (old && old.channel === c && sameItems(old.users, sortedUsers) && sameItems(old.children, children)) node = old;
    else node = { id: c.id, channel: c, users: sortedUsers.length ? sortedUsers : NO_USERS, children, total };
    nodes.set(c.id, node);
    return node;
  };

  if (!root) return { root: null, nodes, total: 0 };
  const rootNode = build(root);
  return { root: rootNode, nodes, total: rootNode.total };
}

/**
 * Filter visibility: 'all' = the channel matched (or an ancestor did): show its subtree;
 * 'some' = only matching descendants and users are shown. Absent = hidden.
 * @param {TreeNode} root
 * @param {string} q lower-case, non-empty
 * @returns {{vis: Map<number, 'all'|'some'>, users: Set<number>, count: number}}
 */
function filterTree(root, q) {
  /** @type {Map<number, 'all'|'some'>} */
  const vis = new Map();
  /** @type {Set<number>} */
  const users = new Set();
  let count = 0;
  /** @param {TreeNode} n @param {boolean} inherited */
  const walk = (n, inherited) => {
    const self = n.channel.name.toLowerCase().includes(q);
    if (self) count++;
    const all = inherited || self;
    let any = all;
    for (const u of n.users) {
      if (u.name.toLowerCase().includes(q)) {
        users.add(u.session);
        count++;
        any = true;
      }
    }
    for (const c of n.children) if (walk(c, all)) any = true;
    if (all) vis.set(n.id, 'all');
    else if (any) vis.set(n.id, 'some');
    return any;
  };
  walk(root, false);
  return { vis, users, count };
}

// ---------------------------------------------------------------- render context

/**
 * @typedef {Object} TreeCtx
 * @property {boolean} occupied
 * @property {'compact'|'comfortable'} density
 * @property {string} q
 * @property {{vis: Map<number, 'all'|'some'>, users: Set<number>}|null} filter
 * @property {Set<number>|null} collapsed
 * @property {boolean} canToggle
 * @property {{session?: number, channel?: number}|null} selected
 * @property {Set<number>|null} disabled
 * @property {boolean} showUsers
 * @property {boolean} showDuration
 * @property {boolean} identity
 * @property {number} defaultChannel
 * @property {((u: LiveUser) => void)|undefined} onUser
 * @property {((c: LiveChannel) => void)|undefined} onMenu
 * @property {((c: LiveChannel) => void)|undefined} onTap
 * @property {boolean} tapExpands
 * @property {(cid: number) => void} onToggle
 * @property {((session: number, cid: number) => void)|undefined} onDropUser
 */

const DRAG_TYPE = 'application/x-mpa-session';

/**
 * One channel and its visible content. A class component so shouldComponentUpdate can skip
 * unchanged subtrees (the vendored build has no memo()).
 * @extends {Component<{node: TreeNode, depth: number, ctx: TreeCtx, hideSelf?: boolean}>}
 */
class ChannelNode extends Component {
  /** @param {any} next */
  shouldComponentUpdate(next) {
    const p = this.props;
    return next.node !== p.node || next.ctx !== p.ctx || next.depth !== p.depth || next.hideSelf !== p.hideSelf;
  }

  render() {
    const { node, depth, ctx, hideSelf = false } = /** @type {any} */ (this.props);
    const fv = ctx.filter ? ctx.filter.vis.get(node.id) : 'all';
    const showAll = fv === 'all';
    const hasContent = node.users.length > 0 || node.children.length > 0;
    const collapsed = !ctx.q && !hideSelf && ctx.collapsed != null && ctx.collapsed.has(node.id);
    const childDepth = hideSelf ? depth : depth + 1;

    /** @type {any[]} */
    const items = [];
    if (!collapsed) {
      if (ctx.showUsers) {
        for (const u of node.users) {
          if (!showAll && !ctx.filter.users.has(u.session)) continue;
          items.push(html`<li key=${'u:' + u.session} class="tree-item tree-user">
            <${UserRow} user=${u} depth=${childDepth} onTap=${ctx.onUser} showDuration=${ctx.showDuration}
              identity=${ctx.identity} query=${ctx.q}
              selected=${!!ctx.selected && ctx.selected.session === u.session}
              dragProps=${ctx.onDropUser ? dragUserProps(u.session) : null} />
          </li>`);
        }
      }
      for (const c of node.children) {
        if (ctx.occupied && c.total === 0) continue;
        if (ctx.filter && !ctx.filter.vis.has(c.id)) continue;
        items.push(html`<${ChannelNode} key=${'c:' + c.id} node=${c} depth=${childDepth} ctx=${ctx} />`);
      }
    }
    const group = items.length ? html`<ul class="tree-group" role="group">${items}</ul>` : null;
    if (hideSelf) return group;

    const ch = node.channel;
    return html`<li class="tree-item tree-channel">
      <${ChannelRow} channel=${ch} depth=${depth} density=${ctx.density} userCount=${node.total}
        collapsible=${ctx.canToggle && hasContent && !ctx.q} collapsed=${collapsed} onToggle=${ctx.onToggle}
        onTap=${ctx.onTap} tapExpands=${ctx.tapExpands && hasContent && !ctx.q} onMenu=${ctx.onMenu}
        isDefault=${ch.id === ctx.defaultChannel} query=${ctx.q}
        selected=${!!ctx.selected && ctx.selected.channel === ch.id}
        disabled=${!!ctx.disabled && ctx.disabled.has(ch.id)}
        dropProps=${ctx.onDropUser ? dropChannelProps(ch.id, ctx.onDropUser) : null} />
      ${group}
    </li>`;
  }
}

/** @param {number} session */
function dragUserProps(session) {
  return {
    draggable: true,
    /** @param {DragEvent} e */
    onDragStart: (e) => {
      if (!e.dataTransfer) return;
      e.dataTransfer.setData(DRAG_TYPE, String(session));
      e.dataTransfer.effectAllowed = 'move';
    },
  };
}

/** @param {number} cid @param {(session: number, cid: number) => void} onDropUser */
function dropChannelProps(cid, onDropUser) {
  /** @param {DragEvent} e */
  const accepts = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes(DRAG_TYPE);
  return {
    /** @param {DragEvent} e */
    onDragOver: (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      /** @type {HTMLElement} */ (e.currentTarget).classList.add('is-drop-target');
    },
    /** @param {DragEvent} e */
    onDragLeave: (e) => /** @type {HTMLElement} */ (e.currentTarget).classList.remove('is-drop-target'),
    /** @param {DragEvent} e */
    onDrop: (e) => {
      /** @type {HTMLElement} */ (e.currentTarget).classList.remove('is-drop-target');
      if (!accepts(e)) return;
      e.preventDefault();
      const session = Number(/** @type {DataTransfer} */ (e.dataTransfer).getData(DRAG_TYPE));
      if (Number.isSafeInteger(session)) onDropUser(session, cid);
    },
  };
}

// ---------------------------------------------------------------- the tree

/**
 * @param {{sid: number, mode?: 'occupied'|'full', density?: 'compact'|'comfortable', showRoot?: boolean,
 *   filter?: string, collapsed?: Set<number>|null, onToggle?: (cid: number) => void,
 *   onUser?: (u: LiveUser) => void, onChannel?: (c: LiveChannel) => void,
 *   onChannelTap?: (c: LiveChannel) => void, selected?: {session?: number, channel?: number}|null,
 *   disabled?: Set<number>|null, showUsers?: boolean, showDuration?: boolean, identity?: boolean,
 *   onDropUser?: (session: number, cid: number) => void, emptyText?: string, class?: string}} props
 */
export function ChannelTree(props) {
  const {
    sid, mode = 'full', density = 'comfortable', showRoot = true, filter = '', collapsed = null,
    selected = null, disabled = null, showUsers = true, showDuration = false, identity = true,
    emptyText = 'No active users on this server',
  } = props;
  const st = useServer(sid);

  // Latest callbacks, so the render context (and every memoised subtree) survives a parent
  // re-render that passes fresh closures.
  const cb = useRef(props);
  cb.current = props;
  const has = {
    onUser: !!props.onUser,
    onChannel: !!props.onChannel,
    onToggle: !!props.onToggle,
    onChannelTap: !!props.onChannelTap,
    onDropUser: !!props.onDropUser,
  };

  const prevIndex = useRef(/** @type {TreeIndex|null} */ (null));
  const channels = st && st.channels;
  const users = st && st.users;
  const index = useMemo(() => {
    if (!channels || !users) return null;
    const idx = buildTreeIndex(channels, users, prevIndex.current);
    prevIndex.current = idx;
    return idx;
  }, [channels, users]);

  const q = filter.trim().toLowerCase();
  const filtered = useMemo(() => (q && index && index.root ? filterTree(index.root, q) : null), [q, index]);
  const defaultChannel = st ? st.server.default_channel : 0;

  /** @type {TreeCtx} */
  const ctx = useMemo(() => {
    const tapExpands = !has.onChannelTap && has.onToggle;
    return {
      occupied: mode === 'occupied',
      density,
      q,
      filter: filtered,
      collapsed,
      canToggle: has.onToggle,
      selected,
      disabled,
      showUsers,
      showDuration,
      identity,
      defaultChannel,
      onUser: has.onUser ? (u) => cb.current.onUser && cb.current.onUser(u) : undefined,
      onMenu: has.onChannel ? (c) => cb.current.onChannel && cb.current.onChannel(c) : undefined,
      onTap: has.onChannelTap
        ? (c) => cb.current.onChannelTap && cb.current.onChannelTap(c)
        : tapExpands
          ? (c) => cb.current.onToggle && cb.current.onToggle(c.id)
          : undefined,
      tapExpands,
      onToggle: (cid) => cb.current.onToggle && cb.current.onToggle(cid),
      onDropUser: has.onDropUser ? (s, c) => cb.current.onDropUser && cb.current.onDropUser(s, c) : undefined,
    };
  }, [
    mode, density, q, filtered, collapsed, selected && selected.session, selected && selected.channel, disabled,
    showUsers, showDuration, identity, defaultChannel,
    has.onUser, has.onChannel, has.onToggle, has.onChannelTap, has.onDropUser,
  ]);

  const cls = cx('tree', `tree-${density}`, props.class || '');
  if (!st || st.rev == null) {
    return st && !st.server.running
      ? null
      : html`<${Skeleton} variant="tree" rows=${4} label="Loading channels" class=${cls} />`;
  }
  if (!index || !index.root) return html`<p class="empty-channel">${emptyText}</p>`;
  if (filtered && filtered.vis.size === 0) {
    return html`<p class="empty-channel">No users or channels match “${filter.trim()}”</p>`;
  }
  if (!filtered && mode === 'occupied' && index.total === 0) {
    return html`<p class="empty-channel">${emptyText}</p>`;
  }
  const root = index.root;
  return html`<ul class=${cls}>
    ${showRoot
      ? html`<${ChannelNode} key=${'c:' + root.id} node=${root} depth=${0} ctx=${ctx} />`
      : html`<li class="tree-item tree-root-hidden"><${ChannelNode} node=${root} depth=${0} ctx=${ctx} hideSelf=${true} /></li>`}
  </ul>`;
}

export default ChannelTree;
