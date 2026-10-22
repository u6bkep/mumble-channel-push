//! Daemon info, server list, server lifecycle, tree snapshot (design D.4, D.5 tree).

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::mirror;
use crate::AppState;

pub async fn daemon(State(state): State<AppState>, _who: Principal) -> Json<Value> {
    Json(state.mirror.daemon_json())
}

pub async fn list(State(state): State<AppState>, who: Principal) -> Json<Value> {
    let ids = state.mirror.server_ids(&who.scope, !who.is_admin());
    let servers: Vec<Value> = ids
        .into_iter()
        .filter_map(|sid| state.mirror.summary_json(sid))
        .collect();
    Json(json!({ "servers": servers }))
}

pub async fn get_one(State(state): State<AppState>, who: Principal, Path(sid): Path<i32>) -> ApiResult<Json<Value>> {
    who.require_server(sid)?;
    let s = state
        .mirror
        .summary_json(sid)
        .ok_or_else(|| ApiError::not_found("server", format!("Server {sid} not found")))?;
    if !who.is_admin() && !state.mirror.is_running(sid) {
        return Err(ApiError::not_found("server", format!("Server {sid} not found")));
    }
    Ok(Json(s))
}

pub async fn tree(State(state): State<AppState>, who: Principal, Path(sid): Path<i32>) -> ApiResult<Json<Value>> {
    who.require_server(sid)?;
    state
        .mirror
        .snapshot_json(sid, who.is_admin())
        .map(Json)
        .ok_or_else(|| ApiError::not_found("server", format!("Server {sid} not found")))
}

pub async fn port_suggestion(State(state): State<AppState>, who: Principal) -> ApiResult<Json<Value>> {
    who.require_daemon_admin()?;
    let defaults = state.mirror.defaults();
    let base: i32 = defaults
        .get("port")
        .and_then(|p| p.parse().ok())
        .unwrap_or(64738);
    let max_port = state
        .mirror
        .server_ids(&who.scope, false)
        .into_iter()
        .filter_map(|sid| state.mirror.conf(sid).map(|c| c.port))
        .max();
    let next_id = state.mirror.server_ids(&who.scope, false).into_iter().max().unwrap_or(0) + 1;
    let port = max_port.map(|p| p + 1).unwrap_or(base + next_id - 1);
    Ok(Json(json!({ "port": port })))
}

#[derive(Deserialize)]
pub struct CreateServer {
    name: Option<String>,
    port: Option<i32>,
    welcometext: Option<String>,
    superuser_password: Option<String>,
    #[serde(default = "default_true")]
    start: bool,
    #[serde(default = "default_true")]
    boot: bool,
}

fn default_true() -> bool {
    true
}

pub fn generate_password() -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..16)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

pub async fn create(
    State(state): State<AppState>,
    who: Principal,
    Json(body): Json<CreateServer>,
) -> ApiResult<Response> {
    who.require_daemon_admin()?;
    let meta = state.meta()?;
    let server = meta.new_server().await?;
    let sid = server.server_id();
    if let Some(name) = body.name.as_deref().filter(|n| !n.trim().is_empty()) {
        server.set_conf("registername", name.trim()).await?;
    }
    if let Some(port) = body.port {
        if !(1..=65535).contains(&port) {
            return Err(ApiError::invalid_field("port", "must be 1-65535"));
        }
        server.set_conf("port", &port.to_string()).await?;
    }
    if let Some(w) = body.welcometext.as_deref() {
        server.set_conf("welcometext", w).await?;
    }
    server
        .set_conf("boot", if body.boot { "true" } else { "false" })
        .await?;
    let password = body
        .superuser_password
        .filter(|p| !p.is_empty())
        .unwrap_or_else(generate_password);
    server.set_superuser_password(&password).await?;
    state.audit.record(&who, "server.create", Some(sid), "");

    let mut start_error: Option<Value> = None;
    if body.start {
        match server.start().await {
            Ok(()) => {}
            Err(e) => {
                let ae = ApiError::from(e);
                start_error = Some(json!({ "code": ae.code, "message": ae.message }));
            }
        }
    }
    let running = body.start && start_error.is_none();
    mirror::resync(&state.mirror, &state.client, sid, running).await?;
    let summary = state.mirror.summary_json(sid).unwrap_or(Value::Null);
    let mut out = json!({ "server": summary, "superuser_password": password });
    if let Some(e) = start_error {
        out["start_error"] = e;
    }
    Ok((StatusCode::CREATED, Json(out)).into_response())
}

#[derive(Deserialize)]
pub struct DeleteQuery {
    #[serde(default)]
    stop_first: bool,
}

pub async fn delete_one(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    axum::extract::Query(q): axum::extract::Query<DeleteQuery>,
) -> ApiResult<StatusCode> {
    who.require_daemon_admin()?;
    let server = state.scoped_server(&who, sid)?;
    if !state.mirror.exists(sid) {
        return Err(ApiError::not_found("server", format!("Server {sid} not found")));
    }
    if state.mirror.is_running(sid) {
        if !q.stop_first {
            return Err(ApiError::server_running(sid));
        }
        server.stop().await?;
    }
    server.delete().await?;
    state.mirror.remove_server(sid);
    state.audit.record(&who, "server.delete", Some(sid), "");
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
pub struct StartBody {
    #[serde(default)]
    set_boot: bool,
}

pub async fn start(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    body: Option<Json<StartBody>>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    let body = body.map(|b| b.0).unwrap_or_default();
    if state.mirror.is_running(sid) {
        return Err(ApiError::server_running(sid));
    }
    server.start().await?;
    if body.set_boot {
        server.set_conf("boot", "").await?; // default is true
    }
    state.audit.record(&who, "server.start", Some(sid), "");
    mirror::resync(&state.mirror, &state.client, sid, true).await?;
    Ok(Json(state.mirror.summary_json(sid).unwrap_or(Value::Null)))
}

#[derive(Deserialize, Default)]
pub struct StopBody {
    message: Option<String>,
    #[serde(default)]
    set_boot_false: bool,
}

pub async fn stop(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    body: Option<Json<StopBody>>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let body = body.map(|b| b.0).unwrap_or_default();
    if let Some(msg) = body.message.as_deref().filter(|m| !m.trim().is_empty()) {
        let _ = server.send_message_channel(0, true, msg).await;
    }
    server.stop().await?;
    if body.set_boot_false {
        server.set_conf("boot", "false").await?;
        state.mirror.set_override(sid, "boot", Some("false"), false);
    }
    state.audit.record(&who, "server.stop", Some(sid), "");
    state.mirror.mark_stopped(sid);
    Ok(Json(state.mirror.summary_json(sid).unwrap_or(Value::Null)))
}

#[derive(Deserialize, Default)]
pub struct RestartBody {
    message: Option<String>,
}

pub async fn restart(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    body: Option<Json<RestartBody>>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    let body = body.map(|b| b.0).unwrap_or_default();
    if state.mirror.is_running(sid) {
        if let Some(msg) = body.message.as_deref().filter(|m| !m.trim().is_empty()) {
            let _ = server.send_message_channel(0, true, msg).await;
        }
        server.stop().await?;
        state.mirror.mark_stopped(sid);
    }
    server.start().await?;
    state.audit.record(&who, "server.restart", Some(sid), "");
    mirror::resync(&state.mirror, &state.client, sid, true).await?;
    Ok(Json(state.mirror.summary_json(sid).unwrap_or(Value::Null)))
}

#[derive(Deserialize, Default)]
pub struct SuperuserBody {
    password: Option<String>,
}

pub async fn superuser_password(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    body: Option<Json<SuperuserBody>>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    let password = body
        .and_then(|b| b.0.password)
        .filter(|p| !p.is_empty())
        .unwrap_or_else(generate_password);
    server.set_superuser_password(&password).await?;
    state.audit.record(&who, "server.superuser_password", Some(sid), "");
    Ok(Json(json!({ "password": password })))
}

#[derive(Deserialize)]
pub struct MessageBody {
    text: String,
    #[serde(default)]
    channel: i32,
    #[serde(default = "default_true")]
    tree: bool,
}

pub async fn message(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    Json(body): Json<MessageBody>,
) -> ApiResult<StatusCode> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    if body.text.trim().is_empty() {
        return Err(ApiError::invalid_field("text", "message is empty"));
    }
    server
        .send_message_channel(body.channel, body.tree, &body.text)
        .await?;
    state.audit.record(&who, "server.message", Some(sid), format!("channel={} tree={}", body.channel, body.tree));
    Ok(StatusCode::NO_CONTENT)
}
