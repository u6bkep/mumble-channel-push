//! Axum HTTP layer mirroring channel_push.py's Flask routes.
//!   GET /servers      -> list of server ids
//!   GET /<sid>        -> channel tree, with ETag/304
//!   GET /listen/<sid> -> SSE stream of tree updates
//!   GET /, /web       -> static server_viewer.html
//!   GET /favicon.ico, /icons/<file> -> static
//!
//! Static assets are served from ../static (relative to the rust/ crate).

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{sse::{Event, KeepAlive, Sse}, IntoResponse, Json, Response},
    routing::get,
    Router,
};
use futures_util::stream::Stream;
use serde_json::json;
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower_http::services::ServeDir;

use crate::auth::{self, Oidc};
use crate::tracker::Tracker;

#[derive(Clone)]
pub struct AppState {
    pub trackers: Arc<HashMap<i32, Arc<Tracker>>>,
}

pub fn router(state: AppState, static_dir: std::path::PathBuf, oidc: Arc<Oidc>) -> Router {
    let icons_dir = static_dir.join("icons");

    // JSON/SSE API — Bearer (dashboards) or session cookie (browser); 401/403.
    let api = Router::new()
        .route("/servers", get(get_servers))
        .route("/:sid", get(get_server))
        .route("/listen/:sid", get(listen_server))
        .route_layer(axum::middleware::from_fn(auth::api_auth));

    // HTML shell — cookie-only; unauthenticated nav redirects into login.
    let html = Router::new()
        .route("/", get(serve_index))
        .route("/web", get(serve_index))
        .route_layer(axum::middleware::from_fn(auth::browser_auth));

    // Public: login flow + assets needed before/around authentication.
    let public = Router::new()
        .route("/favicon.ico", get(serve_favicon))
        .route("/auth/login", get(auth::auth_login))
        .route("/auth/callback", get(auth::auth_callback))
        .route("/auth/logout", get(auth::auth_logout))
        .nest_service("/icons", ServeDir::new(icons_dir));

    api.merge(html)
        .merge(public)
        .layer(axum::Extension(oidc))
        .layer(axum::Extension(static_dir))
        .with_state(state)
}

async fn get_servers(State(s): State<AppState>) -> Json<serde_json::Value> {
    let mut ids: Vec<i32> = s.trackers.keys().copied().collect();
    ids.sort_unstable();
    Json(json!({ "servers": ids }))
}

async fn get_server(
    State(s): State<AppState>,
    Path(sid): Path<i32>,
    headers: HeaderMap,
) -> Response {
    let Some(tracker) = s.trackers.get(&sid) else {
        return (StatusCode::NOT_FOUND, Json(json!({"error": format!("Server {sid} not found")}))).into_response();
    };

    let etag = tracker.state_hash();
    if let Some(if_none_match) = headers.get(header::IF_NONE_MATCH) {
        if if_none_match.as_bytes() == etag.as_bytes() {
            return StatusCode::NOT_MODIFIED.into_response();
        }
    }

    let tree = tracker.channel_tree();
    let mut response = Json(tree).into_response();
    let h = response.headers_mut();
    h.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=0, must-revalidate"),
    );
    response
}

async fn listen_server(
    State(s): State<AppState>,
    Path(sid): Path<i32>,
) -> Response {
    let Some(tracker) = s.trackers.get(&sid).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({"error": format!("Server {sid} not found")}))).into_response();
    };

    let initial = tracker.channel_tree();
    let initial_json = serde_json::to_string(&initial).unwrap_or_else(|_| "{}".into());
    let rx = tracker.subscribe();

    // Initial event followed by the broadcast stream. Items in the broadcast
    // stream already include the "data: ...\n\n" framing — for axum's SSE
    // helper we strip that and feed the JSON body via Event::data, since axum
    // builds the wire frame for us.
    let initial_event = futures_util::stream::once(async move {
        Ok::<_, Infallible>(Event::default().data(initial_json))
    });
    let updates = BroadcastStream::new(rx).filter_map(|res| {
        let body = res.ok()?;
        // body is "data: <json>\n\n" — strip the framing back to bare json
        let payload = body
            .strip_prefix("data: ")
            .and_then(|s| s.strip_suffix("\n\n"))
            .unwrap_or(body.as_str())
            .to_string();
        Some(Ok::<_, Infallible>(Event::default().data(payload)))
    });
    let stream = initial_event.chain(updates);

    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn serve_index(axum::Extension(dir): axum::Extension<std::path::PathBuf>) -> Response {
    serve_file(&dir.join("server_viewer.html"), "text/html; charset=utf-8").await
}

async fn serve_favicon(axum::Extension(dir): axum::Extension<std::path::PathBuf>) -> Response {
    serve_file(&dir.join("favicon.ico"), "image/x-icon").await
}

async fn serve_file(path: &std::path::Path, content_type: &'static str) -> Response {
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let mut r = bytes.into_response();
            r.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
            r
        }
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

fn _stream_marker<S>(_s: S)
where
    S: Stream<Item = Result<Event, Infallible>>,
{
}
