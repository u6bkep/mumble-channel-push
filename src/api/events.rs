//! `GET /api/v1/events`: one multiplexed SSE stream per tab (design D.9).

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::time::Duration;

use axum::{
    extract::{Query, State},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{broadcast::error::RecvError, mpsc};
use tokio_stream::wrappers::ReceiverStream;

use crate::auth::Principal;
use crate::mirror::StreamEvent;
use crate::AppState;

#[derive(Deserialize)]
pub struct EventsQuery {
    servers: Option<String>,
}

fn sse(name: &str, data: serde_json::Value) -> Event {
    Event::default().event(name).data(data.to_string())
}

pub async fn stream(
    State(state): State<AppState>,
    who: Principal,
    Query(q): Query<EventsQuery>,
) -> Response {
    let admin = who.is_admin();
    let scope = who.scope.clone();
    let requested: Option<BTreeSet<i32>> = q.servers.as_deref().map(|s| {
        s.split(',')
            .filter_map(|x| x.trim().parse::<i32>().ok())
            .collect()
    });
    let in_subscription = move |sid: i32| -> bool {
        scope.contains(sid) && requested.as_ref().map(|r| r.contains(&sid)).unwrap_or(true)
    };

    let (tx, rx) = mpsc::channel::<Result<Event, Infallible>>(256);
    let mut sub = state.mirror.subscribe();
    let mirror = state.mirror.clone();
    let state = state.clone();

    tokio::spawn(async move {
        let send = |ev: Event| {
            let tx = tx.clone();
            async move { tx.send(Ok(ev)).await.is_ok() }
        };

        // hello + initial snapshots
        let sids: Vec<i32> = mirror
            .server_ids(&who.scope, false)
            .into_iter()
            .filter(|s| in_subscription(*s))
            .collect();
        let hello = json!({
            "protocol": 1,
            "role": who.role.as_str(),
            "servers": sids,
            "daemon": {
                "ice_connected": mirror.is_connected(),
                "version": mirror.version().map(|v| v.to_string()),
            },
        });
        if !send(sse("hello", hello)).await {
            return;
        }
        for sid in &sids {
            if let Some(snap) = mirror.snapshot_json(*sid, admin) {
                if !send(sse("snapshot", snap)).await {
                    return;
                }
            }
        }

        // Browsers never surface SSE comment lines to page code, so the
        // client's liveness watchdog needs a real event as well.
        let mut ka = tokio::time::interval(Duration::from_secs(15));
        ka.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        ka.tick().await;
        loop {
            let recv = tokio::select! {
                r = sub.recv() => r,
                _ = ka.tick() => {
                    // Logout or revocation must end an open stream too.
                    if !crate::auth::still_valid(&state, &who).await {
                        return;
                    }
                    if !send(Event::default().event("ka").data("{}")).await {
                        return;
                    }
                    continue;
                }
            };
            let ev = match recv {
                Ok(ev) => ev,
                Err(RecvError::Lagged(_)) => {
                    // Events were dropped, possibly including daemon state and
                    // server removals: resend hello (the client prunes servers
                    // absent from it) and every snapshot.
                    let sids: Vec<i32> = mirror
                        .server_ids(&who.scope, false)
                        .into_iter()
                        .filter(|s| in_subscription(*s))
                        .collect();
                    let hello = json!({
                        "protocol": 1,
                        "role": who.role.as_str(),
                        "servers": sids,
                        "daemon": {
                            "ice_connected": mirror.is_connected(),
                            "version": mirror.version().map(|v| v.to_string()),
                        },
                    });
                    if !send(sse("hello", hello)).await {
                        return;
                    }
                    for sid in mirror.server_ids(&who.scope, false) {
                        if !in_subscription(sid) {
                            continue;
                        }
                        if let Some(snap) = mirror.snapshot_json(sid, admin) {
                            if !send(sse("snapshot", snap)).await {
                                return;
                            }
                        }
                    }
                    continue;
                }
                Err(RecvError::Closed) => return,
            };
            if let Some(sid) = ev.sid() {
                if !in_subscription(sid) {
                    continue;
                }
            }
            let frame = match ev {
                StreamEvent::Snapshot { sid } => match mirror.snapshot_json(sid, admin) {
                    Some(s) => sse("snapshot", s),
                    None => continue,
                },
                StreamEvent::Server { sid } => match mirror.summary_json(sid) {
                    Some(s) => sse("server", json!({ "sid": sid, "server": s })),
                    None => continue,
                },
                StreamEvent::ServerRemoved { sid } => sse("server_removed", json!({ "sid": sid })),
                StreamEvent::Channel { sid, rev, channel } => sse(
                    "channel",
                    json!({ "sid": sid, "rev": rev, "channel": crate::mirror::live_channel_json(&channel) }),
                ),
                StreamEvent::ChannelRemoved { sid, rev, id } => {
                    sse("channel_removed", json!({ "sid": sid, "rev": rev, "id": id }))
                }
                StreamEvent::User { sid, rev, user, cause } => sse(
                    "user",
                    json!({ "sid": sid, "rev": rev, "user": mirror.user_json(sid, &user, admin), "cause": cause }),
                ),
                StreamEvent::UserRemoved { sid, rev, session } => {
                    sse("user_removed", json!({ "sid": sid, "rev": rev, "session": session }))
                }
                StreamEvent::Invalidate { sid, resource, id } => {
                    if !admin {
                        continue;
                    }
                    sse("invalidate", json!({ "sid": sid, "resource": resource, "id": id }))
                }
                StreamEvent::Daemon { connected } => sse("daemon", json!({ "ice_connected": connected })),
            };
            if !send(frame).await {
                return;
            }
        }
    });

    Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)).text("ka"))
        .into_response()
}
