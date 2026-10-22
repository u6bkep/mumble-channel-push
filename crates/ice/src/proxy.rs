//! A proxy: an identity bound to a connection, with a request context.

use std::collections::HashMap;
use std::sync::Arc;

use crate::connection::Connection;
use crate::encoding::{InputStream, OutputStream};
use crate::error::IceError;
use crate::protocol::{Identity, OpMode, RequestHeader};

#[derive(Debug, Clone)]
pub struct Proxy {
    conn: Arc<Connection>,
    identity: Identity,
    context: HashMap<String, String>,
}

impl Proxy {
    pub fn new(conn: Arc<Connection>, identity: Identity) -> Self {
        Self {
            conn,
            identity,
            context: HashMap::new(),
        }
    }

    /// Same connection and context, different identity.
    pub fn with_identity(&self, identity: Identity) -> Self {
        Self {
            conn: self.conn.clone(),
            identity,
            context: self.context.clone(),
        }
    }

    pub fn with_context(mut self, context: HashMap<String, String>) -> Self {
        self.context = context;
        self
    }

    pub fn set_context(&mut self, key: &str, value: &str) {
        self.context.insert(key.to_owned(), value.to_owned());
    }

    pub fn identity(&self) -> &Identity {
        &self.identity
    }

    pub fn connection(&self) -> &Arc<Connection> {
        &self.conn
    }

    fn header(&self, operation: &str, mode: OpMode) -> RequestHeader {
        RequestHeader {
            request_id: 0,
            identity: self.identity.clone(),
            facet: Vec::new(),
            operation: operation.to_owned(),
            mode,
            context: self.context.clone(),
        }
    }

    /// Invoke `operation`. `write` encodes the in-params into the
    /// encapsulation; `read` decodes the out-params and return value from
    /// the reply encapsulation (already entered).
    pub async fn invoke<R>(
        &self,
        operation: &str,
        mode: OpMode,
        write: impl FnOnce(&mut OutputStream),
        read: impl FnOnce(&mut InputStream<'_>) -> Result<R, IceError>,
    ) -> Result<R, IceError> {
        let mut out = OutputStream::new();
        let h = out.start_encaps();
        write(&mut out);
        out.end_encaps(h);
        let reply = self
            .conn
            .invoke(self.header(operation, mode), out.as_slice())
            .await?;
        let mut input = InputStream::new(&reply);
        let h = input.start_encaps()?;
        let r = read(&mut input)?;
        input.end_encaps(h)?;
        Ok(r)
    }

    /// Invoke an operation with no out-params and no return value.
    pub async fn invoke_void(
        &self,
        operation: &str,
        mode: OpMode,
        write: impl FnOnce(&mut OutputStream),
    ) -> Result<(), IceError> {
        self.invoke(operation, mode, write, |_| Ok(())).await
    }

    pub fn invoke_oneway(
        &self,
        operation: &str,
        mode: OpMode,
        write: impl FnOnce(&mut OutputStream),
    ) -> Result<(), IceError> {
        let mut out = OutputStream::new();
        let h = out.start_encaps();
        write(&mut out);
        out.end_encaps(h);
        self.conn
            .invoke_oneway(self.header(operation, mode), out.as_slice())
    }

    // --- built-in Object operations ----------------------------------------

    pub async fn ice_is_a(&self, type_id: &str) -> Result<bool, IceError> {
        self.invoke(
            "ice_isA",
            OpMode::Nonmutating,
            |o| o.write_string(type_id),
            |i| i.read_bool(),
        )
        .await
    }

    pub async fn ice_ping(&self) -> Result<(), IceError> {
        self.invoke_void("ice_ping", OpMode::Nonmutating, |_| {}).await
    }

    pub async fn ice_ids(&self) -> Result<Vec<String>, IceError> {
        self.invoke("ice_ids", OpMode::Nonmutating, |_| {}, |i| i.read_string_seq())
            .await
    }

    pub async fn ice_id(&self) -> Result<String, IceError> {
        self.invoke("ice_id", OpMode::Nonmutating, |_| {}, |i| i.read_string())
            .await
    }
}
