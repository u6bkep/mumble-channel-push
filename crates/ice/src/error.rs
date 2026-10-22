//! Error types for the Ice client and server.

use crate::protocol::Identity;

/// A remote user exception, decoded from a reply with status `UserException`.
///
/// Ice exceptions are encoded as a chain of slices, most-derived first. For
/// member-less exceptions (all of Mumble's) the chain is the whole payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserException {
    /// Type ids from most-derived to base, e.g.
    /// `["::MumbleServer::InvalidSecretException", "::MumbleServer::MurmurException"]`.
    pub type_ids: Vec<String>,
}

impl UserException {
    pub fn most_derived(&self) -> &str {
        self.type_ids.first().map(String::as_str).unwrap_or("")
    }

    pub fn is_a(&self, type_id: &str) -> bool {
        self.type_ids.iter().any(|t| t == type_id)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum IceError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),

    /// Malformed frame or encoding. The connection is not trustworthy after this.
    #[error("protocol: {0}")]
    Protocol(String),

    #[error("connection closed")]
    ConnectionClosed,

    #[error("request timed out")]
    Timeout,

    #[error("object does not exist: {identity} (op {operation})")]
    ObjectNotExist { identity: Identity, operation: String },

    #[error("facet does not exist: {identity} (op {operation})")]
    FacetNotExist { identity: Identity, operation: String },

    #[error("operation does not exist: {identity} (op {operation})")]
    OperationNotExist { identity: Identity, operation: String },

    /// Server-side Ice runtime exception (e.g. a timeout inside the server).
    #[error("unknown local exception: {0}")]
    UnknownLocal(String),

    /// The servant threw a user exception not declared in the operation's
    /// `throws` clause. Murmur 1.5 does this for several operations.
    #[error("unknown user exception: {0}")]
    UnknownUser(String),

    #[error("unknown exception: {0}")]
    Unknown(String),

    #[error("user exception {}", .0.most_derived())]
    User(UserException),
}

impl IceError {
    pub fn protocol(msg: impl Into<String>) -> Self {
        IceError::Protocol(msg.into())
    }

    /// Convenience: the user exception, if this is one.
    pub fn user(&self) -> Option<&UserException> {
        match self {
            IceError::User(u) => Some(u),
            _ => None,
        }
    }
}
