// @ts-check
/**
 * JSDoc typedefs for every API shape in the design spec, section D.
 * This file is the single source of truth for API shapes on the frontend.
 * It has no runtime content; import types with
 *   /** @typedef {import('../lib/types.js').ServerSummary} ServerSummary *\/
 *
 * Conventions (D.1): ids are integers, times are integer unix seconds,
 * durations are integer seconds, new-API field names are snake_case.
 */

// ---------------------------------------------------------------- D.1 errors

/**
 * @typedef {'bad_request'|'unauthenticated'|'forbidden'|'csrf'|'not_found'|'server_stopped'
 *   |'server_running'|'stale'|'precondition_required'|'invalid_input'|'nesting_limit'
 *   |'invalid_channel'|'invalid_certificate'|'no_certificate'|'server_failure'|'ice_error'
 *   |'daemon_unavailable'|'ice_timeout'|'network'|'unknown'} ErrorCode
 * `network` and `unknown` are client-side only (fetch failed / non-JSON error body).
 */

/**
 * @typedef {Object} ApiErrorBody
 * @property {{code: ErrorCode, message: string, details: Object<string, any>}} error
 */

// ---------------------------------------------------------------- D.2 shared shapes

/**
 * @typedef {Object} ServerSummary
 * @property {number} sid
 * @property {string} name              registername effective, else "Server <sid>"
 * @property {boolean} running
 * @property {boolean} boot             effective "boot" conf
 * @property {number|null} started_at   null when stopped
 * @property {number} online            0 when stopped
 * @property {number} max_users         effective "users"
 * @property {string} host
 * @property {number} port
 * @property {string|null} connect_url  mumble://... or null if no public host known
 * @property {number} default_channel
 * @property {string[]} restart_pending restart-class keys set since this start
 */

/**
 * @typedef {Object} LiveChannel
 * @property {number} id
 * @property {number} parent            root (id 0) has parent -1
 * @property {string} name
 * @property {number} position
 * @property {number[]} links
 * @property {boolean} temporary
 * @property {boolean} has_description
 */

/**
 * LiveUser. Viewer principals get only the viewer fields; the admin-only fields are
 * omitted entirely (not null) for them.
 * @typedef {Object} LiveUser
 * @property {number} session
 * @property {number} userid            -1 = unregistered
 * @property {string} name
 * @property {number} channel
 * @property {boolean} mute
 * @property {boolean} deaf
 * @property {boolean} suppress
 * @property {boolean} self_mute
 * @property {boolean} self_deaf
 * @property {boolean} priority_speaker
 * @property {boolean} recording
 * @property {number} connected_at
 * @property {string} [address]         admin only
 * @property {string} [release]         admin only
 * @property {string} [version]         admin only
 * @property {string} [os]              admin only
 * @property {string} [os_version]      admin only
 * @property {boolean} [tcp_only]       admin only
 * @property {boolean} [has_comment]    admin only
 */

/**
 * @typedef {Object} Snapshot
 * @property {number} sid
 * @property {number} rev
 * @property {ServerSummary} server
 * @property {LiveChannel[]} channels   empty when stopped
 * @property {LiveUser[]} users         empty when stopped
 */

// ---------------------------------------------------------------- D.3 auth, me, sessions, keys

/**
 * @typedef {'viewer'|'admin'} Role
 * @typedef {'*'|number[]} ServerScope
 */

/**
 * @typedef {Object} Me
 * @property {{kind: 'session'|'api_key'|'jwt'|'dev', name: string, sub: string|null, key_id: string|null}} principal
 * @property {Role} role
 * @property {ServerScope} servers
 * @property {number|null} session_expires_at
 * @property {string} public_origin
 */

/**
 * A server-side login session (not a Mumble session).
 * @typedef {Object} LoginSession
 * @property {string} id
 * @property {boolean} current
 * @property {number} created_at
 * @property {number} last_seen_at
 * @property {string} user_agent
 * @property {string} ip
 */

/**
 * @typedef {Object} ApiKey
 * @property {string} id
 * @property {string} name
 * @property {'read'|'admin'} level
 * @property {ServerScope} servers
 * @property {number} created_at
 * @property {number|null} last_used_at
 * @property {number|null} expires_at
 * @property {string} prefix
 */

/**
 * @typedef {Object} ApiKeyInput
 * @property {string} name
 * @property {'read'|'admin'} level
 * @property {ServerScope} servers
 * @property {number|null} expires_at
 */

/** @typedef {{key: ApiKey, secret: string}} ApiKeyCreated */

// ---------------------------------------------------------------- D.4 daemon and servers

/**
 * @typedef {Object} DaemonInfo
 * @property {{major: number, minor: number, patch: number, text: string}} version
 * @property {number} started_at
 * @property {boolean} ice_connected
 */

/**
 * @typedef {Object} NewServerInput
 * @property {string} name
 * @property {number|null} port
 * @property {string|null} welcometext
 * @property {string|null} superuser_password
 * @property {boolean} start
 * @property {boolean} boot
 */

/**
 * @typedef {Object} NewServerResult
 * @property {ServerSummary} server
 * @property {string} superuser_password
 * @property {{code: ErrorCode, message: string}} [start_error]
 */

// ---------------------------------------------------------------- D.5 sessions

/**
 * @typedef {Object} SessionCert
 * @property {string} sha1
 * @property {string} subject
 * @property {string} issuer
 * @property {boolean} self_signed
 * @property {number} not_after
 */

/**
 * GET /servers/:sid/sessions/:session
 * @typedef {Object} SessionDetail
 * @property {LiveUser} user            with admin fields
 * @property {string} comment           HTML, "" if none
 * @property {number} idle_secs
 * @property {number} online_secs
 * @property {number} bytes_per_sec
 * @property {number} udp_ping_ms
 * @property {number} tcp_ping_ms
 * @property {SessionCert|null} cert
 * @property {number} fetched_at
 */

/**
 * PATCH /servers/:sid/sessions/:session body (any subset)
 * @typedef {Object} SessionPatch
 * @property {number} [channel]
 * @property {boolean} [mute]
 * @property {boolean} [deaf]
 * @property {boolean} [priority_speaker]
 * @property {string} [comment]
 */

/** @typedef {{rev: number, user: LiveUser}} UserMutationResult */
/** @typedef {{rev: number, channel: LiveChannel}} ChannelMutationResult */

/**
 * POST /servers/:sid/sessions/:session/ban body
 * @typedef {Object} SessionBanInput
 * @property {boolean} by_address
 * @property {number|null} address_prefix
 * @property {boolean} by_cert
 * @property {string} name
 * @property {string} reason
 * @property {number} duration          0 = permanent
 * @property {boolean} kick
 */

// ---------------------------------------------------------------- D.6 channels and ACL

/**
 * @typedef {Object} ChannelDetail
 * @property {LiveChannel} channel
 * @property {string} description       HTML
 * @property {boolean} is_default
 * @property {boolean} password_set
 * @property {string} acl_etag
 */

/**
 * @typedef {Object} NewChannelInput
 * @property {number} parent
 * @property {string} name
 * @property {string|null} [description]
 * @property {number|null} [position]
 */

/**
 * One entry of AclDoc.acls. For PUT, send AclRule (without inherited, inherited_from, is_password).
 * @typedef {Object} AclEntry
 * @property {boolean} apply_here
 * @property {boolean} apply_subs
 * @property {boolean} inherited
 * @property {number|null} inherited_from  best effort; null if unknown
 * @property {number} userid               -1 when the rule targets a group
 * @property {string} group                "" when the rule targets a user
 * @property {number} allow
 * @property {number} deny
 * @property {boolean} is_password         matches the channel-password convention (B.5)
 */

/**
 * @typedef {Object} AclRule
 * @property {boolean} apply_here
 * @property {boolean} apply_subs
 * @property {number} userid
 * @property {string} group
 * @property {number} allow
 * @property {number} deny
 */

/**
 * One entry of AclDoc.groups. For PUT, send AclGroup (members ignored, inherited stripped).
 * @typedef {Object} AclGroupEntry
 * @property {string} name
 * @property {boolean} inherited
 * @property {boolean} inherit
 * @property {boolean} inheritable
 * @property {number[]} add
 * @property {number[]} remove
 * @property {number[]} members          effective members as computed by murmur
 */

/**
 * @typedef {Object} AclGroup
 * @property {string} name
 * @property {boolean} inherit
 * @property {boolean} inheritable
 * @property {number[]} add
 * @property {number[]} remove
 */

/**
 * @typedef {Object} AclDoc
 * @property {number} cid
 * @property {string} etag
 * @property {boolean} inherit_acls
 * @property {AclEntry[]} acls
 * @property {AclGroupEntry[]} groups
 * @property {Object<string, string>} user_names  uid (as string key) -> name
 */

/** @typedef {{inherit_acls: boolean, acls: AclRule[], groups: AclGroup[]}} AclPut */

/**
 * @typedef {Object} EffectivePermissions
 * @property {number} session
 * @property {number} channel
 * @property {number} mask
 * @property {string[]} granted          permission keys from perms.js (PERMISSIONS[].key)
 */

/** @typedef {{password_set: boolean, acl_etag: string}} PasswordResult */

// ---------------------------------------------------------------- D.7 registrations

/** @typedef {{uid: number, name: string}} RegistrationListItem */
/** @typedef {{users: RegistrationListItem[], count: number}} RegistrationList */

/**
 * @typedef {Object} Registration
 * @property {number} uid
 * @property {string} name
 * @property {string} email
 * @property {string} comment
 * @property {string} cert_hash
 * @property {number|null} last_active
 * @property {string} [last_active_raw]  present when last_active failed to parse
 * @property {boolean} has_avatar
 */

/**
 * @typedef {Object} RegistrationInput
 * @property {string} name
 * @property {string|null} [password]
 * @property {string|null} [email]
 * @property {string|null} [comment]
 */

// ---------------------------------------------------------------- D.8 bans, config, certificate, log

/**
 * @typedef {Object} Ban
 * @property {string} id                 content hash; changes when the ban changes
 * @property {string|null} address       CIDR, e.g. "203.0.113.0/24"; null = no address match
 * @property {string} name               informational only, never matched
 * @property {string} hash               cert hash or ""
 * @property {string} reason
 * @property {number} start
 * @property {number} duration           0 = permanent
 * @property {number|null} expires_at
 * @property {boolean} expired
 */

/**
 * @typedef {Object} BanInput
 * @property {string|null} address
 * @property {string} name
 * @property {string} hash
 * @property {string} reason
 * @property {number|null} start         null = now
 * @property {number} duration
 */

/** @typedef {{etag: string, bans: Ban[]}} BanList */
/** @typedef {{etag: string, ban: Ban}} BanResult */

/**
 * @typedef {'int'|'bool'|'tribool'|'string'|'secret'|'regex'|'html'|'channel'|'port'|'path'|'raw'} ConfigType
 * @typedef {'live'|'new_connections'|'restart'|'lost_on_restart'|'broken'|'managed'|'read_only'} ConfigApply
 */

/**
 * @typedef {Object} ConfigRow
 * @property {string} key
 * @property {string} label
 * @property {string} group              identity|access|network|messages|channels|listing|hints|advanced|managed|other
 * @property {ConfigType} type
 * @property {number|null} [min]
 * @property {number|null} [max]
 * @property {string} help
 * @property {string|null} value         per-server override; null = unset
 * @property {string} default
 * @property {string} effective
 * @property {'override'|'default'} source
 * @property {ConfigApply} apply
 * @property {boolean} pending_restart
 * @property {string|null} notes
 */

/**
 * @typedef {Object} ConfigDoc
 * @property {boolean} running
 * @property {ConfigRow[]} keys
 * @property {ConfigRow[]} other         overrides not in the catalog
 * @property {{key: string, value: string}[]} global
 */

/**
 * @typedef {Object} CertificateInfo
 * @property {'server'|'default'} source
 * @property {string} subject
 * @property {string} issuer
 * @property {number} not_before
 * @property {number} not_after
 * @property {string[]} sans
 * @property {string} sha256
 * @property {string} sha1
 * @property {boolean} pending_restart
 */

/** @typedef {{cert_pem: string, key_pem: string, passphrase: string}} CertificateInput */

/**
 * @typedef {'connect'|'auth'|'version'|'crypt'|'codec'|'speak'|'move'|'listen'|'denied'|'ban'
 *   |'channel'|'acl'|'registration'|'server'|'other'} LogKind
 */

/**
 * @typedef {Object} LogEntry
 * @property {number} ts
 * @property {string} text               with the "<s:n(u)> " prefix removed
 * @property {string} raw
 * @property {{session: number, name: string, userid: number}|null} actor
 * @property {LogKind} kind
 */

/**
 * @typedef {Object} LogPage
 * @property {number} total
 * @property {LogEntry[]} entries        newest first
 * @property {string|null} next          cursor for older entries
 * @property {string|null} head          cursor of the newest entry, for ?after= (follow mode)
 * @property {number} scanned
 * @property {boolean} exhausted
 */

// ---------------------------------------------------------------- D.9 SSE events

/**
 * @typedef {Object} HelloEvent
 * @property {number} protocol
 * @property {Role} role
 * @property {number[]} servers
 * @property {{ice_connected: boolean, version: string}} daemon
 */
/** @typedef {{sid: number, server: ServerSummary}} ServerEvent */
/** @typedef {{sid: number}} ServerRemovedEvent */
/** @typedef {{sid: number, rev: number, channel: LiveChannel}} ChannelEvent */
/** @typedef {{sid: number, rev: number, id: number}} ChannelRemovedEvent */
/** @typedef {{sid: number, rev: number, user: LiveUser, cause: 'connected'|'state'}} UserEvent */
/** @typedef {{sid: number, rev: number, session: number}} UserRemovedEvent */
/**
 * @typedef {Object} InvalidateEvent
 * @property {number} sid
 * @property {'bans'|'registrations'|'config'|'acl'|'certificate'} resource
 * @property {number|null} id
 */
/** @typedef {{ice_connected: boolean}} DaemonEvent */

/**
 * @typedef {'hello'|'snapshot'|'server'|'server_removed'|'channel'|'channel_removed'|'user'
 *   |'user_removed'|'invalidate'|'daemon'|'ka'} StreamEventType
 * `ka` is a named keep-alive event; see events.js for why it exists alongside `: ka`.
 */

/** @typedef {{type: StreamEventType, data: any}} StreamEvent */

// ---------------------------------------------------------------- D.10 legacy shapes

/**
 * @typedef {Object} LegacyUser
 * @property {number} session
 * @property {number} userid
 * @property {number} channel
 * @property {number} onlinesecs
 * @property {boolean} mute
 * @property {boolean} deaf
 * @property {boolean} suppress
 * @property {boolean} selfMute
 * @property {boolean} selfDeaf
 * @property {string} name
 */

/**
 * @typedef {Object} LegacyChannelNode
 * @property {number} id
 * @property {string} name
 * @property {LegacyChannelNode[]} channels
 * @property {LegacyUser[]} users
 */

/** @typedef {{name: string, root: LegacyChannelNode}} LegacyTree */

export {};
