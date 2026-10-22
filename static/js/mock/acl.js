// @ts-check
/**
 * Mock ACL model: builds AclDoc (D.6) from per-channel own documents the way murmur's getACL
 * reports them, detects the channel-password convention, and evaluates effective
 * permissions roughly like murmur (enough for the "Check user" tab).
 */

import { CHANNEL_PASSWORD_MASK, KNOWN_MASK } from '../lib/perms.js';
import { hash32 } from './util.js';

/** @typedef {import('./fixtures.js').ServerRec} ServerRec */
/** @typedef {import('./fixtures.js').AclOwn} AclOwn */
/** @typedef {import('../lib/types.js').AclRule} AclRule */
/** @typedef {import('../lib/types.js').AclDoc} AclDoc */

/** @param {ServerRec} s @param {number} cid @returns {AclOwn} */
export function ownAcl(s, cid) {
  return s.acl.get(cid) || { inherit_acls: true, acls: [], groups: [] };
}

/**
 * Channel ids from the root down to `cid` (inclusive).
 * @param {ServerRec} s
 * @param {number} cid
 */
export function chainTo(s, cid) {
  /** @type {number[]} */
  const chain = [];
  let c = s.channels.get(cid);
  while (c) {
    chain.unshift(c.id);
    c = c.parent >= 0 ? s.channels.get(c.parent) : undefined;
  }
  return chain;
}

/**
 * A `#token` allow-0x38C rule paired with an `@all` deny-0x38C rule (B.5).
 * @param {AclRule[]} acls
 */
export function passwordRules(acls) {
  const tok = acls.find((a) => a.userid < 0 && a.group.startsWith('#') && a.allow === CHANNEL_PASSWORD_MASK && a.apply_here && a.apply_subs);
  const all = acls.find((a) => a.userid < 0 && a.group === 'all' && a.deny === CHANNEL_PASSWORD_MASK && a.allow === 0 && a.apply_here && a.apply_subs);
  return tok && all ? { tok, all, password: tok.group.slice(1) } : null;
}

/**
 * Effective members of every group visible at `cid`: name -> {members, inheritable, definedAt}.
 * @param {ServerRec} s
 * @param {number} cid
 */
function groupsAt(s, cid) {
  /** @type {Map<string, {members: Set<number>, inheritable: boolean, definedAt: number}>} */
  let visible = new Map();
  for (const id of chainTo(s, cid)) {
    // Groups from a parent level are visible below only when inheritable; groups defined
    // at a level are visible at that level regardless.
    /** @type {typeof visible} */
    const next = new Map();
    for (const [name, g] of visible) if (g.inheritable) next.set(name, g);
    for (const g of ownAcl(s, id).groups) {
      const parent = next.get(g.name);
      const base = g.inherit && parent ? new Set(parent.members) : new Set();
      for (const u of g.add) base.add(u);
      for (const u of g.remove) base.delete(u);
      next.set(g.name, { members: base, inheritable: g.inheritable, definedAt: id });
    }
    visible = next;
  }
  return visible;
}

/**
 * Build the AclDoc murmur's getACL would yield for `cid`.
 * @param {ServerRec} s
 * @param {number} cid
 * @returns {AclDoc}
 */
export function buildAclDoc(s, cid) {
  const chain = chainTo(s, cid);
  const own = ownAcl(s, cid);

  // Inherited rules: walk up while inherit_acls; parents contribute apply_subs rules.
  /** @type {number[]} */
  const sources = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    if (i < chain.length - 1) sources.unshift(chain[i]);
    if (!ownAcl(s, chain[i]).inherit_acls) break;
  }
  /** @type {import('../lib/types.js').AclEntry[]} */
  const acls = [];
  for (const id of sources) {
    for (const a of ownAcl(s, id).acls) {
      if (!a.apply_subs) continue;
      acls.push({ ...a, inherited: true, inherited_from: id, is_password: false });
    }
  }
  const pw = passwordRules(own.acls);
  for (const a of own.acls) {
    acls.push({ ...a, inherited: false, inherited_from: null, is_password: !!pw && (a === pw.tok || a === pw.all) });
  }

  // Groups: inherited-only ones first, then own definitions; members computed.
  const parentGroups = chain.length > 1 ? groupsAt(s, chain[chain.length - 2]) : new Map();
  const here = groupsAt(s, cid);
  /** @type {import('../lib/types.js').AclGroupEntry[]} */
  const groups = [];
  const ownNames = new Set(own.groups.map((g) => g.name));
  for (const [name, g] of parentGroups) {
    if (!g.inheritable || ownNames.has(name)) continue;
    groups.push({ name, inherited: true, inherit: true, inheritable: true, add: [], remove: [], members: [...g.members].sort((a, b) => a - b) });
  }
  for (const g of own.groups) {
    groups.push({ ...g, add: [...g.add], remove: [...g.remove], inherited: false, members: [...(here.get(g.name)?.members || [])].sort((a, b) => a - b) });
  }

  /** @type {Object<string,string>} */
  const user_names = {};
  /** @param {number} uid */
  const note = (uid) => {
    const reg = s.registrations.get(uid);
    if (uid >= 0) user_names[String(uid)] = reg ? reg.name : `#${uid}`;
  };
  for (const a of acls) note(a.userid);
  for (const g of groups) [...g.add, ...g.remove, ...g.members].forEach(note);

  const body = { cid, inherit_acls: own.inherit_acls, acls, groups, user_names };
  return { ...body, etag: hash32(JSON.stringify(body)) };
}

/**
 * Effective permissions of `user` in `cid` (an approximation of murmur's algorithm).
 * @param {ServerRec} s
 * @param {number} cid
 * @param {{userid: number, channel: number}} user
 */
export function effectiveMask(s, cid, user) {
  if (user.userid === 0) return KNOWN_MASK; // SuperUser
  const chain = chainTo(s, cid);
  let granted = 0;
  let start = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!ownAcl(s, chain[i]).inherit_acls) {
      start = i;
      break;
    }
  }
  for (let i = start; i < chain.length; i++) {
    const id = chain[i];
    const groups = groupsAt(s, id);
    for (const a of ownAcl(s, id).acls) {
      const applies = id === cid ? a.apply_here : a.apply_subs;
      if (!applies) continue;
      if (!ruleMatches(a, user, cid, groups)) continue;
      granted |= a.allow;
      granted &= ~a.deny;
    }
  }
  return granted & KNOWN_MASK;
}

/**
 * @param {AclRule} a
 * @param {{userid: number, channel: number}} user
 * @param {number} cid
 * @param {Map<string, {members: Set<number>}>} groups
 */
function ruleMatches(a, user, cid, groups) {
  if (a.userid >= 0) return a.userid === user.userid;
  let name = a.group;
  let invert = false;
  if (name.startsWith('!')) {
    invert = true;
    name = name.slice(1);
  }
  if (name.startsWith('~')) name = name.slice(1);
  let m;
  if (name === 'all') m = true;
  else if (name === 'auth') m = user.userid >= 0;
  else if (name === 'in') m = user.channel === cid;
  else if (name === 'out') m = user.channel !== cid;
  else if (name.startsWith('#') || name.startsWith('$') || name.startsWith('sub')) m = false;
  else m = !!groups.get(name)?.members.has(user.userid);
  return invert ? !m : m;
}
