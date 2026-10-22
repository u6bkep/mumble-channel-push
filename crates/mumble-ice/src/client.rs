//! `MumbleClient`: a supervised connection to one murmur daemon.
//!
//! Owns the Ice connection and the callback adapter, registers a
//! `MetaCallback` plus a `ServerCallback` per booted virtual server, keeps the
//! connection alive with heartbeats, reconnects with backoff when it drops,
//! and re-registers callbacks whenever a virtual server starts (murmur drops
//! them on stop). Consumers get one stream of [`ClientEvent`]s.

use std::collections::HashSet;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use ice::{Connection, ConnectionConfig, Identity, ObjectAdapter, ProxyData};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::callbacks::{Event, MetaCallbackServant, MetaEvent, ServerCallbackServant, ServerEvent};
use crate::error::MumbleError;
use crate::meta::{Meta, Version};
use crate::server::Server;

#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// Murmur's Ice endpoint.
    pub host: String,
    pub port: u16,
    /// Ice secret sent with every request. Use the write secret for an
    /// admin tool; it also satisfies read-only operations.
    pub secret: Option<String>,
    /// Where the callback adapter listens, e.g. `0.0.0.0:0` for an
    /// ephemeral port or `0.0.0.0:6503` for a fixed one (needed if a
    /// firewall or container port mapping sits between murmur and us).
    pub callback_bind: String,
    /// Host name or address murmur uses to reach the callback adapter.
    pub callback_host: String,
    /// Interval between ACM heartbeats; must be below murmur's idle timeout
    /// (60 s by default).
    pub heartbeat: Duration,
    pub reconnect_min: Duration,
    pub reconnect_max: Duration,
    pub connection: ConnectionConfig,
}

impl ClientConfig {
    pub fn new(host: impl Into<String>, port: u16) -> Self {
        Self {
            host: host.into(),
            port,
            secret: None,
            callback_bind: "0.0.0.0:0".to_owned(),
            callback_host: "localhost".to_owned(),
            heartbeat: Duration::from_secs(20),
            reconnect_min: Duration::from_secs(1),
            reconnect_max: Duration::from_secs(30),
            connection: ConnectionConfig::default(),
        }
    }
}

/// Events emitted by the client, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum ClientEvent {
    /// Connected (or reconnected) and callbacks registered. `booted` lists
    /// the running virtual servers at that moment; consumers should
    /// resynchronize their state for each.
    Connected { version: Version, booted: Vec<i32> },
    /// The connection dropped; a reconnect is in progress. Events may have
    /// been missed.
    Disconnected,
    /// A virtual server started and its callback is registered.
    ServerStarted(i32),
    /// A virtual server stopped.
    ServerStopped(i32),
    /// A callback event from a virtual server.
    Server { server_id: i32, event: ServerEvent },
}

struct Live {
    meta: Meta,
    conn: Arc<Connection>,
}

struct Inner {
    config: ClientConfig,
    adapter: ObjectAdapter,
    live: RwLock<Option<Live>>,
    /// Servers whose `ServerCallback` servant exists in the adapter.
    registered: RwLock<HashSet<i32>>,
}

/// Supervised connection to a murmur daemon. Cheap to clone.
#[derive(Clone)]
pub struct MumbleClient {
    inner: Arc<Inner>,
    _supervisor: Arc<AbortOnDrop>,
}

struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Callback identities carry a per-process random token: the adapter port
/// is reachable by anyone on the network, and the identity name is the
/// only thing that stops a stranger from injecting forged events.
fn cb_token() -> &'static str {
    use std::sync::OnceLock;
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        use std::hash::{BuildHasher, Hasher};
        let mut out = String::new();
        for _ in 0..3 {
            let h = std::collections::hash_map::RandomState::new().build_hasher().finish();
            out.push_str(&format!("{h:016x}"));
        }
        out
    })
}

fn meta_cb_identity() -> Identity {
    Identity::new(format!("meta-callback-{}", cb_token()), "")
}

fn server_cb_identity(id: i32) -> Identity {
    Identity::new(format!("server-callback-{id}-{}", cb_token()), "")
}

/// How often callbacks are re-issued while connected. Murmur silently drops
/// a callback whose delivery fails once; re-adding is idempotent.
const REREGISTER_EVERY: Duration = Duration::from_secs(60);
/// Timeout for the heartbeat ping; a miss means the peer is gone.
const PING_TIMEOUT: Duration = Duration::from_secs(10);

impl MumbleClient {
    /// Bind the callback adapter and start the supervisor. Returns
    /// immediately; the first [`ClientEvent::Connected`] arrives once the
    /// daemon is reachable.
    pub async fn start(
        config: ClientConfig,
    ) -> Result<(Self, mpsc::UnboundedReceiver<ClientEvent>), MumbleError> {
        let adapter = ObjectAdapter::bind_with(
            &config.callback_bind,
            ice::adapter::DEFAULT_INBOUND_MESSAGE_SIZE,
        )
        .await?;
        let (raw_tx, raw_rx) = mpsc::unbounded_channel::<Event>();
        adapter.add(
            meta_cb_identity(),
            Arc::new(MetaCallbackServant::new(raw_tx.clone())),
        );
        let inner = Arc::new(Inner {
            config,
            adapter,
            live: RwLock::new(None),
            registered: RwLock::new(HashSet::new()),
        });
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let sup = tokio::spawn(supervise(inner.clone(), raw_tx, raw_rx, out_tx));
        Ok((
            Self {
                inner,
                _supervisor: Arc::new(AbortOnDrop(sup)),
            },
            out_rx,
        ))
    }

    /// The `Meta` handle, if currently connected.
    pub fn meta(&self) -> Option<Meta> {
        self.inner.live.read().unwrap().as_ref().map(|l| l.meta.clone())
    }

    /// A `Server` handle, if currently connected. Does not check that the
    /// server exists.
    pub fn server(&self, id: i32) -> Option<Server> {
        self.meta().map(|m| m.server(id))
    }

    pub fn is_connected(&self) -> bool {
        self.inner
            .live
            .read()
            .unwrap()
            .as_ref()
            .map(|l| !l.conn.is_closed())
            .unwrap_or(false)
    }

    pub fn callback_port(&self) -> u16 {
        self.inner.adapter.port()
    }
}

fn meta_cb_proxy(inner: &Inner) -> ProxyData {
    inner
        .adapter
        .proxy_for(meta_cb_identity(), &inner.config.callback_host)
}

/// Re-issue every callback registration. Errors other than a lost
/// connection are logged and ignored (e.g. a server stopped meanwhile).
async fn reregister_all(inner: &Inner, meta: &Meta) -> Result<(), MumbleError> {
    if let Err(e) = meta.add_callback(&meta_cb_proxy(inner)).await {
        if e.is_connection_lost() {
            return Err(e);
        }
        tracing::warn!("meta callback re-registration failed: {e}");
    }
    let ids: Vec<i32> = inner.registered.read().unwrap().iter().copied().collect();
    for id in ids {
        match meta.server(id).add_callback(&server_cb_proxy(inner, id)).await {
            Ok(()) => {}
            Err(e) if e.is_connection_lost() => return Err(e),
            Err(MumbleError::ServerBooted) | Err(MumbleError::NoSuchServer) => {
                // Not running; it will be re-registered on `started`.
            }
            Err(e) => tracing::warn!(server = id, "callback re-registration failed: {e}"),
        }
    }
    Ok(())
}

fn server_cb_proxy(inner: &Inner, id: i32) -> ProxyData {
    inner
        .adapter
        .proxy_for(server_cb_identity(id), &inner.config.callback_host)
}

/// Register a `ServerCallback` for `id`, creating the servant on first use.
async fn register_server(
    inner: &Inner,
    meta: &Meta,
    raw_tx: &mpsc::UnboundedSender<Event>,
    id: i32,
) -> Result<(), MumbleError> {
    let fresh = inner.registered.write().unwrap().insert(id);
    if fresh {
        inner.adapter.add(
            server_cb_identity(id),
            Arc::new(ServerCallbackServant::new(id, raw_tx.clone())),
        );
    }
    meta.server(id).add_callback(&server_cb_proxy(inner, id)).await
}

async fn connect_and_register(
    inner: &Inner,
    raw_tx: &mpsc::UnboundedSender<Event>,
) -> Result<(Live, Vec<i32>), MumbleError> {
    let cfg = &inner.config;
    let conn = Connection::connect_with(&cfg.host, cfg.port, cfg.connection.clone()).await?;
    let meta = Meta::new(conn.clone(), cfg.secret.as_deref()).await?;
    meta.add_callback(&meta_cb_proxy(inner)).await?;
    let booted = meta.get_booted_servers().await?;
    let mut ok = Vec::with_capacity(booted.len());
    for id in booted {
        match register_server(inner, &meta, raw_tx, id).await {
            Ok(()) => ok.push(id),
            Err(e) if e.is_connection_lost() => return Err(e),
            Err(e) => {
                // e.g. the server stopped between the two calls.
                tracing::warn!(server = id, "could not register callback: {e}");
            }
        }
    }
    Ok((Live { meta, conn }, ok))
}

async fn supervise(
    inner: Arc<Inner>,
    raw_tx: mpsc::UnboundedSender<Event>,
    mut raw_rx: mpsc::UnboundedReceiver<Event>,
    out: mpsc::UnboundedSender<ClientEvent>,
) {
    let cfg = inner.config.clone();
    let mut backoff = cfg.reconnect_min;
    loop {
        // --- connect phase -------------------------------------------------
        let (live, booted) = match connect_and_register(&inner, &raw_tx).await {
            Ok(x) => x,
            Err(e) => {
                tracing::warn!(peer = %format!("{}:{}", cfg.host, cfg.port), "mumble ice connect failed: {e}; retry in {backoff:?}");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(cfg.reconnect_max);
                continue;
            }
        };
        backoff = cfg.reconnect_min;
        let version = live.meta.version();
        let conn = live.conn.clone();
        let meta = live.meta.clone();
        *inner.live.write().unwrap() = Some(live);
        tracing::info!(%version, callback_port = inner.adapter.port(), "connected to mumble ice, {} server(s) booted", booted.len());
        if out
            .send(ClientEvent::Connected {
                version,
                booted: booted.clone(),
            })
            .is_err()
        {
            return; // consumer gone
        }

        // --- steady state --------------------------------------------------
        let mut hb = tokio::time::interval(cfg.heartbeat);
        hb.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        hb.tick().await; // first tick is immediate
        let mut rereg = tokio::time::interval(REREGISTER_EVERY);
        rereg.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        rereg.tick().await;
        let mut health = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                _ = hb.tick() => {
                    // A twoway ping both keeps murmur's idle timer happy and
                    // detects a peer that vanished without a reset.
                    match tokio::time::timeout(PING_TIMEOUT, meta.proxy().ice_ping()).await {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            tracing::warn!("mumble ice ping failed: {e}");
                            conn.close();
                            break;
                        }
                        Err(_) => {
                            tracing::warn!("mumble ice ping timed out; dropping connection");
                            conn.close();
                            break;
                        }
                    }
                }
                _ = rereg.tick() => {
                    if reregister_all(&inner, &meta).await.is_err() {
                        break;
                    }
                }
                _ = health.tick() => {
                    if conn.is_closed() {
                        break;
                    }
                }
                ev = raw_rx.recv() => {
                    let Some(ev) = ev else { return };
                    let forward = match ev {
                        Event::Meta(MetaEvent::Started(id)) => {
                            match register_server(&inner, &meta, &raw_tx, id).await {
                                Ok(()) => Some(ClientEvent::ServerStarted(id)),
                                Err(e) if e.is_connection_lost() => break,
                                Err(e) => {
                                    tracing::warn!(server = id, "callback registration after start failed: {e}");
                                    Some(ClientEvent::ServerStarted(id))
                                }
                            }
                        }
                        Event::Meta(MetaEvent::Stopped(id)) => Some(ClientEvent::ServerStopped(id)),
                        Event::Server { server_id, event } => Some(ClientEvent::Server { server_id, event }),
                    };
                    if let Some(f) = forward {
                        if out.send(f).is_err() {
                            return;
                        }
                    }
                }
            }
        }

        // --- disconnected --------------------------------------------------
        *inner.live.write().unwrap() = None;
        tracing::warn!("mumble ice connection lost; reconnecting");
        if out.send(ClientEvent::Disconnected).is_err() {
            return;
        }
        // Drain events that raced the disconnect; the consumer will resync
        // on Connected anyway.
        while raw_rx.try_recv().is_ok() {}
        tokio::time::sleep(backoff).await;
    }
}
