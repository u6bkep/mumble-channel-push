//! The frozen channel-viewer endpoints (design D.10):
//!   GET /servers      -> {"servers": [int]}
//!   GET /:sid         -> {"name", "root"} with ETag / 304
//!   GET /listen/:sid  -> SSE, one full tree per change

use std::convert::Infallible;

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Json, Response,
    },
};
use serde_json::json;
use tokio::sync::{broadcast::error::RecvError, mpsc};
use tokio_stream::wrappers::ReceiverStream;

use crate::auth::Principal;
use crate::mirror::StreamEvent;
use crate::AppState;

fn not_found(sid: i32) -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": format!("Server {sid} not found") })),
    )
        .into_response()
}

pub async fn servers(State(state): State<AppState>, who: Principal) -> Json<serde_json::Value> {
    let mut ids = state.mirror.server_ids(&who.scope, true);
    ids.sort_unstable();
    Json(json!({ "servers": ids }))
}

pub async fn tree(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    headers: HeaderMap,
) -> Response {
    if !who.scope.contains(sid) || !state.mirror.is_running(sid) {
        return not_found(sid);
    }
    let Some(etag) = state.mirror.legacy_hash(sid) else {
        return not_found(sid);
    };
    if let Some(inm) = headers.get(header::IF_NONE_MATCH) {
        if inm.as_bytes() == etag.as_bytes() {
            return StatusCode::NOT_MODIFIED.into_response();
        }
    }
    let Some(body) = state.mirror.legacy_tree(sid) else {
        return not_found(sid);
    };
    let mut r = Json(body).into_response();
    let h = r.headers_mut();
    h.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=0, must-revalidate"),
    );
    r
}

pub async fn listen(State(state): State<AppState>, who: Principal, Path(sid): Path<i32>) -> Response {
    if !who.scope.contains(sid) || !state.mirror.exists(sid) {
        return not_found(sid);
    }
    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(64);
    let mirror = state.mirror.clone();
    let mut sub = mirror.subscribe();
    let state = state.clone();
    tokio::spawn(async move {
        let send_tree = |tx: mpsc::Sender<Result<Event, Infallible>>| {
            let mirror = mirror.clone();
            async move {
                match mirror.legacy_tree(sid) {
                    Some(t) => tx.send(Ok(Event::default().data(t.to_string()))).await.is_ok(),
                    None => false,
                }
            }
        };
        if !send_tree(tx.clone()).await {
            return;
        }
        // A quiet server would otherwise never notice a gone client or a
        // revoked credential.
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(15));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            let recv = tokio::select! {
                r = sub.recv() => r,
                _ = tick.tick() => {
                    if !crate::auth::still_valid(&state, &who).await {
                        return;
                    }
                    if tx.send(Ok(Event::default().comment("ka"))).await.is_err() {
                        return;
                    }
                    continue;
                }
            };
            match recv {
                Ok(ev) => {
                    let relevant = match ev {
                        StreamEvent::Daemon { .. } | StreamEvent::Invalidate { .. } => false,
                        StreamEvent::ServerRemoved { sid: s } => {
                            if s == sid {
                                return;
                            }
                            false
                        }
                        other => other.sid() == Some(sid),
                    };
                    if relevant && !send_tree(tx.clone()).await {
                        return;
                    }
                }
                Err(RecvError::Lagged(_)) => {
                    if !send_tree(tx.clone()).await {
                        return;
                    }
                }
                Err(RecvError::Closed) => return,
            }
        }
    });
    Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::default())
        .into_response()
}
