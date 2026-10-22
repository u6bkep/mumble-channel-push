//! Kiosk links: `GET /auth/kiosk?key=<API key>&next=/?minimal=true...`
//! exchanges a read-level API key for a long-lived browser session scoped to
//! that key's servers, then redirects into the viewer. Meant for unattended
//! displays that cannot complete an OIDC login. The key appears in the URL
//! once; revoking the key also revokes every session it minted.

use axum::{
    extract::{Query, State},
    http::{request::Parts, StatusCode},
    response::{IntoResponse, Redirect, Response},
};
use axum_extra::extract::CookieJar;
use serde::Deserialize;

use super::oidc::sanitize_next;
use super::{keys, session_cookie, sessions, PrincipalKind, Role};
use crate::AppState;

#[derive(Deserialize)]
pub struct KioskParams {
    key: Option<String>,
    next: Option<String>,
}

/// `sub` used for sessions minted from an API key.
pub fn kiosk_sub(key_id: &str) -> String {
    format!("key:{key_id}")
}

pub async fn auth_kiosk(
    State(state): State<AppState>,
    Query(params): Query<KioskParams>,
    jar: CookieJar,
    req: axum::extract::Request,
) -> Response {
    let Some(key) = params.key.as_deref().filter(|k| !k.is_empty()) else {
        return (StatusCode::BAD_REQUEST, "missing key").into_response();
    };
    let principal = match keys::authenticate(&state, key).await {
        Ok(p) => p,
        Err(e) => return (e.status, e.message).into_response(),
    };
    let PrincipalKind::ApiKey { id } = &principal.kind else {
        return (StatusCode::BAD_REQUEST, "not an API key").into_response();
    };
    if principal.role != Role::Viewer {
        // A kiosk link travels in a URL; never let it carry an admin key.
        return (StatusCode::FORBIDDEN, "kiosk links need a read-level key").into_response();
    }
    let (parts, _) = req.into_parts();
    let parts: Parts = parts;
    let dest = params
        .next
        .as_deref()
        .and_then(sanitize_next)
        .unwrap_or_else(|| "/?minimal=true".to_owned());
    // Never replace a session the browser already has: a kiosk link must
    // not be usable to log an admin out of their own session.
    if let Ok(Some(_)) = super::authenticate(&state, &parts).await {
        return Redirect::to(&dest).into_response();
    }
    // The session cannot outlive the key.
    let ttl = match keys::expires_at(&state, id).await {
        Ok(Some(exp)) => {
            let left = exp - crate::db::now();
            if left <= 0 {
                return (StatusCode::UNAUTHORIZED, "API key expired").into_response();
            }
            state.config.session_ttl.min(std::time::Duration::from_secs(left as u64))
        }
        Ok(None) => state.config.session_ttl,
        Err(e) => return (e.status, e.message).into_response(),
    };
    // Kiosk sessions are always viewers, whatever the key's level. Each
    // gets its own sub so one display cannot list or revoke another.
    let cookie = match sessions::create_with_ttl(
        &state,
        &format!("{}:{}", kiosk_sub(id), super::random_urlsafe(9)),
        &format!("kiosk:{}", principal.name),
        Role::Viewer,
        &principal.scope,
        &sessions::user_agent(&parts),
        &sessions::client_ip(&parts),
        ttl,
    )
    .await
    {
        Ok(c) => c,
        Err(e) => return (e.status, e.message).into_response(),
    };
    tracing::info!(key = %id, "kiosk session minted");
    let jar = jar.add(session_cookie(cookie, state.config.secure_cookies(), ttl));
    (jar, Redirect::to(&dest)).into_response()
}
