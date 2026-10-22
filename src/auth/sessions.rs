//! Server-side browser sessions. The cookie holds a random id; the table
//! stores its SHA-256, so a leaked database does not yield usable cookies.
//! Expiry is sliding: `last_seen_at` is bumped at most once per 5 minutes and
//! `expires_at` moves with it.

use axum::http::request::Parts;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::{random_urlsafe, sha256_hex, Principal, PrincipalKind, Role, Scope};
use crate::api::ApiError;
use crate::db::now;
use crate::AppState;

const TOUCH_INTERVAL: i64 = 300;

#[derive(Debug, Clone, Serialize)]
pub struct SessionRow {
    pub id: String,
    pub created_at: i64,
    pub last_seen_at: i64,
    pub expires_at: i64,
    pub user_agent: String,
    pub ip: String,
}

/// Create a session and return the cookie value.
pub async fn create(
    state: &AppState,
    sub: &str,
    name: &str,
    role: Role,
    scope: &Scope,
    user_agent: &str,
    ip: &str,
) -> Result<String, ApiError> {
    create_with_ttl(state, sub, name, role, scope, user_agent, ip, state.config.session_ttl).await
}

#[allow(clippy::too_many_arguments)]
pub async fn create_with_ttl(
    state: &AppState,
    sub: &str,
    name: &str,
    role: Role,
    scope: &Scope,
    user_agent: &str,
    ip: &str,
    ttl: std::time::Duration,
) -> Result<String, ApiError> {
    let cookie = format!("s_{}", random_urlsafe(32));
    let id = sha256_hex(&cookie);
    let ttl = ttl.as_secs() as i64;
    let (sub, name, role, scope, ua, ip) = (
        sub.to_owned(),
        name.to_owned(),
        role.as_str(),
        scope.to_db(),
        user_agent.chars().take(256).collect::<String>(),
        ip.to_owned(),
    );
    state
        .db
        .call(move |c| {
            let t = now();
            c.execute(
                "INSERT INTO sessions (id, sub, name, role, servers, created_at, last_seen_at, expires_at, user_agent, ip)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9)",
                params![id, sub, name, role, scope, t, t + ttl, ua, ip],
            )?;
            // Opportunistic cleanup.
            c.execute("DELETE FROM sessions WHERE expires_at < ?1", params![t])?;
            Ok(())
        })
        .await?;
    Ok(cookie)
}

pub async fn authenticate(state: &AppState, cookie: &str, parts: &Parts) -> Result<Principal, ApiError> {
    let id = sha256_hex(cookie);
    let ttl = state.config.session_ttl.as_secs() as i64;
    let max_age = state.config.session_max_age.as_secs() as i64;
    let ip = client_ip(parts);
    let row = state
        .db
        .call(move |c| {
            let t = now();
            let row: Option<(String, String, String, String, i64, i64, i64)> = c
                .query_row(
                    "SELECT id, sub, name, role, servers, last_seen_at, expires_at, created_at FROM sessions WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
                )
                .optional()?;
            let Some((sub, name, role, servers, last_seen, expires, created)) = row else {
                return Ok(None);
            };
            // Sliding expiry, bounded by an absolute maximum age so a
            // revoked group membership cannot persist forever.
            if expires < t || t - created > max_age {
                c.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
                return Ok(None);
            }
            if t - last_seen > TOUCH_INTERVAL {
                let new_exp = (t + ttl).min(created + max_age);
                c.execute(
                    "UPDATE sessions SET last_seen_at = ?1, expires_at = ?2, ip = ?3 WHERE id = ?4",
                    params![t, new_exp, ip, id],
                )?;
            }
            Ok(Some((id, sub, name, role, servers)))
        })
        .await?;
    let Some((id, sub, name, role, servers)) = row else {
        return Err(ApiError::unauthenticated("session expired"));
    };
    Ok(Principal {
        kind: PrincipalKind::Session { id, sub },
        name,
        role: Role::parse(&role).unwrap_or(Role::Viewer),
        scope: Scope::from_db(&servers),
    })
}

pub async fn list_for(state: &AppState, sub: &str) -> Result<Vec<SessionRow>, ApiError> {
    let sub = sub.to_owned();
    Ok(state
        .db
        .call(move |c| {
            let mut st = c.prepare(
                "SELECT id, created_at, last_seen_at, expires_at, user_agent, ip FROM sessions
                 WHERE sub = ?1 AND expires_at >= ?2 ORDER BY last_seen_at DESC",
            )?;
            let rows = st
                .query_map(params![sub, now()], |r| {
                    Ok(SessionRow {
                        id: r.get(0)?,
                        created_at: r.get(1)?,
                        last_seen_at: r.get(2)?,
                        expires_at: r.get(3)?,
                        user_agent: r.get(4)?,
                        ip: r.get(5)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?)
}

/// Delete one session by row id. Only the owner's sessions are affected.
pub async fn revoke(state: &AppState, sub: &str, id: &str) -> Result<bool, ApiError> {
    let (sub, id) = (sub.to_owned(), id.to_owned());
    Ok(state
        .db
        .call(move |c| {
            let n = c.execute(
                "DELETE FROM sessions WHERE id = ?1 AND sub = ?2",
                params![id, sub],
            )?;
            Ok(n > 0)
        })
        .await?)
}

/// Delete every session of `sub` except `keep`.
pub async fn revoke_others(state: &AppState, sub: &str, keep: &str) -> Result<usize, ApiError> {
    let (sub, keep) = (sub.to_owned(), keep.to_owned());
    Ok(state
        .db
        .call(move |c| {
            let n = c.execute(
                "DELETE FROM sessions WHERE sub = ?1 AND id != ?2",
                params![sub, keep],
            )?;
            Ok(n)
        })
        .await?)
}

/// True if the session row still exists and is unexpired (used to re-check
/// long-lived streams).
pub async fn is_live(state: &AppState, id: &str) -> bool {
    let id = id.to_owned();
    state
        .db
        .call(move |c| {
            c.query_row(
                "SELECT 1 FROM sessions WHERE id = ?1 AND expires_at >= ?2",
                params![id, now()],
                |_| Ok(()),
            )
            .optional()
        })
        .await
        .map(|r| r.is_some())
        .unwrap_or(false)
}

/// Expiry of a session row, if it exists.
pub async fn expires_at(state: &AppState, id: &str) -> Option<i64> {
    let id = id.to_owned();
    state
        .db
        .call(move |c| {
            c.query_row(
                "SELECT expires_at FROM sessions WHERE id = ?1",
                params![id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
        })
        .await
        .ok()
        .flatten()
}

/// Delete by cookie value (logout).
pub async fn revoke_by_cookie(state: &AppState, cookie: &str) -> Result<(), ApiError> {
    let id = sha256_hex(cookie);
    state
        .db
        .call(move |c| {
            c.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Best-effort client address: first `X-Forwarded-For` hop, else the socket
/// address if the server recorded it in extensions.
pub fn client_ip(parts: &Parts) -> String {
    if let Some(v) = parts.headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = v.split(',').next() {
            return first.trim().to_owned();
        }
    }
    parts
        .extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|c| c.0.ip().to_string())
        .unwrap_or_default()
}

pub fn user_agent(parts: &Parts) -> String {
    parts
        .headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned()
}
