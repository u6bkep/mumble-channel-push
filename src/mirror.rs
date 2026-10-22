//! In-memory mirror of every virtual server's channels and connected users,
//! kept current by murmur callbacks and by the panel's own writes, with a
//! per-server revision counter and a broadcast of incremental events for the
//! SSE endpoints (design D.2, D.9, D.10).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, RwLock};

use md5::{Digest, Md5};
use mumble_ice::{Channel, ClientEvent, MumbleClient, MumbleError, ServerEvent, User, Version};
use serde_json::{json, Value};
use std::time::Duration;

use tokio::sync::{broadcast, mpsc};

use crate::auth::Scope;
use crate::db::now;

/// Effective configuration values the summary needs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ServerConf {
    pub registername: String,
    pub host: String,
    pub port: i32,
    pub max_users: i32,
    pub boot: bool,
    pub default_channel: i32,
}

#[derive(Debug, Default)]
pub struct ServerState {
    pub sid: i32,
    pub rev: u64,
    pub running: bool,
    pub channels: BTreeMap<i32, Channel>,
    pub users: BTreeMap<i32, User>,
    /// First-seen connection time per session (unix seconds).
    pub connected_at: HashMap<i32, i64>,
    pub conf: ServerConf,
    /// Per-server overrides as stored (for computing the effective config).
    pub overrides: BTreeMap<String, String>,
    pub started_at: Option<i64>,
    /// Overrides as they were when the server last (re)started, or when we
    /// first saw it running. Restart-class keys whose current override
    /// differs are "restart pending".
    pub overrides_at_start: BTreeMap<String, String>,
    /// Restart-class keys the panel has touched during this run.
    pub restart_keys: BTreeSet<String>,
}

impl ServerState {
    /// Restart-class keys whose override differs from the value in effect.
    pub fn restart_pending(&self) -> BTreeSet<String> {
        if !self.running {
            return BTreeSet::new();
        }
        self.restart_keys
            .iter()
            .filter(|k| self.overrides.get(*k) != self.overrides_at_start.get(*k))
            .cloned()
            .collect()
    }
}

#[derive(Debug, Default)]
struct Inner {
    servers: BTreeMap<i32, ServerState>,
    ice_connected: bool,
    version: Option<Version>,
    daemon_started_at: Option<i64>,
    defaults: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub enum StreamEvent {
    /// Subscribers should re-send a full snapshot for this server.
    Snapshot { sid: i32 },
    Server { sid: i32 },
    ServerRemoved { sid: i32 },
    Channel { sid: i32, rev: u64, channel: Arc<Channel> },
    ChannelRemoved { sid: i32, rev: u64, id: i32 },
    User { sid: i32, rev: u64, user: Arc<User>, cause: &'static str },
    UserRemoved { sid: i32, rev: u64, session: i32 },
    Invalidate { sid: i32, resource: &'static str, id: Option<i64> },
    Daemon { connected: bool },
}

impl StreamEvent {
    pub fn sid(&self) -> Option<i32> {
        match self {
            StreamEvent::Snapshot { sid }
            | StreamEvent::Server { sid }
            | StreamEvent::ServerRemoved { sid }
            | StreamEvent::Channel { sid, .. }
            | StreamEvent::ChannelRemoved { sid, .. }
            | StreamEvent::User { sid, .. }
            | StreamEvent::UserRemoved { sid, .. }
            | StreamEvent::Invalidate { sid, .. } => Some(*sid),
            StreamEvent::Daemon { .. } => None,
        }
    }
}

pub struct Mirror {
    inner: RwLock<Inner>,
    tx: broadcast::Sender<StreamEvent>,
    /// Host for `mumble://` links.
    public_host: Option<String>,
    /// Handle to the feed task for serialized resyncs (set by `run_feed`).
    resync_tx: std::sync::Mutex<Option<mpsc::UnboundedSender<(i32, bool, ResyncReply)>>>,
}

impl Mirror {
    pub fn new(public_host: Option<String>) -> Arc<Self> {
        let (tx, _) = broadcast::channel(1024);
        Arc::new(Self {
            inner: RwLock::new(Inner::default()),
            tx,
            public_host,
            resync_tx: std::sync::Mutex::new(None),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<StreamEvent> {
        self.tx.subscribe()
    }

    fn emit(&self, ev: StreamEvent) {
        let _ = self.tx.send(ev);
    }

    // --- queries -----------------------------------------------------------

    pub fn is_connected(&self) -> bool {
        self.inner.read().unwrap().ice_connected
    }

    pub fn version(&self) -> Option<Version> {
        self.inner.read().unwrap().version
    }

    pub fn defaults(&self) -> BTreeMap<String, String> {
        self.inner.read().unwrap().defaults.clone()
    }

    pub fn is_running(&self, sid: i32) -> bool {
        self.inner
            .read()
            .unwrap()
            .servers
            .get(&sid)
            .map(|s| s.running)
            .unwrap_or(false)
    }

    pub fn exists(&self, sid: i32) -> bool {
        self.inner.read().unwrap().servers.contains_key(&sid)
    }

    /// Server ids visible to `scope`, optionally only running ones.
    pub fn server_ids(&self, scope: &Scope, running_only: bool) -> Vec<i32> {
        self.inner
            .read()
            .unwrap()
            .servers
            .values()
            .filter(|s| scope.contains(s.sid) && (!running_only || s.running))
            .map(|s| s.sid)
            .collect()
    }

    pub fn rev(&self, sid: i32) -> Option<u64> {
        self.inner.read().unwrap().servers.get(&sid).map(|s| s.rev)
    }

    pub fn channel(&self, sid: i32, cid: i32) -> Option<Channel> {
        self.inner
            .read()
            .unwrap()
            .servers
            .get(&sid)?
            .channels
            .get(&cid)
            .cloned()
    }

    pub fn channels(&self, sid: i32) -> Option<BTreeMap<i32, Channel>> {
        self.inner
            .read()
            .unwrap()
            .servers
            .get(&sid)
            .map(|s| s.channels.clone())
    }

    pub fn user(&self, sid: i32, session: i32) -> Option<User> {
        self.inner
            .read()
            .unwrap()
            .servers
            .get(&sid)?
            .users
            .get(&session)
            .cloned()
    }

    pub fn restart_pending(&self, sid: i32) -> BTreeSet<String> {
        self.inner
            .read()
            .unwrap()
            .servers
            .get(&sid)
            .map(|s| s.restart_pending())
            .unwrap_or_default()
    }

    pub fn conf(&self, sid: i32) -> Option<ServerConf> {
        self.inner.read().unwrap().servers.get(&sid).map(|s| s.conf.clone())
    }

    pub fn daemon_json(&self) -> Value {
        let g = self.inner.read().unwrap();
        json!({
            "version": g.version.map(|v| json!({
                "major": v.major, "minor": v.minor, "patch": v.patch, "text": v.to_string()
            })),
            "started_at": g.daemon_started_at,
            "ice_connected": g.ice_connected,
        })
    }

    pub fn summary_json(&self, sid: i32) -> Option<Value> {
        let g = self.inner.read().unwrap();
        let s = g.servers.get(&sid)?;
        Some(self.summary_of(s))
    }

    fn summary_of(&self, s: &ServerState) -> Value {
        let name = if s.conf.registername.is_empty() {
            format!("Server {}", s.sid)
        } else {
            s.conf.registername.clone()
        };
        let connect_url = self.public_host.as_ref().map(|h| {
            let title: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
            format!("mumble://{h}:{}/?title={title}&version=1.5.0", s.conf.port)
        });
        json!({
            "sid": s.sid,
            "name": name,
            "running": s.running,
            "boot": s.conf.boot,
            "started_at": s.started_at,
            "online": if s.running { s.users.len() } else { 0 },
            "max_users": s.conf.max_users,
            "host": s.conf.host,
            "port": s.conf.port,
            "connect_url": connect_url,
            "default_channel": s.conf.default_channel,
            "restart_pending": s.restart_pending().into_iter().collect::<Vec<_>>(),
        })
    }

    /// Full snapshot for the stream / `GET .../tree`.
    pub fn snapshot_json(&self, sid: i32, admin: bool) -> Option<Value> {
        let g = self.inner.read().unwrap();
        let s = g.servers.get(&sid)?;
        let channels: Vec<Value> = if s.running {
            sorted_channels(&s.channels).iter().map(|c| live_channel_json(c)).collect()
        } else {
            Vec::new()
        };
        let users: Vec<Value> = if s.running {
            s.users
                .values()
                .map(|u| live_user_json(u, s.connected_at.get(&u.session).copied(), admin))
                .collect()
        } else {
            Vec::new()
        };
        Some(json!({
            "sid": sid,
            "rev": s.rev,
            "server": self.summary_of(s),
            "channels": channels,
            "users": users,
        }))
    }

    /// Serialize a user for the stream.
    pub fn user_json(&self, sid: i32, u: &User, admin: bool) -> Value {
        let g = self.inner.read().unwrap();
        let at = g
            .servers
            .get(&sid)
            .and_then(|s| s.connected_at.get(&u.session).copied());
        live_user_json(u, at, admin)
    }

    // --- legacy (frozen) shapes ---------------------------------------------

    /// `{"name", "root"}` as `GET /<sid>` has always returned it. `None` if
    /// the server is unknown. A stopped server yields an empty root.
    pub fn legacy_tree(&self, sid: i32) -> Option<Value> {
        let g = self.inner.read().unwrap();
        let s = g.servers.get(&sid)?;
        let name = if s.conf.registername.is_empty() {
            format!("Server {sid}")
        } else {
            s.conf.registername.clone()
        };
        if !s.running {
            return Some(json!({
                "name": name,
                "root": { "id": 0, "name": "Root", "channels": [], "users": [] }
            }));
        }
        let mut by_parent: BTreeMap<i32, Vec<&Channel>> = BTreeMap::new();
        for c in sorted_channels(&s.channels) {
            by_parent.entry(c.parent).or_default().push(c);
        }
        let t = now();
        Some(json!({ "name": name, "root": legacy_node(0, s, &by_parent, t) }))
    }

    pub fn legacy_hash(&self, sid: i32) -> Option<String> {
        let g = self.inner.read().unwrap();
        let s = g.servers.get(&sid)?;
        let mut h = Md5::new();
        h.update(format!("running:{};", s.running as u8));
        for (id, c) in &s.channels {
            h.update(format!("c:{id}:{}:{}:{};", c.name, c.parent, c.position));
        }
        for (id, u) in &s.users {
            h.update(format!(
                "u:{id}:{}:{}:{}:{}:{}:{};",
                u.name, u.channel, u.mute as u8, u.deaf as u8, u.self_mute as u8, u.self_deaf as u8
            ));
        }
        Some(hex::encode(h.finalize()))
    }

    // --- mutations ----------------------------------------------------------

    pub fn set_connected(&self, connected: bool, version: Option<Version>, started_at: Option<i64>) {
        {
            let mut g = self.inner.write().unwrap();
            g.ice_connected = connected;
            if connected {
                g.version = version;
                g.daemon_started_at = started_at;
            }
        }
        self.emit(StreamEvent::Daemon { connected });
    }

    pub fn set_defaults(&self, defaults: BTreeMap<String, String>) {
        self.inner.write().unwrap().defaults = defaults;
    }

    /// Replace a server's state after a resync. Keeps `connected_at` for
    /// sessions that are still present and the restart-pending set if the
    /// server did not restart.
    pub fn replace_server(&self, mut st: ServerState) {
        let sid = st.sid;
        {
            let mut g = self.inner.write().unwrap();
            let prev = g.servers.remove(&sid);
            if let Some(prev) = prev {
                st.rev = prev.rev + 1;
                let t = now();
                for u in st.users.values() {
                    let at = prev
                        .connected_at
                        .get(&u.session)
                        .copied()
                        .unwrap_or(t - u.onlinesecs as i64);
                    st.connected_at.insert(u.session, at);
                }
                // started_at is now() - uptime, sampled at different moments:
                // allow a little jitter before treating it as a new run.
                let same_run = prev.running
                    && st.running
                    && match (prev.started_at, st.started_at) {
                        (Some(a), Some(b)) => (a - b).abs() <= 2,
                        _ => false,
                    };
                if same_run {
                    st.restart_keys = prev.restart_keys;
                    st.overrides_at_start = prev.overrides_at_start;
                } else {
                    st.overrides_at_start = st.overrides.clone();
                }
            } else {
                st.rev = 1;
                st.overrides_at_start = st.overrides.clone();
                let t = now();
                for u in st.users.values() {
                    st.connected_at
                        .insert(u.session, t - u.onlinesecs as i64);
                }
            }
            g.servers.insert(sid, st);
            self.emit(StreamEvent::Server { sid });
            self.emit(StreamEvent::Snapshot { sid });
        }
    }

    /// Drop servers the daemon no longer knows about.
    pub fn retain_servers(&self, keep: &BTreeSet<i32>) {
        let gone: Vec<i32> = {
            let g = self.inner.read().unwrap();
            g.servers.keys().filter(|k| !keep.contains(k)).copied().collect()
        };
        for sid in gone {
            self.remove_server(sid);
        }
    }

    pub fn mark_stopped(&self, sid: i32) {
        {
            let mut g = self.inner.write().unwrap();
            let s = g.servers.entry(sid).or_insert_with(|| ServerState {
                sid,
                ..Default::default()
            });
            s.running = false;
            s.started_at = None;
            s.channels.clear();
            s.users.clear();
            s.connected_at.clear();
            s.restart_keys.clear();
            s.rev += 1;
            self.emit(StreamEvent::Server { sid });
            self.emit(StreamEvent::Snapshot { sid });
        }
    }

    pub fn remove_server(&self, sid: i32) {
        self.inner.write().unwrap().servers.remove(&sid);
        self.emit(StreamEvent::ServerRemoved { sid });
    }

    /// Insert or replace a channel (callback or panel write). Returns the new
    /// rev, or `None` if nothing changed.
    // Events are emitted while the write lock is held so that revs reach
    // the broadcast channel in the order they were assigned. `broadcast::
    // Sender::send` never blocks.

    pub fn upsert_channel(&self, sid: i32, mut c: Channel) -> Option<u64> {
        let mut g = self.inner.write().unwrap();
        let s = g.servers.get_mut(&sid)?;
        if c.id == 0 && !s.conf.registername.is_empty() {
            // Clients see registername as the root's name; murmur reports "Root".
            c.name = s.conf.registername.clone();
        }
        let changed = s.channels.get(&c.id) != Some(&c);
        if changed {
            s.rev += 1;
            s.channels.insert(c.id, c.clone());
            let rev = s.rev;
            self.emit(StreamEvent::Channel {
                sid,
                rev,
                channel: Arc::new(c),
            });
        }
        Some(s.rev)
    }

    pub fn remove_channel(&self, sid: i32, id: i32) -> Option<u64> {
        let mut g = self.inner.write().unwrap();
        let s = g.servers.get_mut(&sid)?;
        if s.channels.remove(&id).is_some() {
            s.rev += 1;
            let rev = s.rev;
            self.emit(StreamEvent::ChannelRemoved { sid, rev, id });
        }
        Some(s.rev)
    }

    pub fn upsert_user(&self, sid: i32, u: User, cause: &'static str) -> Option<u64> {
        self.upsert_user_inner(sid, u, cause, false)
    }

    /// Like `upsert_user` but only replaces a user that is still present:
    /// for refreshes from a fresh `getState`, so a user who disconnected
    /// meanwhile is not resurrected.
    pub fn refresh_user(&self, sid: i32, u: User) -> Option<u64> {
        self.upsert_user_inner(sid, u, "state", true)
    }

    fn upsert_user_inner(&self, sid: i32, u: User, cause: &'static str, only_if_present: bool) -> Option<u64> {
        let mut g = self.inner.write().unwrap();
        let s = g.servers.get_mut(&sid)?;
        if only_if_present && !s.users.contains_key(&u.session) {
            return Some(s.rev);
        }
        let t = now();
        s.connected_at
            .entry(u.session)
            .or_insert(t - u.onlinesecs as i64);
        let changed = match s.users.get(&u.session) {
            Some(prev) => !same_user_for_stream(prev, &u),
            None => true,
        };
        s.users.insert(u.session, u.clone());
        if changed {
            s.rev += 1;
            let rev = s.rev;
            self.emit(StreamEvent::User {
                sid,
                rev,
                user: Arc::new(u),
                cause,
            });
        }
        Some(s.rev)
    }

    pub fn remove_user(&self, sid: i32, session: i32) -> Option<u64> {
        let mut g = self.inner.write().unwrap();
        let s = g.servers.get_mut(&sid)?;
        s.connected_at.remove(&session);
        if s.users.remove(&session).is_some() {
            s.rev += 1;
            let rev = s.rev;
            self.emit(StreamEvent::UserRemoved { sid, rev, session });
        }
        Some(s.rev)
    }

    /// Record a per-server config change made through the panel: updates
    /// the override map, the summary fields, and the restart-pending set.
    /// `value == None` means the override was deleted.
    pub fn set_override(&self, sid: i32, key: &str, value: Option<&str>, needs_restart: bool) {
        let changed_summary = {
            let mut g = self.inner.write().unwrap();
            let defaults = g.defaults.clone();
            let Some(s) = g.servers.get_mut(&sid) else {
                return;
            };
            match value {
                Some(v) => {
                    s.overrides.insert(key.to_owned(), v.to_owned());
                }
                None => {
                    s.overrides.remove(key);
                }
            }
            if needs_restart {
                s.restart_keys.insert(key.to_owned());
            }
            let new_conf = effective_conf(sid, &s.overrides, &defaults);
            let changed = new_conf != s.conf;
            s.conf = new_conf;
            changed || needs_restart
        };
        if changed_summary {
            self.emit(StreamEvent::Server { sid });
        }
    }

    /// Record that `key`'s current override is now in effect (e.g. a
    /// certificate applied live), so it is no longer restart-pending.
    pub fn mark_applied(&self, sid: i32, key: &str) {
        {
            let mut g = self.inner.write().unwrap();
            let Some(s) = g.servers.get_mut(&sid) else {
                return;
            };
            match s.overrides.get(key).cloned() {
                Some(v) => {
                    s.overrides_at_start.insert(key.to_owned(), v);
                }
                None => {
                    s.overrides_at_start.remove(key);
                }
            }
        }
        self.emit(StreamEvent::Server { sid });
    }

    pub fn overrides(&self, sid: i32) -> Option<BTreeMap<String, String>> {
        self.inner.read().unwrap().servers.get(&sid).map(|s| s.overrides.clone())
    }

    pub fn invalidate(&self, sid: i32, resource: &'static str, id: Option<i64>) {
        self.emit(StreamEvent::Invalidate { sid, resource, id });
    }

    pub fn emit_server(&self, sid: i32) {
        self.emit(StreamEvent::Server { sid });
    }

    pub fn apply_server_event(&self, sid: i32, ev: ServerEvent) {
        match ev {
            ServerEvent::UserConnected(u) => {
                self.upsert_user(sid, u, "connected");
            }
            ServerEvent::UserStateChanged(u) => {
                self.upsert_user(sid, u, "state");
            }
            ServerEvent::UserDisconnected(u) => {
                self.remove_user(sid, u.session);
            }
            ServerEvent::UserTextMessage { .. } => {}
            ServerEvent::ChannelCreated(c) | ServerEvent::ChannelStateChanged(c) => {
                self.upsert_channel(sid, c);
            }
            ServerEvent::ChannelRemoved(c) => {
                self.remove_channel(sid, c.id);
            }
        }
    }
}

/// Fields that matter for the stream; `onlinesecs`, `idlesecs`, pings and
/// bandwidth change constantly and are never streamed.
fn same_user_for_stream(a: &User, b: &User) -> bool {
    a.session == b.session
        && a.userid == b.userid
        && a.name == b.name
        && a.channel == b.channel
        && a.mute == b.mute
        && a.deaf == b.deaf
        && a.suppress == b.suppress
        && a.self_mute == b.self_mute
        && a.self_deaf == b.self_deaf
        && a.priority_speaker == b.priority_speaker
        && a.recording == b.recording
        && a.comment.is_empty() == b.comment.is_empty()
        && a.address == b.address
        && a.release == b.release
        && a.tcponly == b.tcponly
}

pub fn effective_conf(sid: i32, overrides: &BTreeMap<String, String>, defaults: &BTreeMap<String, String>) -> ServerConf {
    let get = |k: &str| -> Option<String> {
        overrides
            .get(k)
            .filter(|v| !v.is_empty())
            .cloned()
            .or_else(|| defaults.get(k).cloned())
    };
    let default_port: i32 = defaults
        .get("port")
        .and_then(|p| p.parse().ok())
        .unwrap_or(64738);
    let port = overrides
        .get("port")
        .and_then(|p| p.parse().ok())
        .unwrap_or(default_port + sid - 1);
    let boot = overrides
        .get("boot")
        .map(|b| b != "false" && b != "0")
        .unwrap_or(true);
    ServerConf {
        registername: get("registername").unwrap_or_default(),
        host: get("host").unwrap_or_default(),
        port,
        max_users: get("users").and_then(|v| v.parse().ok()).unwrap_or(100),
        boot,
        default_channel: get("defaultchannel").and_then(|v| v.parse().ok()).unwrap_or(0),
    }
}

pub fn sorted_channels(m: &BTreeMap<i32, Channel>) -> Vec<&Channel> {
    let mut v: Vec<&Channel> = m.values().collect();
    v.sort_by(|a, b| {
        a.position
            .cmp(&b.position)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.id.cmp(&b.id))
    });
    v
}

pub fn live_channel_json(c: &Channel) -> Value {
    json!({
        "id": c.id,
        "parent": c.parent,
        "name": c.name,
        "position": c.position,
        "links": c.links,
        "temporary": c.temporary,
        "has_description": !c.description.is_empty(),
    })
}

/// Decode Mumble's packed version. `version2` packs major/minor/patch in
/// 16-bit fields from the top; the legacy `version` packs them in bytes.
pub fn version_string(u: &User) -> String {
    if u.version2 != 0 {
        let v = u.version2 as u64;
        format!("{}.{}.{}", (v >> 48) & 0xffff, (v >> 32) & 0xffff, (v >> 16) & 0xffff)
    } else {
        let v = u.version as u32;
        format!("{}.{}.{}", (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff)
    }
}

pub fn live_user_json(u: &User, connected_at: Option<i64>, admin: bool) -> Value {
    let mut v = json!({
        "session": u.session,
        "userid": u.userid,
        "name": u.name,
        "channel": u.channel,
        "mute": u.mute,
        "deaf": u.deaf,
        "suppress": u.suppress,
        "self_mute": u.self_mute,
        "self_deaf": u.self_deaf,
        "priority_speaker": u.priority_speaker,
        "recording": u.recording,
        "connected_at": connected_at.unwrap_or_else(|| now() - u.onlinesecs as i64),
    });
    if admin {
        let o = v.as_object_mut().unwrap();
        o.insert("address".into(), json!(u.ip().map(|ip| ip.to_string())));
        o.insert("release".into(), json!(u.release));
        o.insert("version".into(), json!(version_string(u)));
        o.insert("os".into(), json!(u.os));
        o.insert("os_version".into(), json!(u.osversion));
        o.insert("tcp_only".into(), json!(u.tcponly));
        o.insert("has_comment".into(), json!(!u.comment.is_empty()));
    }
    v
}

fn legacy_node(cid: i32, s: &ServerState, by_parent: &BTreeMap<i32, Vec<&Channel>>, t: i64) -> Value {
    let mut seen = std::collections::HashSet::new();
    legacy_node_inner(cid, s, by_parent, t, &mut seen)
}

fn legacy_node_inner(
    cid: i32,
    s: &ServerState,
    by_parent: &BTreeMap<i32, Vec<&Channel>>,
    t: i64,
    seen: &mut std::collections::HashSet<i32>,
) -> Value {
    // A forged or corrupt parent chain must not recurse forever.
    if !seen.insert(cid) {
        return json!({ "id": cid, "name": "", "channels": [], "users": [] });
    }
    // The legacy viewer always received murmur's own name for the root.
    let name = if cid == 0 {
        "Root".to_owned()
    } else {
        s.channels
            .get(&cid)
            .map(|c| c.name.clone())
            .unwrap_or_else(|| "Root".to_owned())
    };
    let mut users: Vec<&User> = s.users.values().filter(|u| u.channel == cid).collect();
    users.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.session.cmp(&b.session))
    });
    let users: Vec<Value> = users
        .into_iter()
        .map(|u| {
            let onlinesecs = s
                .connected_at
                .get(&u.session)
                .map(|at| (t - at).max(0))
                .unwrap_or(u.onlinesecs as i64);
            json!({
                "session": u.session,
                "userid": u.userid,
                "channel": u.channel,
                "onlinesecs": onlinesecs,
                "mute": u.mute,
                "deaf": u.deaf,
                "suppress": u.suppress,
                "selfMute": u.self_mute,
                "selfDeaf": u.self_deaf,
                "name": u.name,
            })
        })
        .collect();
    let channels: Vec<Value> = by_parent
        .get(&cid)
        .into_iter()
        .flatten()
        .filter(|c| c.id != cid)
        .map(|c| legacy_node_inner(c.id, s, by_parent, t, seen))
        .collect();
    json!({ "id": cid, "name": name, "channels": channels, "users": users })
}

// ---------------------------------------------------------------------------
// Feed: ClientEvent -> mirror
// ---------------------------------------------------------------------------

type ResyncReply = tokio::sync::oneshot::Sender<Result<(), MumbleError>>;

impl Mirror {
    /// Ask the feed task to resync `sid` and wait for it. Resyncs must run
    /// on the feed task so that callback events queued behind them are
    /// applied after the fresh snapshot, never overwritten by it.
    pub async fn request_resync(&self, sid: i32, running: bool) -> Result<(), MumbleError> {
        let tx = self.resync_tx.lock().unwrap().clone();
        let Some(tx) = tx else {
            return Err(MumbleError::Ice(ice::IceError::ConnectionClosed));
        };
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if tx.send((sid, running, reply_tx)).is_err() {
            return Err(MumbleError::Ice(ice::IceError::ConnectionClosed));
        }
        reply_rx
            .await
            .unwrap_or(Err(MumbleError::Ice(ice::IceError::ConnectionClosed)))
    }
}

/// Fetch a server's full state from murmur and install it in the mirror.
/// Only the feed task may call this (see `request_resync`).
async fn resync(mirror: &Mirror, client: &MumbleClient, sid: i32, running: bool) -> Result<(), MumbleError> {
    let Some(server) = client.server(sid) else {
        return Err(MumbleError::Ice(ice::IceError::ConnectionClosed));
    };
    let overrides = server.get_all_conf().await?;
    let defaults = mirror.defaults();
    let conf = effective_conf(sid, &overrides, &defaults);
    let mut st = ServerState {
        sid,
        running,
        conf,
        overrides,
        ..Default::default()
    };
    if running {
        st.channels = server.get_channels().await?;
        // Clients display the server's registername as the root channel's
        // name; murmur's channel table says "Root". Mirror what clients see.
        if !st.conf.registername.is_empty() {
            if let Some(root) = st.channels.get_mut(&0) {
                root.name = st.conf.registername.clone();
            }
        }
        st.users = server.get_users().await?;
        let uptime = server.get_uptime().await.unwrap_or(0);
        st.started_at = Some(now() - uptime as i64);
    }
    mirror.replace_server(st);
    Ok(())
}

/// Resync every server known to the daemon.
pub async fn resync_all(mirror: &Mirror, client: &MumbleClient) -> Result<(), MumbleError> {
    let Some(meta) = client.meta() else {
        return Err(MumbleError::Ice(ice::IceError::ConnectionClosed));
    };
    mirror.set_defaults(meta.get_default_conf().await?);
    let all = meta.get_all_servers().await?;
    let booted: BTreeSet<i32> = meta.get_booted_servers().await?.into_iter().collect();
    let mut failed = false;
    for sid in &all {
        if let Err(e) = resync(mirror, client, *sid, booted.contains(sid)).await {
            if e.is_connection_lost() {
                return Err(e);
            }
            tracing::warn!(server = sid, "resync failed: {e}");
            failed = true;
        }
    }
    mirror.retain_servers(&all.iter().copied().collect());
    if failed {
        return Err(MumbleError::Ice(ice::IceError::Timeout));
    }
    Ok(())
}

pub async fn run_feed(mirror: Arc<Mirror>, client: MumbleClient, mut rx: mpsc::UnboundedReceiver<ClientEvent>) {
    let (resync_tx, mut resync_rx) = mpsc::unbounded_channel::<(i32, bool, ResyncReply)>();
    *mirror.resync_tx.lock().unwrap() = Some(resync_tx);
    // Pending full resync after a connect whose first attempt failed.
    let mut retry: Option<(Version, Option<i64>, tokio::time::Instant)> = None;
    loop {
        let sleep_until = retry.as_ref().map(|r| r.2);
        tokio::select! {
            ev = rx.recv() => {
                let Some(ev) = ev else { return };
                match ev {
                    ClientEvent::Connected { version, .. } => {
                        let started_at = match client.meta() {
                            Some(m) => m.get_uptime().await.ok().map(|u| now() - u as i64),
                            None => None,
                        };
                        match resync_all(&mirror, &client).await {
                            Ok(()) => {
                                retry = None;
                                mirror.set_connected(true, Some(version), started_at);
                            }
                            Err(e) => {
                                tracing::warn!("initial resync failed: {e}; retrying in 5s");
                                retry = Some((version, started_at, tokio::time::Instant::now() + Duration::from_secs(5)));
                            }
                        }
                    }
                    ClientEvent::Disconnected => {
                        retry = None;
                        mirror.set_connected(false, None, None);
                    }
                    ClientEvent::ServerStarted(sid) => {
                        if let Err(e) = resync(&mirror, &client, sid, true).await {
                            tracing::warn!(server = sid, "resync after start failed: {e}");
                        }
                    }
                    ClientEvent::ServerStopped(sid) => {
                        mirror.mark_stopped(sid);
                    }
                    ClientEvent::Server { server_id, event } => {
                        mirror.apply_server_event(server_id, event);
                    }
                }
            }
            req = resync_rx.recv() => {
                let Some((sid, running, reply)) = req else { return };
                let r = resync(&mirror, &client, sid, running).await;
                let _ = reply.send(r);
            }
            _ = async { tokio::time::sleep_until(sleep_until.unwrap()).await }, if sleep_until.is_some() => {
                let (version, started_at, _) = retry.take().unwrap();
                match resync_all(&mirror, &client).await {
                    Ok(()) => mirror.set_connected(true, Some(version), started_at),
                    Err(e) => {
                        tracing::warn!("resync retry failed: {e}; retrying in 15s");
                        retry = Some((version, started_at, tokio::time::Instant::now() + Duration::from_secs(15)));
                    }
                }
            }
        }
    }
}
