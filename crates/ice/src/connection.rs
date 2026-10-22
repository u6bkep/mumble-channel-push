//! Client-side connection: one TCP stream, request-id multiplexing, a reader
//! task delivering replies to waiting callers.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};

use crate::encoding::InputStream;
use crate::error::IceError;
use crate::protocol::{
    decode_reply_status, encode_request, Header, RequestHeader, DEFAULT_MAX_MESSAGE_SIZE,
    HEADER_LEN, MSG_CLOSE_CONNECTION, MSG_REPLY, MSG_REQUEST, MSG_VALIDATE_CONNECTION,
};

type Pending = Arc<Mutex<HashMap<i32, oneshot::Sender<Result<Vec<u8>, IceError>>>>>;

/// Read one complete message (header + body) from `stream`.
pub(crate) async fn read_message<R: AsyncReadExt + Unpin>(
    stream: &mut R,
    max_size: usize,
) -> Result<(Header, Vec<u8>), IceError> {
    let mut hb = [0u8; HEADER_LEN];
    stream.read_exact(&mut hb).await?;
    let header = Header::decode(&hb, max_size)?;
    let mut body = vec![0u8; header.size - HEADER_LEN];
    stream.read_exact(&mut body).await?;
    Ok((header, body))
}

#[derive(Debug, Clone)]
pub struct ConnectionConfig {
    pub connect_timeout: Duration,
    pub request_timeout: Duration,
    pub max_message_size: usize,
}

impl Default for ConnectionConfig {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            max_message_size: DEFAULT_MAX_MESSAGE_SIZE,
        }
    }
}

/// A connection to an Ice server. Cheap to clone via `Arc`; all methods take
/// `&self`. Once the peer closes or an error occurs, every call fails with
/// `ConnectionClosed` and the owner should reconnect.
#[derive(Debug)]
pub struct Connection {
    writer: mpsc::UnboundedSender<Vec<u8>>,
    pending: Pending,
    next_id: AtomicI32,
    closed: Arc<AtomicBool>,
    config: ConnectionConfig,
    peer: String,
}

impl Connection {
    pub async fn connect(host: &str, port: u16) -> Result<Arc<Self>, IceError> {
        Self::connect_with(host, port, ConnectionConfig::default()).await
    }

    pub async fn connect_with(
        host: &str,
        port: u16,
        config: ConnectionConfig,
    ) -> Result<Arc<Self>, IceError> {
        let peer = format!("{host}:{port}");
        let stream = tokio::time::timeout(config.connect_timeout, TcpStream::connect(&peer))
            .await
            .map_err(|_| IceError::Timeout)??;
        stream.set_nodelay(true)?;
        let (mut rd, mut wr) = stream.into_split();

        // The server speaks first: a ValidateConnection header.
        let (hdr, _) = tokio::time::timeout(
            config.connect_timeout,
            read_message(&mut rd, config.max_message_size),
        )
        .await
        .map_err(|_| IceError::Timeout)??;
        if hdr.message_type != MSG_VALIDATE_CONNECTION {
            return Err(IceError::protocol(format!(
                "expected ValidateConnection, got message type {}",
                hdr.message_type
            )));
        }

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();

        let (closed_tx, mut closed_rx) = tokio::sync::watch::channel(false);

        // Writer task. Ends when the sender side is dropped or the reader
        // declares the connection dead.
        {
            let closed = closed.clone();
            let peer = peer.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        msg = rx.recv() => {
                            let Some(msg) = msg else { break };
                            if let Err(e) = wr.write_all(&msg).await {
                                tracing::debug!(%peer, "ice write failed: {e}");
                                break;
                            }
                        }
                        _ = closed_rx.changed() => break,
                    }
                }
                closed.store(true, Ordering::SeqCst);
                let _ = wr.shutdown().await;
            });
        }

        // Reader task.
        {
            let pending = pending.clone();
            let closed = closed.clone();
            let peer = peer.clone();
            let max = config.max_message_size;
            tokio::spawn(async move {
                loop {
                    match read_message(&mut rd, max).await {
                        Ok((hdr, body)) => match hdr.message_type {
                            MSG_REPLY => {
                                if body.len() < 4 {
                                    tracing::warn!(%peer, "short reply");
                                    break;
                                }
                                let id = i32::from_le_bytes(body[..4].try_into().unwrap());
                                let sender = pending.lock().unwrap().remove(&id);
                                match sender {
                                    Some(s) => {
                                        let _ = s.send(Ok(body));
                                    }
                                    None => tracing::debug!(%peer, id, "reply for unknown request"),
                                }
                            }
                            MSG_VALIDATE_CONNECTION => {}
                            MSG_CLOSE_CONNECTION => {
                                tracing::debug!(%peer, "server closed ice connection");
                                break;
                            }
                            MSG_REQUEST => {
                                // Bidirectional requests are not supported; ignore.
                                tracing::debug!(%peer, "ignoring inbound request on client connection");
                            }
                            t => {
                                tracing::warn!(%peer, "unexpected message type {t}");
                                break;
                            }
                        },
                        Err(e) => {
                            if !closed.load(Ordering::SeqCst) {
                                tracing::debug!(%peer, "ice read ended: {e}");
                            }
                            break;
                        }
                    }
                }
                closed.store(true, Ordering::SeqCst);
                let _ = closed_tx.send(true);
                let waiting: Vec<_> = pending.lock().unwrap().drain().collect();
                for (_, s) in waiting {
                    let _ = s.send(Err(IceError::ConnectionClosed));
                }
            });
        }

        Ok(Arc::new(Self {
            writer: tx,
            pending,
            next_id: AtomicI32::new(1),
            closed,
            config,
            peer,
        }))
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst) || self.writer.is_closed()
    }

    pub fn peer(&self) -> &str {
        &self.peer
    }

    /// Send a twoway request and wait for the reply. On success returns the
    /// reply's parameter encapsulation bytes (out params then return value).
    pub async fn invoke(
        &self,
        mut hdr: RequestHeader,
        params_encaps: &[u8],
    ) -> Result<Vec<u8>, IceError> {
        if self.is_closed() {
            return Err(IceError::ConnectionClosed);
        }
        // Request id 0 means oneway and negative ids are reserved; skip them
        // on wraparound.
        let id = loop {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            if id > 0 {
                break id;
            }
            self.next_id.store(1, Ordering::Relaxed);
        };
        hdr.request_id = id;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let msg = encode_request(&hdr, params_encaps);
        if self.writer.send(msg).is_err() || self.is_closed() {
            // Re-check after inserting: the reader may have drained `pending`
            // between our first check and the insert.
            self.pending.lock().unwrap().remove(&id);
            return Err(IceError::ConnectionClosed);
        }
        let body = match tokio::time::timeout(self.config.request_timeout, rx).await {
            Ok(Ok(r)) => r?,
            Ok(Err(_)) => return Err(IceError::ConnectionClosed),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                return Err(IceError::Timeout);
            }
        };
        let mut input = InputStream::new(&body[4..]);
        let encaps = decode_reply_status(&mut input)?;
        Ok(encaps.to_vec())
    }

    /// Send a oneway request (no reply).
    pub fn invoke_oneway(&self, mut hdr: RequestHeader, params_encaps: &[u8]) -> Result<(), IceError> {
        if self.is_closed() {
            return Err(IceError::ConnectionClosed);
        }
        hdr.request_id = 0;
        let msg = encode_request(&hdr, params_encaps);
        self.writer
            .send(msg)
            .map_err(|_| IceError::ConnectionClosed)
    }

    /// Send a ValidateConnection frame, which Ice peers treat as an ACM
    /// heartbeat. Keeps murmur's idle-timeout (60 s by default) from closing
    /// the connection.
    pub fn heartbeat(&self) -> Result<(), IceError> {
        if self.is_closed() {
            return Err(IceError::ConnectionClosed);
        }
        self.writer
            .send(Header::control(MSG_VALIDATE_CONNECTION).to_vec())
            .map_err(|_| IceError::ConnectionClosed)
    }

    /// Politely close: send CloseConnection and drop the writer.
    pub fn close(&self) {
        let _ = self
            .writer
            .send(Header::control(MSG_CLOSE_CONNECTION).to_vec());
        self.closed.store(true, Ordering::SeqCst);
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}
