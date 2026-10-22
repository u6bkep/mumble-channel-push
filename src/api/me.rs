use axum::{extract::State, Json};
use serde_json::{json, Value};

use crate::auth::{Principal, PrincipalKind};
use crate::AppState;

pub async fn get_me(State(state): State<AppState>, who: Principal) -> Json<Value> {
    let (sub, key_id) = match &who.kind {
        PrincipalKind::Session { sub, .. } | PrincipalKind::Jwt { sub } => (Some(sub.clone()), None),
        PrincipalKind::ApiKey { id } => (None, Some(id.clone())),
        PrincipalKind::Dev => (None, None),
    };
    let session_expires_at = match &who.kind {
        PrincipalKind::Session { id, .. } => crate::auth::sessions::expires_at(&state, id).await,
        _ => None,
    };
    Json(json!({
        "principal": {
            "kind": who.kind_str(),
            "name": who.name,
            "sub": sub,
            "key_id": key_id,
        },
        "role": who.role.as_str(),
        "servers": who.scope.to_json(),
        "session_expires_at": session_expires_at,
        "public_origin": state.config.public_url,
    }))
}
