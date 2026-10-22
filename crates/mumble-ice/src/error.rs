//! Errors from the Mumble control interface, mapped from Ice user exceptions.

use ice::{IceError, UserException};

#[derive(Debug, thiserror::Error)]
pub enum MumbleError {
    #[error("invalid session")]
    InvalidSession,
    #[error("invalid channel")]
    InvalidChannel,
    #[error("invalid server")]
    InvalidServer,
    /// Server is not running (or already running, for `start`).
    #[error("server not booted (or already booted)")]
    ServerBooted,
    #[error("server failure")]
    ServerFailure,
    #[error("invalid user")]
    InvalidUser,
    #[error("invalid texture")]
    InvalidTexture,
    #[error("invalid callback")]
    InvalidCallback,
    #[error("invalid Ice secret")]
    InvalidSecret,
    #[error("channel nesting limit reached")]
    NestingLimit,
    #[error("write-only configuration key")]
    WriteOnly,
    #[error("invalid input data")]
    InvalidInputData,
    /// 1.6+
    #[error("invalid listener")]
    InvalidListener,
    /// 1.6+
    #[error("server is in read-only mode")]
    ReadOnlyMode,
    /// 1.6+
    #[error("internal server error")]
    InternalError,
    /// A `MumbleServer` exception we don't model, or one from another module.
    #[error("server exception {}", .0.most_derived())]
    OtherException(UserException),
    /// The virtual server id does not exist in the database.
    #[error("no such virtual server")]
    NoSuchServer,
    #[error("ice: {0}")]
    Ice(IceError),
}

impl MumbleError {
    /// Map a `MumbleServer::*Exception` type id (with or without the leading
    /// `::`) to a variant, if known.
    fn from_type_id(tid: &str) -> Option<Self> {
        let short = tid
            .trim_start_matches("::")
            .trim_start_matches("MumbleServer::")
            .trim_start_matches("Murmur::");
        Some(match short {
            "InvalidSessionException" => MumbleError::InvalidSession,
            "InvalidChannelException" => MumbleError::InvalidChannel,
            "InvalidServerException" => MumbleError::InvalidServer,
            "ServerBootedException" => MumbleError::ServerBooted,
            "ServerFailureException" => MumbleError::ServerFailure,
            "InvalidUserException" => MumbleError::InvalidUser,
            "InvalidTextureException" => MumbleError::InvalidTexture,
            "InvalidCallbackException" => MumbleError::InvalidCallback,
            "InvalidSecretException" => MumbleError::InvalidSecret,
            "NestingLimitException" => MumbleError::NestingLimit,
            "WriteOnlyException" => MumbleError::WriteOnly,
            "InvalidInputDataException" => MumbleError::InvalidInputData,
            "InvalidListenerException" => MumbleError::InvalidListener,
            "ReadOnlyModeException" => MumbleError::ReadOnlyMode,
            "InternalErrorException" => MumbleError::InternalError,
            _ => return None,
        })
    }

    pub fn is_secret(&self) -> bool {
        matches!(self, MumbleError::InvalidSecret)
    }

    /// True if the error means the connection is unusable and the caller
    /// should reconnect.
    pub fn is_connection_lost(&self) -> bool {
        matches!(
            self,
            MumbleError::Ice(IceError::ConnectionClosed)
                | MumbleError::Ice(IceError::Io(_))
                | MumbleError::Ice(IceError::Protocol(_))
        )
    }
}

impl From<IceError> for MumbleError {
    fn from(e: IceError) -> Self {
        match e {
            IceError::User(u) => match MumbleError::from_type_id(u.most_derived()) {
                Some(m) => m,
                None => MumbleError::OtherException(u),
            },
            IceError::ObjectNotExist { .. } => MumbleError::NoSuchServer,
            // Fallback for an UnknownUserException reply that carries a
            // type id in its text. Note: murmur 1.5.735 sends the exceptions
            // its slice does not declare (listener ops, sendWelcomeMessage)
            // as ordinary user-exception replies, which take the `User`
            // branch above; slice-generated stubs are what usually rewrite
            // those into UnknownUserException client-side.
            IceError::UnknownUser(ref msg) => {
                let candidate = msg
                    .split(|c: char| c.is_whitespace() || c == '\'' || c == '"' || c == '\n')
                    .find(|w| w.contains("Exception"));
                match candidate.and_then(MumbleError::from_type_id) {
                    Some(m) => m,
                    None => MumbleError::Ice(e),
                }
            }
            other => MumbleError::Ice(other),
        }
    }
}

pub type Result<T> = std::result::Result<T, MumbleError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_user_exceptions() {
        let e = IceError::User(UserException {
            type_ids: vec![
                "::MumbleServer::InvalidSecretException".into(),
                "::MumbleServer::MurmurException".into(),
            ],
        });
        assert!(matches!(MumbleError::from(e), MumbleError::InvalidSecret));
        let e = IceError::UnknownUser(
            "MumbleServer::InvalidSessionException\n   at ...".into(),
        );
        assert!(matches!(MumbleError::from(e), MumbleError::InvalidSession));
        let e = IceError::User(UserException {
            type_ids: vec!["::Other::Thing".into()],
        });
        assert!(matches!(MumbleError::from(e), MumbleError::OtherException(_)));
    }
}
