//! Authentication and authorization.
//!
//! A request is authenticated by one of:
//! - the `cvp_session` cookie: an opaque id for a server-side session created
//!   by the OIDC login flow ([`oidc`]);
//! - `Authorization: Bearer mpa_k_...`: an API key ([`keys`]);
//! - `Authorization: Bearer <JWT>`: an Authentik access token, for existing
//!   client_credentials dashboards.
//!
//! Every path yields a [`Principal`] with a [`Role`] and a server [`Scope`].
//! Cookie-authenticated mutating requests must also pass the CSRF check.

pub mod keys;
pub mod kiosk;
pub mod oidc;
pub mod sessions;

use std::collections::BTreeSet;

use axum::{
    async_trait,
    extract::FromRequestParts,
    http::{header, request::Parts, Method},
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use serde::{Deserialize, Serialize};

use crate::api::ApiError;
use crate::AppState;

pub const SESSION_COOKIE: &str = "cvp_session";
pub const CSRF_HEADER: &str = "x-requested-with";
pub const CSRF_VALUE: &str = "mpa";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Admin,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Viewer => "viewer",
            Role::Admin => "admin",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "viewer" | "read" => Some(Role::Viewer),
            "admin" => Some(Role::Admin),
            _ => None,
        }
    }
}

/// Which virtual servers a principal may see.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    All,
    Servers(BTreeSet<i32>),
}

impl Scope {
    pub fn contains(&self, sid: i32) -> bool {
        match self {
            Scope::All => true,
            Scope::Servers(s) => s.contains(&sid),
        }
    }

    pub fn is_all(&self) -> bool {
        matches!(self, Scope::All)
    }

    /// True if `other` is within this scope.
    pub fn covers(&self, other: &Scope) -> bool {
        match (self, other) {
            (Scope::All, _) => true,
            (Scope::Servers(_), Scope::All) => false,
            (Scope::Servers(a), Scope::Servers(b)) => b.is_subset(a),
        }
    }

    /// DB / JSON representation: `"*"` or a JSON array.
    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Scope::All => serde_json::Value::String("*".into()),
            Scope::Servers(s) => serde_json::Value::Array(
                s.iter().map(|v| serde_json::Value::from(*v)).collect(),
            ),
        }
    }

    pub fn to_db(&self) -> String {
        self.to_json().to_string()
    }

    pub fn from_json(v: &serde_json::Value) -> Option<Self> {
        match v {
            serde_json::Value::String(s) if s == "*" => Some(Scope::All),
            serde_json::Value::Array(a) => {
                let mut set = BTreeSet::new();
                for x in a {
                    set.insert(x.as_i64()? as i32);
                }
                Some(Scope::Servers(set))
            }
            _ => None,
        }
    }

    pub fn from_db(s: &str) -> Self {
        if s == "*" {
            return Scope::All;
        }
        serde_json::from_str::<serde_json::Value>(s)
            .ok()
            .and_then(|v| Scope::from_json(&v))
            .unwrap_or_else(|| Scope::Servers(BTreeSet::new()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrincipalKind {
    /// Browser session; `id` is the session row id (hash of the cookie).
    Session { id: String, sub: String },
    ApiKey { id: String },
    Jwt { sub: String },
    /// `CVP_DEV_INSECURE_ADMIN=1`.
    Dev,
}

#[derive(Debug, Clone)]
pub struct Principal {
    pub kind: PrincipalKind,
    pub name: String,
    pub role: Role,
    pub scope: Scope,
}

impl Principal {
    pub fn is_admin(&self) -> bool {
        self.role == Role::Admin
    }

    pub fn is_session(&self) -> bool {
        matches!(self.kind, PrincipalKind::Session { .. } | PrincipalKind::Dev)
    }

    pub fn kind_str(&self) -> &'static str {
        match self.kind {
            PrincipalKind::Session { .. } => "session",
            PrincipalKind::ApiKey { .. } => "api_key",
            PrincipalKind::Jwt { .. } => "jwt",
            PrincipalKind::Dev => "dev",
        }
    }

    /// Short label for the audit log.
    pub fn audit_label(&self) -> String {
        format!("{}:{}", self.kind_str(), self.name)
    }

    pub fn require_admin(&self) -> Result<(), ApiError> {
        if self.is_admin() {
            Ok(())
        } else {
            Err(ApiError::forbidden("admin role required"))
        }
    }

    /// Admin with scope `*`.
    pub fn require_daemon_admin(&self) -> Result<(), ApiError> {
        self.require_admin()?;
        if self.scope.is_all() {
            Ok(())
        } else {
            Err(ApiError::forbidden("daemon-level access requires all-servers scope"))
        }
    }

    pub fn require_session(&self) -> Result<(), ApiError> {
        if self.is_session() {
            Ok(())
        } else {
            Err(ApiError::forbidden("browser session required"))
        }
    }

    /// Out-of-scope servers are reported as not found, so their existence
    /// does not leak.
    pub fn require_server(&self, sid: i32) -> Result<(), ApiError> {
        if self.scope.contains(sid) {
            Ok(())
        } else {
            Err(ApiError::not_found("server", format!("Server {sid} not found")))
        }
    }
}

/// Map Authentik groups to a role using the configured groups.
pub fn role_for_groups(cfg: &crate::config::AppConfig, groups: &[String]) -> Option<Role> {
    if let Some(g) = &cfg.admin_group {
        if groups.iter().any(|x| x == g) {
            return Some(Role::Admin);
        }
    }
    match &cfg.required_group {
        Some(g) if !groups.iter().any(|x| x == g) => None,
        _ => Some(Role::Viewer),
    }
}

// ---------------------------------------------------------------------------
// Extractor
// ---------------------------------------------------------------------------

fn bearer(parts: &Parts) -> Option<String> {
    let v = parts.headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = v.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then(|| token.to_owned())
}

fn cookie_value(parts: &Parts) -> Option<String> {
    CookieJar::from_headers(&parts.headers)
        .get(SESSION_COOKIE)
        .map(|c| c.value().to_owned())
        .filter(|v| !v.is_empty())
}

/// Resolve the principal for a request. `None` means no credentials were
/// presented; `Err` means credentials were presented and rejected.
pub async fn authenticate(state: &AppState, parts: &Parts) -> Result<Option<Principal>, ApiError> {
    if state.config.dev_insecure_admin {
        return Ok(Some(Principal {
            kind: PrincipalKind::Dev,
            name: "dev".into(),
            role: Role::Admin,
            scope: Scope::All,
        }));
    }
    if let Some(token) = bearer(parts) {
        if token.starts_with(keys::SECRET_PREFIX) {
            return keys::authenticate(state, &token).await.map(Some);
        }
        return oidc::authenticate_jwt(state, &token).await.map(Some);
    }
    if let Some(cookie) = cookie_value(parts) {
        return sessions::authenticate(state, &cookie, parts).await.map(Some);
    }
    Ok(None)
}

fn csrf_check(state: &AppState, parts: &Parts) -> Result<(), ApiError> {
    if matches!(parts.method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return Ok(());
    }
    let hdr_ok = parts
        .headers
        .get(CSRF_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|v| v == CSRF_VALUE)
        .unwrap_or(false);
    if !hdr_ok {
        return Err(ApiError::csrf("missing X-Requested-With: mpa"));
    }
    if let Some(origin) = parts.headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if !origin.eq_ignore_ascii_case(&state.config.public_url) {
            return Err(ApiError::csrf("origin mismatch"));
        }
    }
    Ok(())
}

/// Re-check that a principal's credential is still valid. Used by
/// long-lived streams, which otherwise outlive logout or revocation.
pub async fn still_valid(state: &AppState, p: &Principal) -> bool {
    match &p.kind {
        PrincipalKind::Session { id, .. } => sessions::is_live(state, id).await,
        PrincipalKind::ApiKey { id } => keys::is_live(state, id).await,
        PrincipalKind::Jwt { .. } | PrincipalKind::Dev => true,
    }
}

/// Axum extractor: authenticated principal, or 401.
#[async_trait]
impl FromRequestParts<AppState> for Principal {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        let p = authenticate(state, parts)
            .await?
            .ok_or_else(|| ApiError::unauthenticated("sign in required"))?;
        if matches!(p.kind, PrincipalKind::Session { .. }) {
            csrf_check(state, parts)?;
        }
        Ok(p)
    }
}

// ---------------------------------------------------------------------------
// Cookies
// ---------------------------------------------------------------------------

/// The session cookie, kept by the browser until the session's deadline.
pub fn session_cookie(session: &sessions::NewSession, secure: bool) -> Cookie<'static> {
    Cookie::build((SESSION_COOKIE.to_owned(), session.cookie.clone()))
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .max_age(time_duration(session.cookie_max_age()))
        .build()
}

pub fn removal_cookie(name: &str) -> Cookie<'static> {
    Cookie::build((name.to_owned(), String::new()))
        .path("/")
        .max_age(time_duration(std::time::Duration::ZERO))
        .build()
}

fn time_duration(d: std::time::Duration) -> time::Duration {
    time::Duration::seconds(d.as_secs() as i64)
}

pub fn random_urlsafe(bytes: usize) -> String {
    use base64::Engine as _;
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

pub fn sha256_hex(s: &str) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(s.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_json_roundtrip() {
        let s = Scope::Servers([1, 3].into_iter().collect());
        assert_eq!(Scope::from_db(&s.to_db()), s);
        assert_eq!(Scope::from_db("*"), Scope::All);
        assert!(Scope::All.covers(&s));
        assert!(!s.covers(&Scope::All));
        assert!(s.covers(&Scope::Servers([1].into_iter().collect())));
        assert!(!s.covers(&Scope::Servers([2].into_iter().collect())));
    }
}
