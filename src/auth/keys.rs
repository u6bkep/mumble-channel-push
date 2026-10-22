//! API keys: `mpa_k_<id>_<secret>`. The table stores only the SHA-256 of the
//! full token. Keys carry a level (read = viewer, admin) and a server scope.

use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use super::{random_urlsafe, sha256_hex, Principal, PrincipalKind, Role, Scope};
use crate::api::ApiError;
use crate::db::now;
use crate::AppState;

pub const SECRET_PREFIX: &str = "mpa_k_";

#[derive(Debug, Clone, Serialize)]
pub struct ApiKeyRow {
    pub id: String,
    pub name: String,
    pub level: String,
    pub servers: serde_json::Value,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub prefix: String,
}

fn new_id() -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..8)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

/// Create a key. Returns the row and the secret (shown once).
pub async fn create(
    state: &AppState,
    name: &str,
    level: Role,
    scope: &Scope,
    expires_at: Option<i64>,
    created_by: &str,
) -> Result<(ApiKeyRow, String), ApiError> {
    let id = new_id();
    let secret = format!("{SECRET_PREFIX}{id}_{}", random_urlsafe(32));
    let hash = sha256_hex(&secret);
    let level_s = match level {
        Role::Viewer => "read",
        Role::Admin => "admin",
    };
    let row = ApiKeyRow {
        id: id.clone(),
        name: name.to_owned(),
        level: level_s.to_owned(),
        servers: scope.to_json(),
        created_at: now(),
        last_used_at: None,
        expires_at,
        prefix: format!("{SECRET_PREFIX}{id}"),
    };
    let (name, scope_db, created_by, created_at) =
        (name.to_owned(), scope.to_db(), created_by.to_owned(), row.created_at);
    state
        .db
        .call(move |c| {
            c.execute(
                "INSERT INTO api_keys (id, name, secret_hash, level, servers, created_at, created_by, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![id, name, hash, level_s, scope_db, created_at, created_by, expires_at],
            )?;
            Ok(())
        })
        .await?;
    Ok((row, secret))
}

pub async fn authenticate(state: &AppState, token: &str) -> Result<Principal, ApiError> {
    let Some(rest) = token.strip_prefix(SECRET_PREFIX) else {
        return Err(ApiError::unauthenticated("malformed API key"));
    };
    let Some((id, _)) = rest.split_once('_') else {
        return Err(ApiError::unauthenticated("malformed API key"));
    };
    let id = id.to_owned();
    let hash = sha256_hex(token);
    let row = state
        .db
        .call(move |c| {
            let t = now();
            let row: Option<(String, String, String, String, Option<i64>, Option<i64>)> = c
                .query_row(
                    "SELECT id, name, secret_hash, level, servers, expires_at, revoked_at FROM api_keys WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
                )
                .optional()?;
            let Some((name, stored_hash, level, servers, expires, revoked)) = row else {
                return Ok(None);
            };
            if stored_hash != hash || revoked.is_some() || expires.map(|e| e < t).unwrap_or(false) {
                return Ok(None);
            }
            c.execute(
                "UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2",
                params![t, id],
            )?;
            Ok(Some((id, name, level, servers, expires)))
        })
        .await?;
    let Some((id, name, level, servers, _expires)) = row else {
        return Err(ApiError::unauthenticated("invalid API key"));
    };
    Ok(Principal {
        kind: PrincipalKind::ApiKey { id },
        name,
        role: Role::parse(&level).unwrap_or(Role::Viewer),
        scope: Scope::from_db(&servers),
    })
}

/// Expiry of a key, if any. `Err` if the key does not exist or is revoked.
pub async fn expires_at(state: &AppState, id: &str) -> Result<Option<i64>, ApiError> {
    let id = id.to_owned();
    let row = state
        .db
        .call(move |c| {
            c.query_row(
                "SELECT expires_at FROM api_keys WHERE id = ?1 AND revoked_at IS NULL",
                params![id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()
        })
        .await?;
    row.ok_or_else(|| ApiError::unauthenticated("invalid API key"))
}

/// True if the key still exists, is not revoked and has not expired.
pub async fn is_live(state: &AppState, id: &str) -> bool {
    match expires_at(state, id).await {
        Ok(exp) => exp.map(|e| e >= now()).unwrap_or(true),
        Err(_) => false,
    }
}

pub async fn list(state: &AppState) -> Result<Vec<ApiKeyRow>, ApiError> {
    Ok(state
        .db
        .call(|c| {
            let mut st = c.prepare(
                "SELECT id, name, level, servers, created_at, last_used_at, expires_at FROM api_keys
                 WHERE revoked_at IS NULL ORDER BY created_at DESC",
            )?;
            let rows = st
                .query_map([], |r| {
                    let id: String = r.get(0)?;
                    let servers: String = r.get(3)?;
                    Ok(ApiKeyRow {
                        prefix: format!("{SECRET_PREFIX}{id}"),
                        id,
                        name: r.get(1)?,
                        level: r.get(2)?,
                        servers: Scope::from_db(&servers).to_json(),
                        created_at: r.get(4)?,
                        last_used_at: r.get(5)?,
                        expires_at: r.get(6)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?)
}

pub async fn revoke(state: &AppState, id: &str) -> Result<bool, ApiError> {
    let id = id.to_owned();
    Ok(state
        .db
        .call(move |c| {
            let n = c.execute(
                "UPDATE api_keys SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL",
                params![now(), id],
            )?;
            // Kiosk sessions minted from this key die with it.
            c.execute(
                "DELETE FROM sessions WHERE sub = ?1 OR sub LIKE ?2",
                params![super::kiosk::kiosk_sub(&id), format!("{}:%", super::kiosk::kiosk_sub(&id))],
            )?;
            Ok(n > 0)
        })
        .await?)
}
