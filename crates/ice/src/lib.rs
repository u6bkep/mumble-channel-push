//! A minimal native ZeroC Ice implementation: protocol 1.0 over TCP, data
//! encoding 1.1. Enough to drive Mumble's `MumbleServer` interface as a
//! client and to receive its callbacks as a server. No SSL, no locators, no
//! batching, no compression, no sliced-format classes.
//!
//! Layers:
//! - [`encoding`]: byte-level encoders/decoders ([`OutputStream`], [`InputStream`]).
//! - [`protocol`]: message framing, request/reply headers, [`Identity`].
//! - [`connection`]: a client [`Connection`] with request multiplexing.
//! - [`proxy`]: a [`Proxy`] (identity + connection + context) with `invoke`.
//! - [`adapter`]: an [`ObjectAdapter`] that serves [`Servant`]s for callbacks.

pub mod adapter;
pub mod connection;
pub mod encoding;
pub mod error;
pub mod protocol;
pub mod proxy;

pub use adapter::{Current, DispatchError, ObjectAdapter, Servant};
pub use connection::{Connection, ConnectionConfig};
pub use encoding::{Endpoint, InputStream, OutputStream, ProxyData};
pub use error::{IceError, UserException};
pub use protocol::{Identity, OpMode};
pub use proxy::Proxy;
