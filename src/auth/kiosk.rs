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
    // Kiosk sessions are always viewers, whatever the key's level.
    let (parts, _) = req.into_parts();
    let parts: Parts = parts;
    let cookie = match sessions::create(
        &state,
        &kiosk_sub(id),
        &format!("kiosk:{}", principal.name),
        Role::Viewer,
        &principal.scope,
        &sessions::user_agent(&parts),
        &sessions::client_ip(&parts),
    )
    .await
    {
        Ok(c) => c,
        Err(e) => return (e.status, e.message).into_response(),
    };
    tracing::info!(key = %id, "kiosk session minted");
    let jar = jar.add(session_cookie(
        cookie,
        state.config.secure_cookies(),
        state.config.session_ttl,
    ));
    let dest = params
        .next
        .as_deref()
        .and_then(sanitize_next)
        .unwrap_or_else(|| "/?minimal=true".to_owned());
    (jar, Redirect::to(&dest)).into_response()
}
