//! Per-server channel/user state, mirroring `MumbleChannelTrackerI` in
//! channel_push.py. Receives `ServerCallback` events via the [`CallbackSink`]
//! trait and broadcasts the resulting tree to SSE subscribers.

use crate::ice::{CallbackSink, Channel, Communicator, User};
use md5::{Digest, Md5};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, RwLock};
use tokio::sync::broadcast;

#[derive(Debug, Default)]
struct State {
    channels: HashMap<i32, Channel>,
    users: HashMap<i32, User>,
}

#[derive(Debug, Serialize)]
pub struct ChannelNode {
    pub id: i32,
    pub name: String,
    pub channels: Vec<ChannelNode>,
    pub users: Vec<User>,
}

#[derive(Debug, Serialize)]
pub struct ServerTree {
    pub name: String,
    pub root: ChannelNode,
}

pub struct Tracker {
    pub server_id: i32,
    pub display_name: String,
    state: RwLock<State>,
    /// SSE fan-out. Each subscriber receives JSON bodies (already serialized)
    /// to avoid re-encoding once per listener.
    tx: broadcast::Sender<Arc<String>>,
}

impl Tracker {
    pub fn bootstrap(comm: &Communicator, server_id: i32) -> Result<Arc<Self>, crate::ice::IceError> {
        let channels: HashMap<i32, Channel> =
            comm.channels(server_id)?.into_iter().map(|c| (c.id, c)).collect();
        let users: HashMap<i32, User> =
            comm.users(server_id)?.into_iter().map(|u| (u.session, u)).collect();
        let display_name = comm
            .conf(server_id, "registername")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Server {server_id}"));

        let (tx, _) = broadcast::channel(64);

        Ok(Arc::new(Tracker {
            server_id,
            display_name,
            state: RwLock::new(State { channels, users }),
            tx,
        }))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Arc<String>> {
        self.tx.subscribe()
    }

    pub fn channel_tree(&self) -> ServerTree {
        let st = self.state.read().unwrap();

        // Map parent_id -> children, sorted to match Mumble's client tree:
        // by Channel.position, then locale-naively by name (case-insensitive,
        // case-sensitive tiebreak), then by id as a final stable tiebreak.
        let mut parent_map: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
        for ch in st.channels.values() {
            parent_map.entry(ch.parent).or_default().push(ch.id);
        }
        for v in parent_map.values_mut() {
            v.sort_by(|a, b| {
                let ca = st.channels.get(a);
                let cb = st.channels.get(b);
                match (ca, cb) {
                    (Some(ca), Some(cb)) => ca
                        .position
                        .cmp(&cb.position)
                        .then_with(|| ca.name.to_lowercase().cmp(&cb.name.to_lowercase()))
                        .then_with(|| ca.name.cmp(&cb.name))
                        .then_with(|| ca.id.cmp(&cb.id)),
                    _ => a.cmp(b),
                }
            });
        }

        let root = build_node(0, &st, &parent_map);
        ServerTree { name: self.display_name.clone(), root }
    }

    pub fn state_hash(&self) -> String {
        // Deterministic JSON over the slice of fields the Python tracker hashed.
        let st = self.state.read().unwrap();
        let mut chans: Vec<(&i32, &Channel)> = st.channels.iter().collect();
        chans.sort_by_key(|(id, _)| *id);
        let mut users: Vec<(&i32, &User)> = st.users.iter().collect();
        users.sort_by_key(|(id, _)| *id);

        let mut hasher = Md5::new();
        for (id, c) in &chans {
            hasher.update(format!("c:{id}:{}:{}:{};", c.name, c.parent, c.position));
        }
        for (id, u) in &users {
            hasher.update(format!(
                "u:{id}:{}:{}:{}:{}:{}:{};",
                u.name, u.channel, u.mute as u8, u.deaf as u8, u.self_mute as u8, u.self_deaf as u8
            ));
        }
        hex::encode(hasher.finalize())
    }

    fn notify(&self) {
        let tree = self.channel_tree();
        // SSE wire format: "data: <json>\n\n"
        match serde_json::to_string(&tree) {
            Ok(json) => {
                let frame = Arc::new(format!("data: {json}\n\n"));
                let _ = self.tx.send(frame);
            }
            Err(e) => tracing::warn!("failed to serialize tree: {e}"),
        }
    }
}

fn build_node(channel_id: i32, st: &State, parent_map: &BTreeMap<i32, Vec<i32>>) -> ChannelNode {
    let name = st
        .channels
        .get(&channel_id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| "Root".to_string());

    let mut users: Vec<User> = st
        .users
        .values()
        .filter(|u| u.channel == channel_id)
        .cloned()
        .collect();
    // Match Mumble's User::lessThan: case-insensitive name, with a
    // case-sensitive tiebreak so names that differ only in casing are stable.
    users.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.session.cmp(&b.session))
    });

    let children = parent_map
        .get(&channel_id)
        .into_iter()
        .flatten()
        .map(|cid| build_node(*cid, st, parent_map))
        .collect();

    ChannelNode { id: channel_id, name, channels: children, users }
}

impl CallbackSink for Tracker {
    fn on_user_connected(&self, u: User) {
        tracing::info!(server = self.server_id, user = u.name.as_str(), "user connected");
        self.state.write().unwrap().users.insert(u.session, u);
        self.notify();
    }
    fn on_user_disconnected(&self, u: User) {
        tracing::info!(server = self.server_id, user = u.name.as_str(), "user disconnected");
        self.state.write().unwrap().users.remove(&u.session);
        self.notify();
    }
    fn on_user_state_changed(&self, u: User) {
        self.state.write().unwrap().users.insert(u.session, u);
        self.notify();
    }
    fn on_channel_created(&self, c: Channel) {
        tracing::info!(server = self.server_id, channel = c.name.as_str(), "channel created");
        self.state.write().unwrap().channels.insert(c.id, c);
        self.notify();
    }
    fn on_channel_removed(&self, c: Channel) {
        tracing::info!(server = self.server_id, channel = c.name.as_str(), "channel removed");
        self.state.write().unwrap().channels.remove(&c.id);
        self.notify();
    }
    fn on_channel_state_changed(&self, c: Channel) {
        self.state.write().unwrap().channels.insert(c.id, c);
        self.notify();
    }
}
