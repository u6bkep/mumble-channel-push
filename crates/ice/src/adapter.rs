//! Server side: an object adapter that accepts connections and dispatches
//! requests to servants. This is what receives murmur's callbacks.
//!
//! Murmur invokes callbacks as oneway requests over fresh connections (it
//! uses `connectionCached(false)`), so each accepted connection gets its own
//! task and oneway requests get no reply.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::connection::read_message;
use crate::encoding::{InputStream, OutputStream, ProxyData};
use crate::error::IceError;
use crate::protocol::{
    encode_reply, Header, Identity, OpMode, ReplyStatus, RequestHeader,
    MSG_CLOSE_CONNECTION, MSG_REQUEST, MSG_VALIDATE_CONNECTION,
};

/// Inbound connections idle longer than this are closed.
pub const INBOUND_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Concurrent inbound connections accepted at once; the rest wait.
pub const MAX_INBOUND_CONNECTIONS: usize = 64;
/// Default message limit for inbound (callback) traffic. Murmur's own
/// `Ice.MessageSizeMax` is 1 MiB, so nothing legitimate is larger.
pub const DEFAULT_INBOUND_MESSAGE_SIZE: usize = 1024 * 1024;

/// Per-request information handed to a servant.
#[derive(Debug, Clone)]
pub struct Current {
    pub identity: Identity,
    pub operation: String,
    pub mode: OpMode,
    pub context: HashMap<String, String>,
    pub oneway: bool,
    pub peer: SocketAddr,
}

#[derive(Debug, thiserror::Error)]
pub enum DispatchError {
    #[error("operation does not exist")]
    OperationNotExist,
    /// A user exception, as a type-id chain (most-derived first).
    #[error("user exception {}", .0.first().map(String::as_str).unwrap_or(""))]
    User(Vec<String>),
    #[error("decode: {0}")]
    Decode(#[from] IceError),
    #[error("{0}")]
    Unknown(String),
}

/// An object that handles requests. `dispatch` receives the parameter
/// encapsulation already entered; it returns the out-params to be placed in
/// the reply encapsulation (empty for `void`).
pub trait Servant: Send + Sync + 'static {
    /// Type ids this object implements, most-derived first, excluding
    /// `::Ice::Object` (added automatically).
    fn ice_ids(&self) -> Vec<String>;

    fn dispatch(
        &self,
        current: &Current,
        input: &mut InputStream<'_>,
    ) -> Result<OutputStream, DispatchError>;
}

type Servants = Arc<RwLock<HashMap<Identity, Arc<dyn Servant>>>>;

pub struct ObjectAdapter {
    servants: Servants,
    local_addr: SocketAddr,
    accept_task: JoinHandle<()>,
}

impl ObjectAdapter {
    /// Bind and start accepting. `bind_addr` is e.g. `"0.0.0.0:0"` for an
    /// ephemeral port.
    pub async fn bind(bind_addr: &str) -> Result<Self, IceError> {
        Self::bind_with(bind_addr, DEFAULT_INBOUND_MESSAGE_SIZE).await
    }

    pub async fn bind_with(bind_addr: &str, max_message_size: usize) -> Result<Self, IceError> {
        let listener = TcpListener::bind(bind_addr).await?;
        let local_addr = listener.local_addr()?;
        let servants: Servants = Arc::new(RwLock::new(HashMap::new()));
        let s2 = servants.clone();
        let limit = Arc::new(tokio::sync::Semaphore::new(MAX_INBOUND_CONNECTIONS));
        let accept_task = tokio::spawn(async move {
            loop {
                let permit = match limit.clone().acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => return,
                };
                match listener.accept().await {
                    Ok((stream, peer)) => {
                        let servants = s2.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            if let Err(e) =
                                serve_connection(stream, peer, servants, max_message_size).await
                            {
                                tracing::debug!(%peer, "ice inbound connection ended: {e}");
                            }
                        });
                    }
                    Err(e) => {
                        tracing::warn!("ice accept failed: {e}");
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    }
                }
            }
        });
        Ok(Self {
            servants,
            local_addr,
            accept_task,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn port(&self) -> u16 {
        self.local_addr.port()
    }

    pub fn add(&self, identity: Identity, servant: Arc<dyn Servant>) {
        self.servants.write().unwrap().insert(identity, servant);
    }

    pub fn remove(&self, identity: &Identity) -> Option<Arc<dyn Servant>> {
        self.servants.write().unwrap().remove(identity)
    }

    /// Proxy data for a servant in this adapter, as seen from a peer that
    /// reaches us at `advertised_host`.
    pub fn proxy_for(&self, identity: Identity, advertised_host: &str) -> ProxyData {
        ProxyData::tcp(identity, advertised_host, self.port())
    }
}

impl Drop for ObjectAdapter {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

async fn serve_connection(
    mut stream: TcpStream,
    peer: SocketAddr,
    servants: Servants,
    max_message_size: usize,
) -> Result<(), IceError> {
    stream.set_nodelay(true)?;
    stream
        .write_all(&Header::control(MSG_VALIDATE_CONNECTION))
        .await?;
    loop {
        let (hdr, body) = tokio::time::timeout(
            INBOUND_IDLE_TIMEOUT,
            read_message(&mut stream, max_message_size),
        )
        .await
        .map_err(|_| IceError::Timeout)??;
        match hdr.message_type {
            MSG_REQUEST => {
                match handle_request(&body, peer, &servants) {
                    Ok(Some(reply)) => stream.write_all(&reply).await?,
                    Ok(None) => {}
                    // Protocol violation: drop the connection like Ice does.
                    Err(e) => return Err(e),
                }
            }
            MSG_CLOSE_CONNECTION => {
                return Ok(());
            }
            MSG_VALIDATE_CONNECTION => {}
            t => {
                return Err(IceError::protocol(format!(
                    "unsupported inbound message type {t}"
                )));
            }
        }
    }
}

/// Dispatch one request. Returns the reply frame, or `None` for oneway.
/// A malformed request header is an error (the connection is closed).
fn handle_request(body: &[u8], peer: SocketAddr, servants: &Servants) -> Result<Option<Vec<u8>>, IceError> {
    let mut input = InputStream::new(body);
    let hdr = match RequestHeader::read(&mut input) {
        Ok(h) => h,
        Err(e) => {
            tracing::warn!(%peer, "malformed request: {e}");
            return Err(e);
        }
    };
    let oneway = hdr.request_id == 0;
    let current = Current {
        identity: hdr.identity.clone(),
        operation: hdr.operation.clone(),
        mode: hdr.mode,
        context: hdr.context,
        oneway,
        peer,
    };

    let servant = servants.read().unwrap().get(&hdr.identity).cloned();
    let result: Result<OutputStream, ReplyBody> = match servant {
        None => Err(ReplyBody::not_exist(ReplyStatus::ObjectNotExist, &hdr.identity, &hdr.operation)),
        Some(servant) => {
            if !hdr.facet.is_empty() {
                Err(ReplyBody::not_exist(ReplyStatus::FacetNotExist, &hdr.identity, &hdr.operation))
            } else {
                match input.start_encaps() {
                    Err(e) => Err(ReplyBody::unknown_local(&e.to_string())),
                    Ok(encaps) => {
                        let r = dispatch_builtin_or_servant(&*servant, &current, &mut input);
                        let _ = input.end_encaps(encaps);
                        r.map_err(|e| match e {
                            DispatchError::OperationNotExist => ReplyBody::not_exist(
                                ReplyStatus::OperationNotExist,
                                &hdr.identity,
                                &hdr.operation,
                            ),
                            DispatchError::User(ids) => {
                                let mut o = OutputStream::new();
                                let h = o.start_encaps();
                                let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                                o.write_exception_chain(&refs);
                                o.end_encaps(h);
                                ReplyBody {
                                    status: ReplyStatus::UserException,
                                    body: o.into_bytes(),
                                }
                            }
                            DispatchError::Decode(e) => ReplyBody::unknown_local(&e.to_string()),
                            DispatchError::Unknown(s) => ReplyBody {
                                status: ReplyStatus::UnknownException,
                                body: string_body(&s),
                            },
                        })
                    }
                }
            }
        }
    };

    if oneway {
        if let Err(e) = &result {
            tracing::debug!(%peer, op = %hdr.operation, "oneway request failed: {:?}", e.status);
        }
        return Ok(None);
    }

    Ok(Some(match result {
        Ok(out) => {
            let mut o = OutputStream::new();
            let h = o.start_encaps();
            o.write_raw(out.as_slice());
            o.end_encaps(h);
            encode_reply(hdr.request_id, ReplyStatus::Ok, o.as_slice())
        }
        Err(rb) => encode_reply(hdr.request_id, rb.status, &rb.body),
    }))
}

fn dispatch_builtin_or_servant(
    servant: &dyn Servant,
    current: &Current,
    input: &mut InputStream<'_>,
) -> Result<OutputStream, DispatchError> {
    match current.operation.as_str() {
        "ice_isA" => {
            let id = input.read_string()?;
            let ok = id == "::Ice::Object" || servant.ice_ids().iter().any(|t| *t == id);
            let mut o = OutputStream::new();
            o.write_bool(ok);
            Ok(o)
        }
        "ice_ping" => Ok(OutputStream::new()),
        "ice_ids" => {
            let mut ids = servant.ice_ids();
            ids.push("::Ice::Object".to_owned());
            ids.sort();
            let mut o = OutputStream::new();
            o.write_string_seq(&ids);
            Ok(o)
        }
        "ice_id" => {
            let mut o = OutputStream::new();
            o.write_string(servant.ice_ids().first().map(String::as_str).unwrap_or("::Ice::Object"));
            Ok(o)
        }
        _ => servant.dispatch(current, input),
    }
}

struct ReplyBody {
    status: ReplyStatus,
    body: Vec<u8>,
}

impl ReplyBody {
    fn not_exist(status: ReplyStatus, identity: &Identity, operation: &str) -> Self {
        let mut o = OutputStream::new();
        o.write_identity(identity);
        o.write_string_seq(&[]);
        o.write_string(operation);
        Self {
            status,
            body: o.into_bytes(),
        }
    }

    fn unknown_local(msg: &str) -> Self {
        Self {
            status: ReplyStatus::UnknownLocalException,
            body: string_body(msg),
        }
    }
}

fn string_body(s: &str) -> Vec<u8> {
    let mut o = OutputStream::new();
    o.write_string(s);
    o.into_bytes()
}

