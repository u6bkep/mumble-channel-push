// @ts-check
/**
 * Mumble ACL permission bits (B.5 table, ice §A).
 *
 * `key` is the snake_case name the backend uses in
 * GET /channels/:cid/permissions -> {"granted": [...]} (D.6). The backend must use exactly
 * these keys.
 */

export const PERM = Object.freeze({
  WRITE: 0x1,
  TRAVERSE: 0x2,
  ENTER: 0x4,
  SPEAK: 0x8,
  MUTE_DEAFEN: 0x10,
  MOVE: 0x20,
  MAKE_CHANNEL: 0x40,
  LINK_CHANNEL: 0x80,
  WHISPER: 0x100,
  TEXT_MESSAGE: 0x200,
  MAKE_TEMP_CHANNEL: 0x400,
  LISTEN: 0x800,
  KICK: 0x10000,
  BAN: 0x20000,
  REGISTER: 0x40000,
  SELF_REGISTER: 0x80000,
  RESET_USER_CONTENT: 0x100000,
});

/**
 * @typedef {Object} PermissionDef
 * @property {number} bit
 * @property {string} key
 * @property {string} label
 * @property {boolean} rootOnly  shown only on the root channel, or when already set (B.5)
 */

/** In display order. @type {readonly PermissionDef[]} */
export const PERMISSIONS = Object.freeze([
  { bit: PERM.WRITE, key: 'write', label: 'Write ACL', rootOnly: false },
  { bit: PERM.TRAVERSE, key: 'traverse', label: 'Traverse', rootOnly: false },
  { bit: PERM.ENTER, key: 'enter', label: 'Enter', rootOnly: false },
  { bit: PERM.SPEAK, key: 'speak', label: 'Speak', rootOnly: false },
  { bit: PERM.MUTE_DEAFEN, key: 'mute_deafen', label: 'Mute/Deafen', rootOnly: false },
  { bit: PERM.MOVE, key: 'move', label: 'Move', rootOnly: false },
  { bit: PERM.MAKE_CHANNEL, key: 'make_channel', label: 'Make channel', rootOnly: false },
  { bit: PERM.LINK_CHANNEL, key: 'link_channel', label: 'Link channel', rootOnly: false },
  { bit: PERM.WHISPER, key: 'whisper', label: 'Whisper', rootOnly: false },
  { bit: PERM.TEXT_MESSAGE, key: 'text_message', label: 'Text message', rootOnly: false },
  { bit: PERM.MAKE_TEMP_CHANNEL, key: 'make_temp_channel', label: 'Make temporary', rootOnly: false },
  { bit: PERM.LISTEN, key: 'listen', label: 'Listen', rootOnly: false },
  { bit: PERM.KICK, key: 'kick', label: 'Kick', rootOnly: true },
  { bit: PERM.BAN, key: 'ban', label: 'Ban', rootOnly: true },
  { bit: PERM.REGISTER, key: 'register', label: 'Register user', rootOnly: true },
  { bit: PERM.SELF_REGISTER, key: 'self_register', label: 'Register self', rootOnly: true },
  { bit: PERM.RESET_USER_CONTENT, key: 'reset_user_content', label: 'Reset user content', rootOnly: true },
]);

/** Every bit this UI knows about. */
export const KNOWN_MASK = PERMISSIONS.reduce((m, p) => m | p.bit, 0);
/** Bits only meaningful on the root channel. */
export const ROOT_ONLY_MASK = PERMISSIONS.filter((p) => p.rootOnly).reduce((m, p) => m | p.bit, 0);
/** Non-root-only bits (used by "Allow all" / "Deny all" on a non-root channel). */
export const CHANNEL_MASK = KNOWN_MASK & ~ROOT_ONLY_MASK;

/**
 * Channel-password convention (B.5, pma §B3): a `#<password>` rule allowing this mask,
 * paired with an `@all` rule denying it, both apply_here and apply_subs.
 * Enter|Speak|LinkChannel|Whisper|TextMessage = 0x38C = 908.
 */
export const CHANNEL_PASSWORD_MASK = PERM.ENTER | PERM.SPEAK | PERM.LINK_CHANNEL | PERM.WHISPER | PERM.TEXT_MESSAGE;

const BY_KEY = new Map(PERMISSIONS.map((p) => [p.key, p]));
const BY_BIT = new Map(PERMISSIONS.map((p) => [p.bit, p]));

/** @param {string} key */
export function permByKey(key) { return BY_KEY.get(key); }
/** @param {number} bit */
export function permByBit(bit) { return BY_BIT.get(bit); }

/**
 * Known permissions set in `mask`, in display order.
 * @param {number} mask
 * @returns {PermissionDef[]}
 */
export function permsIn(mask) {
  return PERMISSIONS.filter((p) => (mask & p.bit) !== 0);
}

/** Bits in `mask` that this UI does not know; must be preserved untouched. @param {number} mask */
export function unknownBits(mask) {
  // >>> 0 keeps the result an unsigned 32-bit value for display.
  return (mask & ~KNOWN_MASK) >>> 0;
}

/** @param {number} mask @returns {string[]} */
export function maskToKeys(mask) {
  return permsIn(mask).map((p) => p.key);
}

/** Unknown keys are ignored. @param {string[]} keys */
export function keysToMask(keys) {
  return keys.reduce((m, k) => m | (BY_KEY.get(k)?.bit ?? 0), 0);
}

/**
 * Permissions to list for a channel's mask editor: everything except root-only bits,
 * which appear on the root channel or when already set in allow or deny (B.5).
 * @param {boolean} isRoot
 * @param {number} allow
 * @param {number} deny
 */
export function visiblePerms(isRoot, allow, deny) {
  return PERMISSIONS.filter((p) => !p.rootOnly || isRoot || ((allow | deny) & p.bit) !== 0);
}

/**
 * Hex display for "Other bits: 0x…".
 * @param {number} mask
 */
export function hexMask(mask) {
  return '0x' + (mask >>> 0).toString(16);
}
