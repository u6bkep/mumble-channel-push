//! Server-side browser sessions. The cookie holds a random id; the table
//! stores its SHA-256, so a leaked database does not yield usable cookies.
//!
//! A session has two clocks. `expires_at` slides: `last_seen_at` is bumped at
//! most once per 5 minutes and `expires_at` moves with it, so an idle session
//! lapses after the configured TTL. `deadline` is fixed at creation and is
//! the latest the session may ever be extended to: the absolute maximum age,
//! or sooner for a session that must not outlive something else (a kiosk
//! session and its API key).
//!
//! The cookie is issued once, with a lifetime up to `deadline`. It is only a
//! handle: this table decides whether the session is still good. Tying the
//! cookie to the sliding TTL instead would end an active session after one
//! TTL, since nothing re-issues the cookie when the row slides.

use axum::http::request::Parts;
use rusqlite::{params, Connection, OptionalExtension};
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

/// What to mint a session for.
pub struct SessionSpec<'a> {
    pub sub: &'a str,
    pub name: &'a str,
    pub role: Role,
    pub scope: &'a Scope,
    pub user_agent: &'a str,
    pub ip: &'a str,
    /// Unix time the session must not outlive, if sooner than the
    /// configured maximum age.
    pub not_after: Option<i64>,
}

/// A freshly minted session.
pub struct NewSession {
    /// The cookie value. Only its hash is stored.
    pub cookie: String,
    /// Unix time past which the session cannot be extended.
    pub deadline: i64,
}

impl NewSession {
    /// How long the browser should keep the cookie: until the deadline.
    pub fn cookie_max_age(&self) -> std::time::Duration {
        std::time::Duration::from_secs((self.deadline - now()).max(0) as u64)
    }
}

/// Configured session lifetimes, in seconds.
#[derive(Debug, Clone, Copy)]
struct Lifetimes {
    /// Sliding (idle) lifetime.
    ttl: i64,
    /// Absolute maximum age.
    max_age: i64,
}

impl Lifetimes {
    fn of(state: &AppState) -> Self {
        Self {
            ttl: state.config.session_ttl.as_secs() as i64,
            max_age: state.config.session_max_age.as_secs() as i64,
        }
    }
}

struct InsertRow {
    id: String,
    sub: String,
    name: String,
    role: &'static str,
    servers: String,
    user_agent: String,
    ip: String,
    not_after: Option<i64>,
}

/// Insert a session row at time `t` and return its deadline.
fn insert(c: &Connection, row: &InsertRow, life: Lifetimes, t: i64) -> rusqlite::Result<i64> {
    let max = t + life.max_age;
    let deadline = row.not_after.map_or(max, |n| n.min(max));
    let expires = (t + life.ttl).min(deadline);
    c.execute(
        "INSERT INTO sessions (id, sub, name, role, servers, created_at, last_seen_at, expires_at, deadline, user_agent, ip)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10)",
        params![row.id, row.sub, row.name, row.role, row.servers, t, expires, deadline, row.user_agent, row.ip],
    )?;
    // Opportunistic cleanup.
    c.execute("DELETE FROM sessions WHERE expires_at < ?1", params![t])?;
    Ok(deadline)
}

/// The identity a live session carries.
struct Live {
    sub: String,
    name: String,
    role: String,
    servers: String,
}

/// Look up session `id` at time `t`. A live session is returned and, if it
/// has not been touched for a while, slid forward. A lapsed one is deleted.
fn check(c: &Connection, id: &str, ip: &str, life: Lifetimes, t: i64) -> rusqlite::Result<Option<Live>> {
    struct Clocks {
        last_seen: i64,
        expires: i64,
        created: i64,
        deadline: i64,
    }
    let row = c
        .query_row(
            "SELECT sub, name, role, servers, last_seen_at, expires_at, created_at, deadline FROM sessions WHERE id = ?1",
            params![id],
            |r| {
                let live = Live {
                    sub: r.get(0)?,
                    name: r.get(1)?,
                    role: r.get(2)?,
                    servers: r.get(3)?,
                };
                let clocks = Clocks {
                    last_seen: r.get(4)?,
                    expires: r.get(5)?,
                    created: r.get(6)?,
                    deadline: r.get(7)?,
                };
                Ok((live, clocks))
            },
        )
        .optional()?;
    let Some((live, at)) = row else {
        return Ok(None);
    };
    // The stored deadline, tightened by the maximum age as configured now,
    // so lowering CVP_SESSION_MAX_DAYS also applies to existing sessions.
    // Either way a revoked group membership cannot persist forever.
    let hard = at.deadline.min(at.created + life.max_age);
    if at.expires < t || hard < t {
        c.execute("DELETE FROM sessions WHERE id = ?1", params![id])?;
        return Ok(None);
    }
    if t - at.last_seen > TOUCH_INTERVAL {
        c.execute(
            "UPDATE sessions SET last_seen_at = ?1, expires_at = ?2, ip = ?3 WHERE id = ?4",
            params![t, (t + life.ttl).min(hard), ip, id],
        )?;
    }
    Ok(Some(live))
}

/// Create a session.
pub async fn create(state: &AppState, spec: SessionSpec<'_>) -> Result<NewSession, ApiError> {
    let cookie = format!("s_{}", random_urlsafe(32));
    let row = InsertRow {
        id: sha256_hex(&cookie),
        sub: spec.sub.to_owned(),
        name: spec.name.to_owned(),
        role: spec.role.as_str(),
        servers: spec.scope.to_db(),
        user_agent: spec.user_agent.chars().take(256).collect(),
        ip: spec.ip.to_owned(),
        not_after: spec.not_after,
    };
    let life = Lifetimes::of(state);
    let deadline = state.db.call(move |c| insert(c, &row, life, now())).await?;
    Ok(NewSession { cookie, deadline })
}

pub async fn authenticate(state: &AppState, cookie: &str, parts: &Parts) -> Result<Principal, ApiError> {
    let id = sha256_hex(cookie);
    let life = Lifetimes::of(state);
    let ip = client_ip(parts);
    let row = {
        let id = id.clone();
        state.db.call(move |c| check(c, &id, &ip, life, now())).await?
    };
    let Some(live) = row else {
        return Err(ApiError::unauthenticated("session expired"));
    };
    Ok(Principal {
        kind: PrincipalKind::Session { id, sub: live.sub },
        name: live.name,
        role: Role::parse(&live.role).unwrap_or(Role::Viewer),
        scope: Scope::from_db(&live.servers),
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

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400;
    const LIFE: Lifetimes = Lifetimes {
        ttl: 90 * DAY,
        max_age: 365 * DAY,
    };

    fn row(id: &str, not_after: Option<i64>) -> InsertRow {
        InsertRow {
            id: id.to_owned(),
            sub: "sub".into(),
            name: "name".into(),
            role: "viewer",
            servers: "*".into(),
            user_agent: String::new(),
            ip: String::new(),
            not_after,
        }
    }

    fn db() -> crate::db::Db {
        crate::db::Db::open_in_memory().unwrap()
    }

    fn expires(c: &Connection, id: &str) -> i64 {
        c.query_row("SELECT expires_at FROM sessions WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn active_session_slides_up_to_the_deadline() {
        db().with(|c| {
            let t0 = 1_000_000;
            assert_eq!(insert(c, &row("a", None), LIFE, t0)?, t0 + 365 * DAY);
            assert_eq!(expires(c, "a"), t0 + 90 * DAY);

            // Used every 60 days: outlives the 90-day TTL...
            for n in 1..=6 {
                let t = t0 + n * 60 * DAY;
                assert!(check(c, "a", "", LIFE, t)?.is_some(), "day {}", n * 60);
            }
            // ...sliding stops at the deadline...
            assert_eq!(expires(c, "a"), t0 + 365 * DAY);
            // ...and the session ends there however recently it was used.
            assert!(check(c, "a", "", LIFE, t0 + 365 * DAY + 1)?.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn idle_session_lapses_after_the_ttl() {
        db().with(|c| {
            let t0 = 1_000_000;
            insert(c, &row("a", None), LIFE, t0)?;
            assert!(check(c, "a", "", LIFE, t0 + 90 * DAY + 1)?.is_none());
            // Lapsed rows are deleted, not left to be revived.
            assert!(check(c, "a", "", LIFE, t0 + 1)?.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn not_after_caps_creation_and_sliding() {
        db().with(|c| {
            let t0 = 1_000_000;
            let key_expiry = t0 + 10 * DAY;
            assert_eq!(insert(c, &row("k", Some(key_expiry)), LIFE, t0)?, key_expiry);
            assert_eq!(expires(c, "k"), key_expiry);
            // A touch must not slide it past the key's expiry.
            assert!(check(c, "k", "", LIFE, t0 + 5 * DAY)?.is_some());
            assert_eq!(expires(c, "k"), key_expiry);
            assert!(check(c, "k", "", LIFE, key_expiry + 1)?.is_none());

            // A far-off not_after does not extend past the maximum age.
            assert_eq!(insert(c, &row("far", Some(t0 + 9_999 * DAY)), LIFE, t0)?, t0 + 365 * DAY);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn lowering_the_max_age_applies_to_existing_sessions() {
        db().with(|c| {
            let t0 = 1_000_000;
            insert(c, &row("a", None), LIFE, t0)?;
            let shorter = Lifetimes {
                ttl: 90 * DAY,
                max_age: 30 * DAY,
            };
            assert!(check(c, "a", "", shorter, t0 + 29 * DAY)?.is_some());
            assert!(check(c, "a", "", shorter, t0 + 31 * DAY)?.is_none());
            Ok(())
        })
        .unwrap();
    }
}
