// @ts-check
/**
 * Mock config catalog (D.8 ConfigRow metadata). The real catalog is owned by the backend and
 * built from ice §D; this copy follows the B.9 grouping and murmur 1.5 defaults closely
 * enough to exercise every editor type and apply class. Do not treat it as authoritative.
 */

/**
 * @typedef {Object} CatalogEntry
 * @property {string} key
 * @property {string} label
 * @property {string} group
 * @property {import('../lib/types.js').ConfigType} type
 * @property {number|null} [min]
 * @property {number|null} [max]
 * @property {string} help
 * @property {string|((sid: number) => string)} default
 * @property {import('../lib/types.js').ConfigApply} apply
 * @property {string|null} [notes]
 */

const WELCOME = '<br />Welcome to this server running <b>Murmur</b>.<br />Enjoy your stay!<br />';

/** @type {CatalogEntry[]} */
export const CATALOG = [
  // Identity
  { key: 'registername', label: 'Server name', group: 'identity', type: 'string', help: 'Name of the server; also the name of the root channel.', default: '', apply: 'live' },
  { key: 'welcometext', label: 'Welcome text', group: 'identity', type: 'html', help: 'Shown to clients when they connect.', default: WELCOME, apply: 'new_connections' },
  { key: 'welcometextfile', label: 'Welcome text file', group: 'identity', type: 'path', help: 'Read the welcome text from this file instead.', default: '', apply: 'restart' },
  { key: 'defaultchannel', label: 'Default channel', group: 'identity', type: 'channel', help: 'Channel new users join.', default: '0', apply: 'live' },
  // Access
  { key: 'password', label: 'Server password', group: 'access', type: 'secret', help: 'Password unregistered users need to connect.', default: '', apply: 'live' },
  { key: 'users', label: 'Max users', group: 'access', type: 'int', min: 1, max: null, help: 'Maximum concurrent users on this server.', default: '100', apply: 'live' },
  { key: 'usersperchannel', label: 'Max users per channel', group: 'access', type: 'int', min: 0, max: null, help: '0 means unlimited.', default: '0', apply: 'live' },
  { key: 'certrequired', label: 'Require certificate', group: 'access', type: 'bool', help: 'Only clients with a certificate may connect.', default: 'false', apply: 'live' },
  { key: 'forceExternalAuth', label: 'Force external auth', group: 'access', type: 'bool', help: 'Reject users the authenticator does not know.', default: 'false', apply: 'live' },
  // Network
  { key: 'host', label: 'Bind address', group: 'network', type: 'string', help: 'Address to bind to; empty binds all.', default: '', apply: 'restart' },
  { key: 'port', label: 'Port', group: 'network', type: 'port', min: 1, max: 65535, help: 'TCP and UDP port.', default: (sid) => String(64738 + sid - 1), apply: 'restart' },
  { key: 'timeout', label: 'Timeout (s)', group: 'network', type: 'int', min: 1, max: null, help: 'Seconds before a silent client is dropped.', default: '30', apply: 'live' },
  { key: 'bandwidth', label: 'Max bandwidth (bit/s)', group: 'network', type: 'int', min: 8000, max: null, help: 'Per-user audio bandwidth cap.', default: '558000', apply: 'live' },
  { key: 'allowping', label: 'Allow ping', group: 'network', type: 'bool', help: 'Answer server-list pings with user counts.', default: 'true', apply: 'live' },
  { key: 'bonjour', label: 'Bonjour', group: 'network', type: 'bool', help: 'Advertise on the local network.', default: 'false', apply: 'restart' },
  // Messages
  { key: 'textmessagelength', label: 'Text message length', group: 'messages', type: 'int', min: 0, max: null, help: '0 means unlimited.', default: '5000', apply: 'live' },
  { key: 'imagemessagelength', label: 'Image message length', group: 'messages', type: 'int', min: 0, max: null, help: 'Bytes; 0 means unlimited.', default: '131072', apply: 'live' },
  { key: 'allowhtml', label: 'Allow HTML', group: 'messages', type: 'bool', help: 'Clients may send HTML messages and comments.', default: 'true', apply: 'live' },
  { key: 'messagelimit', label: 'Message rate limit', group: 'messages', type: 'int', min: 0, max: null, help: 'Messages per second.', default: '1', apply: 'restart' },
  { key: 'messageburst', label: 'Message burst', group: 'messages', type: 'int', min: 0, max: null, help: 'Burst allowance.', default: '5', apply: 'restart' },
  { key: 'pluginmessagelimit', label: 'Plugin message limit', group: 'messages', type: 'int', min: 0, max: null, help: 'Plugin messages per second.', default: '4', apply: 'broken', notes: 'Mumble 1.5.735 only reads the misspelled key mpluginessagelimit; the panel writes that key.' },
  { key: 'pluginmessageburst', label: 'Plugin message burst', group: 'messages', type: 'int', min: 0, max: null, help: 'Burst allowance.', default: '15', apply: 'restart' },
  // Channels & names
  { key: 'channelnestinglimit', label: 'Channel nesting limit', group: 'channels', type: 'int', min: 1, max: null, help: 'Maximum channel depth.', default: '10', apply: 'live' },
  { key: 'channelcountlimit', label: 'Channel count limit', group: 'channels', type: 'int', min: 1, max: null, help: 'Maximum number of channels.', default: '1000', apply: 'live' },
  { key: 'channelname', label: 'Channel name pattern', group: 'channels', type: 'regex', help: 'Qt regular expression channel names must match.', default: '[ \\-=\\w\\#\\[\\]\\{\\}\\(\\)\\@\\|]+', apply: 'live' },
  { key: 'username', label: 'User name pattern', group: 'channels', type: 'regex', help: 'Qt regular expression user names must match.', default: '[-=\\w\\[\\]\\{\\}\\(\\)\\@\\|\\.]+', apply: 'live' },
  { key: 'rememberchannel', label: 'Remember channel', group: 'channels', type: 'bool', help: 'Registered users rejoin their last channel.', default: 'true', apply: 'live' },
  { key: 'rememberchannelduration', label: 'Remember channel for (s)', group: 'channels', type: 'int', min: 0, max: null, help: '0 means forever.', default: '0', apply: 'live' },
  // Public listing
  { key: 'registerpassword', label: 'Public list password', group: 'listing', type: 'secret', help: 'Password for the public server list registration.', default: '', apply: 'restart' },
  { key: 'registerhostname', label: 'Public hostname', group: 'listing', type: 'string', help: 'Hostname published in the public list.', default: '', apply: 'restart' },
  { key: 'registerlocation', label: 'Location', group: 'listing', type: 'string', help: 'Two-letter country code.', default: '', apply: 'restart' },
  { key: 'registerurl', label: 'Website', group: 'listing', type: 'string', help: 'URL published in the public list.', default: '', apply: 'restart' },
  // Client hints
  { key: 'suggestversion', label: 'Suggest version', group: 'hints', type: 'string', help: 'Suggest clients upgrade to this version.', default: '', apply: 'new_connections' },
  { key: 'suggestpositional', label: 'Suggest positional audio', group: 'hints', type: 'tribool', help: 'Unset leaves it to the client.', default: '', apply: 'new_connections' },
  { key: 'suggestpushtotalk', label: 'Suggest push-to-talk', group: 'hints', type: 'tribool', help: 'Unset leaves it to the client.', default: '', apply: 'new_connections' },
  { key: 'opusthreshold', label: 'Opus threshold (%)', group: 'hints', type: 'int', min: 0, max: 100, help: 'Share of clients that must support Opus.', default: '0', apply: 'live' },
  // Advanced
  { key: 'allowrecording', label: 'Allow recording', group: 'advanced', type: 'bool', help: 'Clients may record.', default: 'true', apply: 'lost_on_restart' },
  { key: 'broadcastlistenervolumeadjustments', label: 'Broadcast listener volume', group: 'advanced', type: 'bool', help: 'Share listener volume adjustments.', default: 'false', apply: 'live' },
  { key: 'sslDHParams', label: 'DH parameters', group: 'advanced', type: 'string', help: 'Diffie-Hellman parameters (PEM or a named group).', default: '@ffdhe2048', apply: 'restart' },
  // Managed (B.9: not edited here)
  { key: 'boot', label: 'Start on daemon boot', group: 'managed', type: 'bool', help: 'Managed by Start/Stop on Home.', default: 'true', apply: 'managed' },
  { key: 'certificate', label: 'Certificate', group: 'managed', type: 'raw', help: 'Managed on the Certificate page.', default: '', apply: 'managed' },
];

export const CATALOG_BY_KEY = new Map(CATALOG.map((e) => [e.key, e]));

/** Read-only daemon-wide keys (B.9 "Global"). */
export const GLOBAL_KEYS = [
  ['listenersperchannel', '0'],
  ['listenersperuser', '0'],
  ['kdfiterations', '-1'],
  ['legacypasswordhash', 'false'],
  ['obfuscate', 'false'],
  ['sendversion', 'true'],
  ['sslCiphers', 'EECDH+AESGCM:EDH+aRSA+AESGCM:DHE-RSA-AES256-SHA:DHE-RSA-AES128-SHA:AES256-SHA:AES128-SHA'],
  ['logdays', '31'],
  ['database', '/var/lib/mumble-server/mumble-server.sqlite'],
  ['autobanAttempts', '10'],
  ['autobanTimeframe', '120'],
  ['autobanTime', '300'],
];

/** @param {CatalogEntry} e @param {number} sid */
export function defaultFor(e, sid) {
  return typeof e.default === 'function' ? e.default(sid) : e.default;
}
