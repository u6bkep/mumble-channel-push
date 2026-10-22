//! The `Server` interface: one virtual server.
//!
//! Conventions:
//! - Operation names map 1:1 to snake_case methods; parameters keep slice order.
//! - Read-only slice operations are invoked with `OpMode::Idempotent`, writes
//!   with `OpMode::Normal`, matching the slice's `idempotent` markers.
//! - Quirks documented in the ice survey are handled here, not by callers:
//!   see `get_log`, `get_registered_users`, `search_registered_users`,
//!   `set_acl`, `verify_password`, and the listener operations.
//! - Mumble 1.5 declares no exceptions on the listener operations and
//!   `sendWelcomeMessage`, but murmur still throws `InvalidSession` /
//!   `InvalidChannel` there. On the wire these are ordinary user-exception
//!   replies with the full type-id chain (observed on 1.5.735); only
//!   slice-generated client stubs turn them into `UnknownUserException`.
//!   This native client therefore maps them like any declared exception.

use std::collections::BTreeMap;

use ice::{OpMode, Proxy, ProxyData};

use crate::error::Result;
use crate::meta::Version;
use crate::types::{
    decode_map, encode_map, Acl, AclInfo, Ban, Bytes, Channel, Group, IceDecode, IceEncode,
    LogEntry, PasswordCheck, Tree, User, UserInfoMap,
};

pub const SERVER_TYPE_ID: &str = "::MumbleServer::Server";

/// Handle on one virtual server. Cloneable; shares the connection.
#[derive(Debug, Clone)]
pub struct Server {
    proxy: Proxy,
    id: i32,
    version: Version,
}

impl Server {
    pub(crate) fn new(proxy: Proxy, id: i32, version: Version) -> Self {
        Self { proxy, id, version }
    }

    /// The id this handle was created for (no round trip).
    pub fn server_id(&self) -> i32 {
        self.id
    }

    /// Daemon version, for operations whose semantics changed between
    /// Mumble releases.
    pub fn version(&self) -> Version {
        self.version
    }

    pub fn proxy(&self) -> &Proxy {
        &self.proxy
    }

    // --- lifecycle ---------------------------------------------------------

    pub async fn is_running(&self) -> Result<bool> {
        Ok(self
            .proxy
            .invoke("isRunning", OpMode::Idempotent, |_| {}, |i| i.read_bool())
            .await?)
    }

    /// Round-trip `id()`; mostly useful as an existence check.
    pub async fn id(&self) -> Result<i32> {
        Ok(self
            .proxy
            .invoke("id", OpMode::Idempotent, |_| {}, |i| i.read_i32())
            .await?)
    }

    /// Boot the server. `ServerBooted` if already running, `ServerFailure`
    /// if it fails to boot. Does not persist: set `boot` via `set_conf` to
    /// make it survive a daemon restart.
    pub async fn start(&self) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("start", OpMode::Normal, |_| {})
            .await?)
    }

    /// Stop the server. Murmur drops every `ServerCallback` and the
    /// authenticator registered on it; re-register after the next start.
    /// Does not persist `boot=false`.
    pub async fn stop(&self) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("stop", OpMode::Normal, |_| {})
            .await?)
    }

    /// Delete the server from the database. It must be stopped
    /// (`ServerBooted` otherwise).
    pub async fn delete(&self) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("delete", OpMode::Normal, |_| {})
            .await?)
    }

    /// Seconds since this virtual server was started.
    pub async fn get_uptime(&self) -> Result<i32> {
        Ok(self
            .proxy
            .invoke("getUptime", OpMode::Idempotent, |_| {}, |i| i.read_i32())
            .await?)
    }

    // --- config ------------------------------------------------------------

    /// Per-server override for `key`; empty string means "not set, default
    /// applies". `key` and `passphrase` throw `WriteOnly`.
    pub async fn get_conf(&self, key: &str) -> Result<String> {
        Ok(self
            .proxy
            .invoke(
                "getConf",
                OpMode::Idempotent,
                |o| o.write_string(key),
                |i| i.read_string(),
            )
            .await?)
    }

    /// All per-server overrides (not the effective config).
    pub async fn get_all_conf(&self) -> Result<BTreeMap<String, String>> {
        Ok(self
            .proxy
            .invoke("getAllConf", OpMode::Idempotent, |_| {}, decode_map)
            .await?)
    }

    /// Set a per-server override. An empty (or whitespace-only) `value`
    /// deletes the override so the global default applies again. Applied
    /// live where murmur supports it; some keys need a restart.
    pub async fn set_conf(&self, key: &str, value: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setConf", OpMode::Idempotent, |o| {
                o.write_string(key);
                o.write_string(value);
            })
            .await?)
    }

    /// Set the SuperUser (user id 0) password, creating that user if
    /// missing. Works on stopped servers.
    pub async fn set_superuser_password(&self, pw: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setSuperuserPassword", OpMode::Idempotent, |o| {
                o.write_string(pw)
            })
            .await?)
    }

    /// Replace the server's TLS certificate (PEM), live. `passphrase`
    /// decrypts `key_pem` (empty if unencrypted). `InvalidInputData` if the
    /// certificate or key do not parse, decrypt or match.
    pub async fn update_certificate(
        &self,
        cert_pem: &str,
        key_pem: &str,
        passphrase: &str,
    ) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("updateCertificate", OpMode::Idempotent, |o| {
                o.write_string(cert_pem);
                o.write_string(key_pem);
                o.write_string(passphrase);
            })
            .await?)
    }

    // --- logs --------------------------------------------------------------

    /// Up to `count` log entries, newest first, skipping the `offset`
    /// newest. Works on stopped servers.
    ///
    /// Quirk handled here: the slice's `getLog(first, last)` reads `last`
    /// as a COUNT in 1.5 (SQL `LIMIT first, last`) but as an exclusive end
    /// index from 1.6 on. We translate using the daemon version.
    pub async fn get_log(&self, offset: i32, count: i32) -> Result<Vec<LogEntry>> {
        let last = if self.version.at_least(1, 6) {
            offset.saturating_add(count)
        } else {
            count
        };
        Ok(self
            .proxy
            .invoke(
                "getLog",
                OpMode::Idempotent,
                |o| {
                    o.write_i32(offset);
                    o.write_i32(last);
                },
                Vec::<LogEntry>::decode,
            )
            .await?)
    }

    /// Number of log entries stored for this server.
    pub async fn get_log_len(&self) -> Result<i32> {
        Ok(self
            .proxy
            .invoke("getLogLen", OpMode::Idempotent, |_| {}, |i| i.read_i32())
            .await?)
    }

    // --- channels ----------------------------------------------------------

    pub async fn get_channels(&self) -> Result<BTreeMap<i32, Channel>> {
        Ok(self
            .proxy
            .invoke("getChannels", OpMode::Idempotent, |_| {}, decode_map)
            .await?)
    }

    pub async fn get_tree(&self) -> Result<Tree> {
        Ok(self
            .proxy
            .invoke("getTree", OpMode::Idempotent, |_| {}, Tree::decode)
            .await?)
    }

    /// Create a permanent channel. Note: murmur does not emit
    /// `channelCreated` for channels created this way.
    pub async fn add_channel(&self, name: &str, parent: i32) -> Result<i32> {
        Ok(self
            .proxy
            .invoke(
                "addChannel",
                OpMode::Normal,
                |o| {
                    o.write_string(name);
                    o.write_i32(parent);
                },
                |i| i.read_i32(),
            )
            .await?)
    }

    /// Applies `name`, `parent`, `links`, `description`, `position`.
    pub async fn set_channel_state(&self, state: &Channel) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setChannelState", OpMode::Idempotent, |o| state.encode(o))
            .await?)
    }

    pub async fn get_channel_state(&self, channelid: i32) -> Result<Channel> {
        Ok(self
            .proxy
            .invoke(
                "getChannelState",
                OpMode::Idempotent,
                |o| o.write_i32(channelid),
                Channel::decode,
            )
            .await?)
    }

    /// Remove a channel and, recursively, its subchannels. Users inside are
    /// moved to the nearest enterable parent. The root (0) cannot be
    /// removed (`InvalidChannel`).
    pub async fn remove_channel(&self, channelid: i32) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("removeChannel", OpMode::Normal, |o| o.write_i32(channelid))
            .await?)
    }

    // --- ACLs and groups -----------------------------------------------------

    /// ACLs and groups of a channel, including inherited entries (marked
    /// `inherited`). See [`AclInfo`].
    pub async fn get_acl(&self, channelid: i32) -> Result<AclInfo> {
        Ok(self
            .proxy
            .invoke(
                "getACL",
                OpMode::Idempotent,
                |o| o.write_i32(channelid),
                |i| {
                    // out params in declaration order; no return value
                    Ok(AclInfo {
                        acls: Vec::<Acl>::decode(i)?,
                        groups: Vec::<Group>::decode(i)?,
                        inherit: i.read_bool()?,
                    })
                },
            )
            .await?)
    }

    /// Replace the channel's OWN ACLs and groups, and set whether it
    /// inherits ACLs from its parent.
    ///
    /// Quirk handled here: murmur does not ignore entries marked
    /// `inherited`; sending back what `get_acl` returned would copy the
    /// ancestors' ACLs (and shadow the ancestors' groups) into this channel.
    /// Entries with `inherited == true` are therefore dropped before
    /// sending, so a `get_acl` -> edit -> `set_acl` round trip is safe.
    /// `members` of groups is read-only and ignored by murmur. Temporary
    /// group memberships (`add_user_to_group`) survive the replace.
    pub async fn set_acl(
        &self,
        channelid: i32,
        acls: &[Acl],
        groups: &[Group],
        inherit: bool,
    ) -> Result<()> {
        let acls: Vec<&Acl> = acls.iter().filter(|a| !a.inherited).collect();
        let groups: Vec<&Group> = groups.iter().filter(|g| !g.inherited).collect();
        Ok(self
            .proxy
            .invoke_void("setACL", OpMode::Idempotent, |o| {
                o.write_i32(channelid);
                o.write_seq(&acls, |o, a| a.encode(o));
                o.write_seq(&groups, |o, g| g.encode(o));
                o.write_bool(inherit);
            })
            .await?)
    }

    /// Add a connected user to `group` in `channelid`, temporarily (not
    /// persisted; gone when the user disconnects). An empty group name
    /// yields `InvalidChannel`.
    pub async fn add_user_to_group(&self, channelid: i32, session: i32, group: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("addUserToGroup", OpMode::Idempotent, |o| {
                o.write_i32(channelid);
                o.write_i32(session);
                o.write_string(group);
            })
            .await?)
    }

    /// Undo a temporary membership from [`Server::add_user_to_group`].
    pub async fn remove_user_from_group(
        &self,
        channelid: i32,
        session: i32,
        group: &str,
    ) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("removeUserFromGroup", OpMode::Idempotent, |o| {
                o.write_i32(channelid);
                o.write_i32(session);
                o.write_string(group);
            })
            .await?)
    }

    /// Redirect the user's whispers to group `source` to group `target`.
    /// An empty `target` removes the redirection.
    pub async fn redirect_whisper_group(
        &self,
        session: i32,
        source: &str,
        target: &str,
    ) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("redirectWhisperGroup", OpMode::Idempotent, |o| {
                o.write_i32(session);
                o.write_string(source);
                o.write_string(target);
            })
            .await?)
    }

    // --- text messages ---------------------------------------------------------

    /// Send a server message to `session`. Bypasses message length and HTML
    /// checks. Does not fire `userTextMessage`.
    pub async fn send_message(&self, session: i32, text: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("sendMessage", OpMode::Normal, |o| {
                o.write_i32(session);
                o.write_string(text);
            })
            .await?)
    }

    /// Send a server message to everyone in `channelid` (and its
    /// subchannels if `tree`). Broadcast is channel 0 with `tree = true`.
    pub async fn send_message_channel(&self, channelid: i32, tree: bool, text: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("sendMessageChannel", OpMode::Normal, |o| {
                o.write_i32(channelid);
                o.write_bool(tree);
                o.write_string(text);
            })
            .await?)
    }

    /// Resend the welcome text to the given connected users.
    ///
    /// Quirk: the slice names the parameter `receiverUserIDs`, but murmur
    /// treats them as SESSION ids. An unknown session yields
    /// `InvalidSession` (undeclared in the 1.5 slice). Sessions before the
    /// bad one have already been sent the message.
    pub async fn send_welcome_message(&self, sessions: &[i32]) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("sendWelcomeMessage", OpMode::Idempotent, |o| {
                o.write_i32_seq(sessions)
            })
            .await?)
    }

    // --- users -------------------------------------------------------------

    /// Connected, authenticated users keyed by session.
    pub async fn get_users(&self) -> Result<BTreeMap<i32, User>> {
        Ok(self
            .proxy
            .invoke("getUsers", OpMode::Idempotent, |_| {}, decode_map)
            .await?)
    }

    pub async fn get_state(&self, session: i32) -> Result<User> {
        Ok(self
            .proxy
            .invoke(
                "getState",
                OpMode::Idempotent,
                |o| o.write_i32(session),
                User::decode,
            )
            .await?)
    }

    /// Apply `state` to the connected user `state.session`. Only `channel`,
    /// `mute`, `deaf`, `suppress`, `priority_speaker`, `name` and `comment`
    /// are used. Deaf implies mute; unmuting clears deaf. Moves bypass ACLs
    /// and limits. `name` renames the live session only.
    pub async fn set_state(&self, state: &User) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setState", OpMode::Idempotent, |o| state.encode(o))
            .await?)
    }

    pub async fn kick_user(&self, session: i32, reason: &str) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("kickUser", OpMode::Normal, |o| {
                o.write_i32(session);
                o.write_string(reason);
            })
            .await?)
    }

    /// The user's TLS certificate chain, DER, leaf first. Empty if the
    /// client presented none.
    pub async fn get_certificate_list(&self, session: i32) -> Result<Vec<Bytes>> {
        Ok(self
            .proxy
            .invoke(
                "getCertificateList",
                OpMode::Idempotent,
                |o| o.write_i32(session),
                Vec::<Bytes>::decode,
            )
            .await?)
    }

    /// True if the user has ANY of the bits in `perm` in `channelid`.
    pub async fn has_permission(&self, session: i32, channelid: i32, perm: i32) -> Result<bool> {
        Ok(self
            .proxy
            .invoke(
                "hasPermission",
                OpMode::Normal,
                |o| {
                    o.write_i32(session);
                    o.write_i32(channelid);
                    o.write_i32(perm);
                },
                |i| i.read_bool(),
            )
            .await?)
    }

    /// The user's effective permission bitmask in `channelid`.
    pub async fn effective_permissions(&self, session: i32, channelid: i32) -> Result<i32> {
        Ok(self
            .proxy
            .invoke(
                "effectivePermissions",
                OpMode::Idempotent,
                |o| {
                    o.write_i32(session);
                    o.write_i32(channelid);
                },
                |i| i.read_i32(),
            )
            .await?)
    }

    // --- channel listeners ---------------------------------------------------------
    //
    // Quirk: the 1.5 slice names the user parameter `userid`, but murmur
    // reads it as a SESSION id, and the user must be connected. These
    // operations declare no exceptions in 1.5, yet murmur throws
    // `InvalidSession` (unknown session) and `InvalidChannel` (unknown
    // channel, checked first); see the module docs for how they arrive.

    /// Make `session` listen to `channelid`. No permission or limit checks.
    pub async fn start_listening(&self, session: i32, channelid: i32) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("startListening", OpMode::Idempotent, |o| {
                o.write_i32(session);
                o.write_i32(channelid);
            })
            .await?)
    }

    pub async fn stop_listening(&self, session: i32, channelid: i32) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("stopListening", OpMode::Idempotent, |o| {
                o.write_i32(session);
                o.write_i32(channelid);
            })
            .await?)
    }

    pub async fn is_listening(&self, session: i32, channelid: i32) -> Result<bool> {
        Ok(self
            .proxy
            .invoke(
                "isListening",
                OpMode::Idempotent,
                |o| {
                    o.write_i32(session);
                    o.write_i32(channelid);
                },
                |i| i.read_bool(),
            )
            .await?)
    }

    /// Channels `session` listens to.
    pub async fn get_listening_channels(&self, session: i32) -> Result<Vec<i32>> {
        Ok(self
            .proxy
            .invoke(
                "getListeningChannels",
                OpMode::Idempotent,
                |o| o.write_i32(session),
                |i| i.read_i32_seq(),
            )
            .await?)
    }

    /// Sessions listening to `channelid`.
    pub async fn get_listening_users(&self, channelid: i32) -> Result<Vec<i32>> {
        Ok(self
            .proxy
            .invoke(
                "getListeningUsers",
                OpMode::Idempotent,
                |o| o.write_i32(channelid),
                |i| i.read_i32_seq(),
            )
            .await?)
    }

    /// Volume factor applied to `channelid` for listener `session`
    /// (1.0 = unchanged).
    pub async fn get_listener_volume_adjustment(
        &self,
        channelid: i32,
        session: i32,
    ) -> Result<f32> {
        Ok(self
            .proxy
            .invoke(
                "getListenerVolumeAdjustment",
                OpMode::Idempotent,
                |o| {
                    o.write_i32(channelid);
                    o.write_i32(session);
                },
                |i| i.read_f32(),
            )
            .await?)
    }

    pub async fn set_listener_volume_adjustment(
        &self,
        channelid: i32,
        session: i32,
        factor: f32,
    ) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setListenerVolumeAdjustment", OpMode::Idempotent, |o| {
                o.write_i32(channelid);
                o.write_i32(session);
                o.write_f32(factor);
            })
            .await?)
    }

    // --- registration ---------------------------------------------------------

    /// Registered users whose name matches `filter`, keyed by user id.
    ///
    /// Quirk: `filter` goes unchanged into SQL `name LIKE ?`, so `%` and `_`
    /// are wildcards and a plain string is an exact (and, on SQLite, ASCII
    /// case-insensitive) match. An empty filter returns everyone. For
    /// substring search use [`Server::search_registered_users`].
    pub async fn get_registered_users(&self, filter: &str) -> Result<BTreeMap<i32, String>> {
        Ok(self
            .proxy
            .invoke(
                "getRegisteredUsers",
                OpMode::Idempotent,
                |o| o.write_string(filter),
                decode_map,
            )
            .await?)
    }

    /// Registered users whose name contains `substring`, ignoring ASCII case.
    ///
    /// The server only offers a raw SQL `LIKE` with no `ESCAPE` clause, and
    /// SQLite (murmur's default database) has no default escape character,
    /// so `%`, `_` and `\` in `substring` cannot be escaped portably
    /// (verified on 1.5.735/SQLite: `%test\_%` matches nothing). Instead
    /// each of them is sent as the single-character wildcard `_`, which makes
    /// the server's answer a superset, and the result is then filtered here
    /// for the literal substring. On PostgreSQL, whose `LIKE` is
    /// case-sensitive, the search is effectively case-sensitive.
    pub async fn search_registered_users(&self, substring: &str) -> Result<BTreeMap<i32, String>> {
        let pattern: String = substring
            .chars()
            .map(|c| {
                if matches!(c, '%' | '_' | '\\') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
        let needle = substring.to_ascii_lowercase();
        let mut users = self.get_registered_users(&format!("%{pattern}%")).await?;
        users.retain(|_, name| name.to_ascii_lowercase().contains(&needle));
        Ok(users)
    }

    /// All stored registration fields of `userid` (never the password).
    /// `LastActive` is a database datetime string. `InvalidUser` if not
    /// registered.
    pub async fn get_registration(&self, userid: i32) -> Result<UserInfoMap> {
        Ok(self
            .proxy
            .invoke(
                "getRegistration",
                OpMode::Idempotent,
                |o| o.write_i32(userid),
                decode_map,
            )
            .await?)
    }

    /// Register a user; `info` must contain `UserInfo::Name`. Returns the
    /// new user id. `InvalidUser` if the name fails the server's username
    /// regex or is taken (case-insensitively). `Password` is hashed.
    pub async fn register_user(&self, info: &UserInfoMap) -> Result<i32> {
        Ok(self
            .proxy
            .invoke(
                "registerUser",
                OpMode::Normal,
                |o| encode_map(o, info),
                |i| i.read_i32(),
            )
            .await?)
    }

    /// Delete a registration and strip the user from all ACLs and groups.
    /// User id 0 (SuperUser) is refused (`InvalidUser`).
    pub async fn unregister_user(&self, userid: i32) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("unregisterUser", OpMode::Normal, |o| o.write_i32(userid))
            .await?)
    }

    /// Merge `info` into the registration. `Password` is hashed;
    /// `LastActive` is ignored. A rename must be unique but is NOT checked
    /// against the username regex, and in 1.5 is not pushed to a connected
    /// session.
    pub async fn update_registration(&self, userid: i32, info: &UserInfoMap) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("updateRegistration", OpMode::Idempotent, |o| {
                o.write_i32(userid);
                encode_map(o, info);
            })
            .await?)
    }

    /// Check a name/password pair through murmur's full authentication
    /// path. May upgrade the stored hash as a side effect.
    pub async fn verify_password(&self, name: &str, pw: &str) -> Result<PasswordCheck> {
        let v = self
            .proxy
            .invoke(
                "verifyPassword",
                OpMode::Idempotent,
                |o| {
                    o.write_string(name);
                    o.write_string(pw);
                },
                |i| i.read_i32(),
            )
            .await?;
        PasswordCheck::from_wire(v).ok_or_else(|| {
            ice::IceError::protocol(format!("verifyPassword returned undocumented {v}")).into()
        })
    }

    /// User names for registered ids; unknown ids map to "".
    pub async fn get_user_names(&self, ids: &[i32]) -> Result<BTreeMap<i32, String>> {
        Ok(self
            .proxy
            .invoke(
                "getUserNames",
                OpMode::Idempotent,
                |o| o.write_i32_seq(ids),
                decode_map,
            )
            .await?)
    }

    /// User ids for names (case-insensitive). Quirk: unknown names map to
    /// -2, not the -1 the slice documents.
    pub async fn get_user_ids(&self, names: &[String]) -> Result<BTreeMap<String, i32>> {
        Ok(self
            .proxy
            .invoke(
                "getUserIds",
                OpMode::Idempotent,
                |o| o.write_string_seq(names),
                decode_map,
            )
            .await?)
    }

    /// The registered user's avatar, raw bytes (PNG/JPEG, or the legacy
    /// 600x60 BGRA format qCompress'ed). Empty if none.
    pub async fn get_texture(&self, userid: i32) -> Result<Bytes> {
        Ok(self
            .proxy
            .invoke(
                "getTexture",
                OpMode::Idempotent,
                |o| o.write_i32(userid),
                Bytes::decode,
            )
            .await?)
    }

    /// Set the registered user's avatar. Empty removes it; exactly 144000
    /// bytes is taken as legacy raw BGRA. `InvalidTexture` for userid <= 0.
    pub async fn set_texture(&self, userid: i32, tex: &[u8]) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setTexture", OpMode::Idempotent, |o| {
                o.write_i32(userid);
                o.write_byte_seq(tex);
            })
            .await?)
    }

    // --- bans --------------------------------------------------------------------

    pub async fn get_bans(&self) -> Result<Vec<Ban>> {
        Ok(self
            .proxy
            .invoke("getBans", OpMode::Idempotent, |_| {}, Vec::<Ban>::decode)
            .await?)
    }

    /// Replace the WHOLE ban list (read-modify-write to add one). No
    /// validation; applies to new connections only. See [`Ban::new`] for
    /// the address/prefix encoding.
    pub async fn set_bans(&self, bans: &[Ban]) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setBans", OpMode::Idempotent, |o| {
                o.write_seq(bans, |o, b| b.encode(o))
            })
            .await?)
    }

    // --- callbacks ---------------------------------------------------------

    /// Register a `ServerCallback`. Murmur `checkedCast`s the proxy, so our
    /// adapter must be reachable at the advertised host when this is called.
    pub async fn add_callback(&self, cb: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("addCallback", OpMode::Normal, |o| o.write_proxy(Some(cb)))
            .await?)
    }

    pub async fn remove_callback(&self, cb: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("removeCallback", OpMode::Normal, |o| {
                o.write_proxy(Some(cb))
            })
            .await?)
    }

    /// Install an external authenticator (`ServerAuthenticator` or
    /// `ServerUpdatingAuthenticator`). Murmur `checkedCast`s it with a 5 s
    /// timeout and removes it after any failed call. Its methods are called
    /// synchronously from murmur's main loop and must not call back into
    /// the server.
    pub async fn set_authenticator(&self, auth: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("setAuthenticator", OpMode::Normal, |o| {
                o.write_proxy(Some(auth))
            })
            .await?)
    }

    /// Add a context-menu entry for connected user `session`. `ctx` is a
    /// combination of `perm::CONTEXT_*`. Cleared when the user disconnects.
    pub async fn add_context_callback(
        &self,
        session: i32,
        action: &str,
        text: &str,
        cb: &ProxyData,
        ctx: i32,
    ) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("addContextCallback", OpMode::Normal, |o| {
                o.write_i32(session);
                o.write_string(action);
                o.write_string(text);
                o.write_proxy(Some(cb));
                o.write_i32(ctx);
            })
            .await?)
    }

    /// Remove `cb` from every user's context menu.
    pub async fn remove_context_callback(&self, cb: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("removeContextCallback", OpMode::Normal, |o| {
                o.write_proxy(Some(cb))
            })
            .await?)
    }
}
