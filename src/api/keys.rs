use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::{keys, Principal, Role, Scope};
use crate::AppState;

pub async fn list(State(state): State<AppState>, who: Principal) -> ApiResult<Json<Value>> {
    who.require_session()?;
    who.require_admin()?;
    Ok(Json(json!({ "keys": keys::list(&state).await? })))
}

#[derive(Deserialize)]
pub struct CreateKey {
    name: String,
    level: String,
    servers: Value,
    #[serde(default)]
    expires_at: Option<i64>,
}

pub async fn create(
    State(state): State<AppState>,
    who: Principal,
    Json(body): Json<CreateKey>,
) -> ApiResult<Response> {
    who.require_session()?;
    who.require_admin()?;
    let name = body.name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err(ApiError::invalid_field("name", "1-64 characters"));
    }
    let level = match body.level.as_str() {
        "read" => Role::Viewer,
        "admin" => Role::Admin,
        _ => return Err(ApiError::invalid_field("level", "read or admin")),
    };
    let scope = Scope::from_json(&body.servers)
        .ok_or_else(|| ApiError::invalid_field("servers", "\"*\" or an array of server ids"))?;
    if !who.scope.covers(&scope) {
        return Err(ApiError::invalid_field("servers", "outside your own scope"));
    }
    if let Some(exp) = body.expires_at {
        if exp <= crate::db::now() {
            return Err(ApiError::invalid_field("expires_at", "must be in the future"));
        }
    }
    let (row, secret) = keys::create(&state, name, level, &scope, body.expires_at, &who.audit_label()).await?;
    state.audit.record(&who, "key.create", None, format!("id={} level={}", row.id, row.level));
    Ok((StatusCode::CREATED, Json(json!({ "key": row, "secret": secret }))).into_response())
}

pub async fn revoke(State(state): State<AppState>, who: Principal, Path(id): Path<String>) -> ApiResult<StatusCode> {
    who.require_session()?;
    who.require_admin()?;
    if keys::revoke(&state, &id).await? {
        state.audit.record(&who, "key.revoke", None, format!("id={id}"));
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found("key", "no such key"))
    }
}
