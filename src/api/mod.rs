//! `/api/v1`: error contract, router, and helpers shared by handlers.

pub mod audit;
pub mod bans;
pub mod certificate;
pub mod channels;
pub mod config;
pub mod events;
pub mod keys;
pub mod live_sessions;
pub mod log;
pub mod me;
pub mod registrations;
pub mod servers;
pub mod sessions;

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use mumble_ice::{MumbleError, Server};
use serde_json::{json, Value};

use crate::auth::Principal;
use crate::AppState;

/// The error shape every non-2xx `/api/v1` response carries (design D.1).
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: json!({}),
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = details;
        self
    }

    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", msg)
    }
    pub fn unauthenticated(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthenticated", msg)
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", msg)
    }
    pub fn csrf(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "csrf", msg)
    }
    pub fn not_found(resource: &str, msg: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", msg)
            .with_details(json!({ "resource": resource }))
    }
    pub fn server_stopped(sid: i32) -> Self {
        Self::new(
            StatusCode::CONFLICT,
            "server_stopped",
            format!("Server {sid} is not running"),
        )
    }
    pub fn server_running(sid: i32) -> Self {
        Self::new(
            StatusCode::CONFLICT,
            "server_running",
            format!("Server {sid} is running"),
        )
    }
    pub fn stale(current_etag: &str) -> Self {
        Self::new(StatusCode::PRECONDITION_FAILED, "stale", "resource changed")
            .with_details(json!({ "etag": current_etag }))
    }
    pub fn precondition_required() -> Self {
        Self::new(
            StatusCode::PRECONDITION_REQUIRED,
            "precondition_required",
            "If-Match header required",
        )
    }
    /// 422 with per-field messages.
    pub fn invalid_input(fields: Value) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, "invalid_input", "invalid input")
            .with_details(json!({ "fields": fields }))
    }
    pub fn invalid_field(field: &str, msg: impl Into<String>) -> Self {
        Self::invalid_input(json!({ field: msg.into() }))
    }
    pub fn unprocessable(code: &'static str, msg: impl Into<String>) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, code, msg)
    }
    pub fn daemon_unavailable() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "daemon_unavailable",
            "not connected to the Mumble server",
        )
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", msg)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = json!({
            "error": { "code": self.code, "message": self.message, "details": self.details }
        });
        (self.status, Json(body)).into_response()
    }
}

impl From<MumbleError> for ApiError {
    fn from(e: MumbleError) -> Self {
        use MumbleError::*;
        match e {
            ServerBooted => Self::new(
                StatusCode::CONFLICT,
                "server_stopped",
                "operation needs a running server (or the server is already in that state)",
            ),
            NoSuchServer => Self::not_found("server", "no such virtual server"),
            InvalidSession => Self::not_found("session", "session not found"),
            InvalidChannel => Self::unprocessable("invalid_channel", "invalid channel"),
            InvalidUser => Self::not_found("registration", "registration not found"),
            NestingLimit => Self::unprocessable("nesting_limit", "channel nesting limit reached"),
            InvalidInputData => Self::unprocessable("invalid_certificate", "certificate or key rejected"),
            InvalidSecret => Self::new(
                StatusCode::BAD_GATEWAY,
                "ice_error",
                "Ice secret rejected by the Mumble server",
            )
            .with_details(json!({ "exception": "InvalidSecretException" })),
            ServerFailure => Self::new(StatusCode::BAD_GATEWAY, "server_failure", "server failure"),
            WriteOnly => Self::unprocessable("invalid_input", "write-only configuration key"),
            InvalidTexture => Self::invalid_field("avatar", "invalid texture"),
            ReadOnlyMode => Self::new(StatusCode::CONFLICT, "read_only", "server database is read-only"),
            Ice(ice::IceError::Timeout) => {
                Self::new(StatusCode::GATEWAY_TIMEOUT, "ice_timeout", "Mumble server did not answer in time")
            }
            Ice(ice::IceError::ConnectionClosed) | Ice(ice::IceError::Io(_)) => Self::daemon_unavailable(),
            OtherException(u) => Self::new(StatusCode::BAD_GATEWAY, "ice_error", u.most_derived().to_owned())
                .with_details(json!({ "exception": u.most_derived() })),
            other => Self::new(StatusCode::BAD_GATEWAY, "ice_error", other.to_string())
                .with_details(json!({ "exception": format!("{other:?}") })),
        }
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        tracing::error!("database error: {e}");
        Self::internal("database error")
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

impl AppState {
    /// A `Server` handle for `sid`, after checking the principal's scope and
    /// that the daemon connection is up. Does not check that the server
    /// exists or is running.
    pub fn scoped_server(&self, who: &Principal, sid: i32) -> ApiResult<Server> {
        who.require_server(sid)?;
        self.client.server(sid).ok_or_else(ApiError::daemon_unavailable)
    }

    /// Like `scoped_server`, but also requires the server to be running
    /// according to the mirror.
    pub fn running_server(&self, who: &Principal, sid: i32) -> ApiResult<Server> {
        let s = self.scoped_server(who, sid)?;
        if !self.mirror.exists(sid) {
            return Err(ApiError::not_found("server", format!("Server {sid} not found")));
        }
        if !self.mirror.is_running(sid) {
            return Err(ApiError::server_stopped(sid));
        }
        Ok(s)
    }

    pub fn meta(&self) -> ApiResult<mumble_ice::Meta> {
        self.client.meta().ok_or_else(ApiError::daemon_unavailable)
    }
}

/// Parse `If-Match` for whole-document writes.
pub fn if_match(headers: &axum::http::HeaderMap, current: &str) -> ApiResult<()> {
    let Some(v) = headers.get(axum::http::header::IF_MATCH) else {
        return Err(ApiError::precondition_required());
    };
    let v = v.to_str().map_err(|_| ApiError::bad_request("bad If-Match"))?;
    if v.trim() == "*" {
        return Ok(());
    }
    let matches = v
        .split(',')
        .map(|s| s.trim().trim_start_matches("W/").trim_matches('"'))
        .any(|s| s == current);
    if matches {
        Ok(())
    } else {
        Err(ApiError::stale(current))
    }
}

/// Short content hash used as an ETag.
pub fn etag_of(bytes: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(&sha2::Sha256::digest(bytes)[..8])
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me", get(me::get_me))
        .route("/sessions", get(sessions::list))
        .route("/sessions/:id", delete(sessions::revoke))
        .route("/keys", get(keys::list).post(keys::create))
        .route("/keys/:id", delete(keys::revoke))
        .route("/audit", get(audit::list))
        .route("/daemon", get(servers::daemon))
        .route("/servers", get(servers::list).post(servers::create))
        .route("/servers/port-suggestion", get(servers::port_suggestion))
        .route("/servers/:sid", get(servers::get_one).delete(servers::delete_one))
        .route("/servers/:sid/start", post(servers::start))
        .route("/servers/:sid/stop", post(servers::stop))
        .route("/servers/:sid/restart", post(servers::restart))
        .route("/servers/:sid/superuser-password", post(servers::superuser_password))
        .route("/servers/:sid/message", post(servers::message))
        .route("/servers/:sid/tree", get(servers::tree))
        .route("/events", get(events::stream))
        .merge(channels::routes())
        .merge(live_sessions::routes())
        .merge(registrations::routes())
        .merge(bans::routes())
        .merge(config::routes())
        .merge(certificate::routes())
        .merge(log::routes())
}
