use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::{sessions, Principal, PrincipalKind};
use crate::AppState;

fn session_ids(who: &Principal) -> ApiResult<(&str, &str)> {
    match &who.kind {
        PrincipalKind::Session { id, sub } => Ok((id, sub)),
        _ => Err(ApiError::forbidden("browser session required")),
    }
}

pub async fn list(State(state): State<AppState>, who: Principal) -> ApiResult<Json<Value>> {
    let (current, sub) = session_ids(&who)?;
    let rows = sessions::list_for(&state, sub).await?;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id,
                "current": r.id == current,
                "created_at": r.created_at,
                "last_seen_at": r.last_seen_at,
                "expires_at": r.expires_at,
                "user_agent": r.user_agent,
                "ip": r.ip,
            })
        })
        .collect();
    Ok(Json(json!({ "sessions": out })))
}

pub async fn revoke(State(state): State<AppState>, who: Principal, Path(id): Path<String>) -> ApiResult<StatusCode> {
    let (current, sub) = session_ids(&who)?;
    if id == "others" {
        sessions::revoke_others(&state, sub, current).await?;
        return Ok(StatusCode::NO_CONTENT);
    }
    if sessions::revoke(&state, sub, &id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("session_login", "no such session"))
    }
}
