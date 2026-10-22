//! The `Server` interface: one virtual server.
//!
//! Conventions:
//! - Operation names map 1:1 to snake_case methods; parameters keep slice order.
//! - Read-only slice operations are invoked with `OpMode::Idempotent`, writes
//!   with `OpMode::Normal`, matching the slice's `idempotent` markers.
//! - Quirks documented in the ice survey are handled here, not by callers:
//!   see `get_log`, `get_registered_users`, `set_acl`.

use std::collections::BTreeMap;

use ice::{OpMode, Proxy, ProxyData};

use crate::error::Result;
use crate::meta::Version;
use crate::types::{decode_map, Channel, IceDecode, IceEncode, Tree, User};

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

    // --- config ------------------------------------------------------------

    /// Per-server override for `key`; empty string means "not set, default
    /// applies". `key` and `passphrase` throw `WriteOnly`.
    pub async fn get_conf(&self, key: &str) -> Result<String> {
        Ok(self
            .proxy
            .invoke("getConf", OpMode::Idempotent, |o| o.write_string(key), |i| i.read_string())
            .await?)
    }

    /// All per-server overrides (not the effective config).
    pub async fn get_all_conf(&self) -> Result<BTreeMap<String, String>> {
        Ok(self
            .proxy
            .invoke("getAllConf", OpMode::Idempotent, |_| {}, |i| decode_map(i))
            .await?)
    }

    // --- channels ----------------------------------------------------------

    pub async fn get_channels(&self) -> Result<BTreeMap<i32, Channel>> {
        Ok(self
            .proxy
            .invoke("getChannels", OpMode::Idempotent, |_| {}, |i| decode_map(i))
            .await?)
    }

    pub async fn get_tree(&self) -> Result<Tree> {
        Ok(self
            .proxy
            .invoke("getTree", OpMode::Idempotent, |_| {}, |i| Tree::decode(i))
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

    // --- users -------------------------------------------------------------

    /// Connected, authenticated users keyed by session.
    pub async fn get_users(&self) -> Result<BTreeMap<i32, User>> {
        Ok(self
            .proxy
            .invoke("getUsers", OpMode::Idempotent, |_| {}, |i| decode_map(i))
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
            .invoke_void("removeCallback", OpMode::Normal, |o| o.write_proxy(Some(cb)))
            .await?)
    }
}
