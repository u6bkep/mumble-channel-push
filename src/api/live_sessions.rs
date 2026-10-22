//! Connected-user sessions (design D.5, except `GET /tree`, which lives in
//! `servers.rs`): inspect, change state, kick, message, register, ban.
//!
//! Mirror upkeep: after `setState` the user is re-read with `getState` and
//! upserted into the mirror immediately, so the response rev is right; the
//! later `userStateChanged` callback is then a no-op. Kicks are left to the
//! `userDisconnected` callback (D.5: "the removal arrives as user_removed").

use std::net::{IpAddr, Ipv6Addr};

use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use mumble_ice::{Ban, Server, User, UserInfo, UserInfoMap};
use serde::Deserialize;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use super::channels::{admin_running_server, parse_body, parse_body_opt};
use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::db::now;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/servers/:sid/sessions/:session",
            get(get_session).patch(patch_session),
        )
        .route("/servers/:sid/sessions/:session/kick", post(kick))
        .route("/servers/:sid/sessions/:session/message", post(message))
        .route("/servers/:sid/sessions/:session/register", post(register))
        .route("/servers/:sid/sessions/:session/ban", post(ban))
}

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

/// murmur's certificate hash: SHA-1 of the leaf DER, lowercase hex.
fn cert_sha1(der: &[u8]) -> String {
    hex::encode(Sha1::digest(der))
}

/// `cert` object of `GET .../sessions/:session`. Parse failures leave the
/// descriptive fields null; `sha1` is always present.
fn cert_json(der: &[u8]) -> Value {
    let sha1 = cert_sha1(der);
    match x509_parser::parse_x509_certificate(der) {
        Ok((_, c)) => json!({
            "sha1": sha1,
            "subject": c.subject().to_string(),
            "issuer": c.issuer().to_string(),
            "self_signed": c.subject().as_raw() == c.issuer().as_raw(),
            "not_after": c.validity().not_after.timestamp(),
        }),
        Err(_) => json!({
            "sha1": sha1, "subject": null, "issuer": null, "self_signed": null, "not_after": null,
        }),
    }
}

/// Leaf certificate hash of a connected session, or `None` if the client
/// presented no certificate.
async fn session_cert_hash(server: &Server, session: i32) -> ApiResult<Option<String>> {
    let chain = server.get_certificate_list(session).await?;
    Ok(chain.first().filter(|d| !d.0.is_empty()).map(|d| cert_sha1(&d.0)))
}

fn no_certificate() -> ApiError {
    ApiError::unprocessable("no_certificate", "the session did not present a client certificate")
}

// Ban JSON shape, ids, etags and the per-server write lock are shared with
// `api/bans.rs` so a ban created from a session is indistinguishable from
// one created through `POST /bans`.
use super::bans::{ban_id, ban_json as bans_ban_json, list_etag as bans_etag, render_address as ban_address, server_lock};

fn ban_json(b: &Ban) -> Value {
    bans_ban_json(b, now())
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// Re-read the user and upsert it into the mirror; returns the rev to report.
async fn refresh_user(state: &AppState, sid: i32, server: &Server, session: i32) -> ApiResult<(u64, User)> {
    let u = server.get_state(session).await?;
    let rev = state
        .mirror
        .upsert_user(sid, u.clone(), "state")
        .or_else(|| state.mirror.rev(sid))
        .unwrap_or(0);
    Ok((rev, u))
}

pub async fn get_session(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    // Fresh state; also corrects the mirror if it drifted.
    let (_, u) = refresh_user(&state, sid, &server, session).await?;
    let chain = server.get_certificate_list(session).await?;
    let cert = chain.first().filter(|d| !d.0.is_empty()).map(|d| cert_json(&d.0));
    Ok(Json(json!({
        "user": state.mirror.user_json(sid, &u, true),
        "comment": u.comment,
        "idle_secs": u.idlesecs,
        "online_secs": u.onlinesecs,
        "bytes_per_sec": u.bytespersec,
        "udp_ping_ms": u.udp_ping,
        "tcp_ping_ms": u.tcp_ping,
        "cert": cert,
        "fetched_at": now(),
    })))
}

#[derive(Deserialize)]
struct PatchBody {
    channel: Option<i32>,
    mute: Option<bool>,
    deaf: Option<bool>,
    priority_speaker: Option<bool>,
    comment: Option<String>,
}

pub async fn patch_session(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: PatchBody = parse_body(&body)?;
    let want_priority = body.priority_speaker == Some(true);
    let mut u = server.get_state(session).await?;
    let before = u.clone();
    if let Some(c) = body.channel {
        u.channel = c;
    }
    if let Some(m) = body.mute {
        u.mute = m;
    }
    if let Some(d) = body.deaf {
        u.deaf = d;
    }
    // murmur's rules: unmute clears deaf, deaf forces mute. Applied here too
    // so the no-op check below is accurate; an explicit
    // `{"mute": false, "deaf": true}` resolves to deaf (and so muted).
    if body.mute == Some(false) && body.deaf != Some(true) {
        u.deaf = false;
    }
    if u.deaf {
        u.mute = true;
    }
    if let Some(p) = body.priority_speaker {
        u.priority_speaker = p;
    }
    if let Some(c) = body.comment {
        u.comment = c;
    }
    if u != before {
        // InvalidChannel (bad target) maps to 422 invalid_channel via From.
        server.set_state(&u).await?;
        // murmur's userEnterChannel clears priority speaker on a channel
        // switch, after setState applied it. Re-apply it after the move when
        // this request asked for it; otherwise keep murmur's clear-on-move.
        if u.channel != before.channel && want_priority {
            let mut moved = server.get_state(session).await?;
            if !moved.priority_speaker {
                moved.priority_speaker = true;
                server.set_state(&moved).await?;
            }
        }
        let mut changed = Vec::new();
        if u.channel != before.channel {
            changed.push(format!("channel={}", u.channel));
        }
        if u.mute != before.mute {
            changed.push(format!("mute={}", u.mute));
        }
        if u.deaf != before.deaf {
            changed.push(format!("deaf={}", u.deaf));
        }
        if u.priority_speaker != before.priority_speaker {
            changed.push(format!("priority_speaker={}", u.priority_speaker));
        }
        if u.comment != before.comment {
            changed.push("comment".to_owned());
        }
        state.audit.record(
            &who,
            "session.update",
            Some(sid),
            format!("session={session} name={} {}", u.name, changed.join(" ")),
        );
    }
    let (rev, u) = refresh_user(&state, sid, &server, session).await?;
    Ok(Json(json!({ "rev": rev, "user": state.mirror.user_json(sid, &u, true) })))
}

#[derive(Deserialize, Default)]
struct KickBody {
    #[serde(default)]
    reason: String,
}

pub async fn kick(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: KickBody = parse_body_opt(&body)?;
    let name = state.mirror.user(sid, session).map(|u| u.name).unwrap_or_default();
    server.kick_user(session, &body.reason).await?;
    state.audit.record(
        &who,
        "session.kick",
        Some(sid),
        format!("session={session} name={name} reason={}", body.reason),
    );
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct MessageBody {
    text: String,
}

pub async fn message(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: MessageBody = parse_body(&body)?;
    if body.text.trim().is_empty() {
        return Err(ApiError::invalid_field("text", "message is empty"));
    }
    server.send_message(session, &body.text).await?;
    state
        .audit
        .record(&who, "session.message", Some(sid), format!("session={session}"));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
struct RegisterBody {
    /// Defaults to the session's current name.
    name: Option<String>,
}

pub async fn register(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Response> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: RegisterBody = parse_body_opt(&body)?;
    let u = server.get_state(session).await?;
    if u.userid >= 0 {
        return Err(ApiError::invalid_field(
            "session",
            format!("session is already registered as user {}", u.userid),
        ));
    }
    let name = body.name.unwrap_or(u.name).trim().to_owned();
    if name.is_empty() {
        return Err(ApiError::invalid_field("name", "name is empty"));
    }
    let hash = session_cert_hash(&server, session).await?.ok_or_else(no_certificate)?;
    let info: UserInfoMap = [(UserInfo::Name, name.clone()), (UserInfo::Hash, hash)]
        .into_iter()
        .collect();
    let uid = server.register_user(&info).await.map_err(|e| match e {
        mumble_ice::MumbleError::InvalidUser => ApiError::invalid_field(
            "name",
            "name rejected: it does not match the server's username pattern or is already taken",
        ),
        e => e.into(),
    })?;
    state.audit.record(
        &who,
        "session.register",
        Some(sid),
        format!("session={session} uid={uid} name={name}"),
    );
    state.mirror.invalidate(sid, "registrations", None);
    Ok((StatusCode::CREATED, Json(json!({ "uid": uid }))).into_response())
}

#[derive(Deserialize)]
struct BanBody {
    #[serde(default)]
    by_address: bool,
    /// In the address family's own terms; default /32 (IPv4) or /128 (IPv6).
    address_prefix: Option<u8>,
    #[serde(default)]
    by_cert: bool,
    /// Defaults to the session's name.
    name: Option<String>,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    duration: i64,
    #[serde(default)]
    kick: bool,
}

pub async fn ban(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, session)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Response> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: BanBody = parse_body(&body)?;
    if !body.by_address && !body.by_cert {
        return Err(ApiError::invalid_input(json!({
            "by_address": "ban by address, by certificate, or both",
            "by_cert": "ban by address, by certificate, or both",
        })));
    }
    if !(0..=i32::MAX as i64).contains(&body.duration) {
        return Err(ApiError::invalid_field("duration", "must be >= 0 seconds (0 = permanent)"));
    }
    let u = server.get_state(session).await?;
    let mut b = if body.by_address {
        let ip = u
            .ip()
            .ok_or_else(|| ApiError::invalid_field("by_address", "the session's address is unknown"))?;
        let max: u8 = if ip.is_ipv4() { 32 } else { 128 };
        let prefix = body.address_prefix.unwrap_or(max);
        if prefix == 0 || prefix > max {
            return Err(ApiError::invalid_field("address_prefix", format!("must be 1-{max}")));
        }
        Ban::new(ip, prefix)
    } else {
        // Hash-only ban: zero address with all 128 bits (matches no address).
        Ban::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 128)
    };
    if body.by_cert {
        b.hash = session_cert_hash(&server, session).await?.ok_or_else(no_certificate)?;
    }
    b.name = body.name.unwrap_or_else(|| u.name.clone());
    b.reason = body.reason;
    b.duration = body.duration as i32;

    let etag = {
        let lock = server_lock(sid);
        let _guard = lock.lock().await;
        let mut bans = server.get_bans().await?;
        bans.push(b.clone());
        server.set_bans(&bans).await?;
        // The etag is of the list as murmur now reports it (as bans.rs does).
        let after = server.get_bans().await?;
        let id = ban_id(&b);
        if let Some(stored) = after.iter().find(|x| ban_id(x) == id) {
            b = stored.clone();
        }
        bans_etag(&after)
    };
    state.audit.record(
        &who,
        "session.ban",
        Some(sid),
        format!(
            "session={session} name={} address={} cert={} duration={} kick={}",
            u.name,
            ban_address(&b).unwrap_or_default(),
            !b.hash.is_empty(),
            b.duration,
            body.kick
        ),
    );
    state.mirror.invalidate(sid, "bans", None);
    if body.kick {
        // The ban is in place; a failed kick (e.g. the user just left) is
        // not an error for the ban itself.
        if let Err(e) = server.kick_user(session, &b.reason).await {
            tracing::warn!(server = sid, session, "kick after ban failed: {e}");
        }
    }
    Ok((StatusCode::CREATED, Json(json!({ "ban": ban_json(&b), "etag": etag }))).into_response())
}
