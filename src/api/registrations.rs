//! Registered users and their avatars (design D.7, B.6, B.7).
//!
//! Every operation here needs a running virtual server (murmur's
//! `NEED_SERVER`), so handlers go through `running_server`.
//!
//! Avatars: murmur returns the stored texture bytes unchanged. PNG and JPEG
//! are served as-is. A legacy 600x60 BGRA texture arrives qCompress'ed (a
//! 4-byte big-endian length prefix of 144000, then zlib); converting it to
//! PNG would need an image encoder dependency, so it is answered with
//! 415 `legacy_texture` and the frontend shows its placeholder.

use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use mumble_ice::{MumbleError, Server, UserInfo, UserInfoMap};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/servers/:sid/registrations", get(list).post(create))
        .route(
            "/servers/:sid/registrations/:uid",
            get(get_one).patch(update).delete(remove),
        )
        .route(
            "/servers/:sid/registrations/:uid/avatar",
            get(get_avatar).delete(delete_avatar),
        )
}

/// Size of an uncompressed legacy texture (600x60 BGRA).
const LEGACY_TEXTURE_LEN: u32 = 600 * 60 * 4;

async fn list(State(state): State<AppState>, who: Principal, Path(sid): Path<i32>) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let users = server.get_registered_users("").await?;
    let list: Vec<Value> = users
        .iter()
        .map(|(uid, name)| json!({ "uid": uid, "name": name }))
        .collect();
    Ok(Json(json!({ "count": list.len(), "users": list })))
}

async fn get_one(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, uid)): Path<(i32, i32)>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    Ok(Json(registration_json(&server, uid).await?))
}

#[derive(Deserialize)]
struct CreateBody {
    name: String,
    password: Option<String>,
    email: Option<String>,
    comment: Option<String>,
}

async fn create(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    Json(body): Json<CreateBody>,
) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let name = body.name.trim();
    if name.is_empty() {
        return Err(ApiError::invalid_field("name", "name is required"));
    }
    let mut info = UserInfoMap::new();
    info.insert(UserInfo::Name, name.to_owned());
    if let Some(pw) = body.password.filter(|p| !p.is_empty()) {
        info.insert(UserInfo::Password, pw);
    }
    if let Some(email) = body.email {
        info.insert(UserInfo::Email, email);
    }
    if let Some(comment) = body.comment {
        info.insert(UserInfo::Comment, comment);
    }
    // murmur checks the username regex and (case-insensitive) uniqueness.
    let uid = server.register_user(&info).await.map_err(|e| match e {
        MumbleError::InvalidUser => ApiError::invalid_field("name", "Name invalid or already taken"),
        e => ApiError::from(e),
    })?;
    state.audit.record(&who, "registration.create", Some(sid), format!("uid={uid} name={name}"));
    state.mirror.invalidate(sid, "registrations", Some(uid as i64));
    let reg = registration_json(&server, uid).await?;
    Ok((StatusCode::CREATED, Json(reg)).into_response())
}

#[derive(Deserialize)]
struct PatchBody {
    name: Option<String>,
    email: Option<String>,
    comment: Option<String>,
    password: Option<String>,
}

async fn update(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, uid)): Path<(i32, i32)>,
    Json(body): Json<PatchBody>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let current = get_registration(&server, uid).await?;

    let mut info = UserInfoMap::new();
    let mut changed: Vec<&str> = Vec::new();
    if let Some(name) = body.name.as_deref().map(str::trim) {
        if name.is_empty() {
            return Err(ApiError::invalid_field("name", "name is required"));
        }
        if current.get(&UserInfo::Name).map(String::as_str) != Some(name) {
            // updateRegistration checks uniqueness but not the username
            // regex, so the backend applies the regex itself.
            check_username(&state, &server, name).await?;
            info.insert(UserInfo::Name, name.to_owned());
            changed.push("name");
        }
    }
    if let Some(email) = body.email {
        info.insert(UserInfo::Email, email);
        changed.push("email");
    }
    if let Some(comment) = body.comment {
        info.insert(UserInfo::Comment, comment);
        changed.push("comment");
    }
    if let Some(pw) = body.password {
        if uid == 0 {
            return Err(ApiError::invalid_field(
                "password",
                "use POST /servers/:sid/superuser-password for the SuperUser account",
            ));
        }
        if pw.is_empty() {
            return Err(ApiError::invalid_field("password", "password is empty"));
        }
        info.insert(UserInfo::Password, pw);
        changed.push("password");
    }

    if !info.is_empty() {
        let renaming = info.contains_key(&UserInfo::Name);
        server.update_registration(uid, &info).await.map_err(|e| match e {
            MumbleError::InvalidUser if renaming => {
                ApiError::invalid_field("name", "Name invalid or already taken")
            }
            MumbleError::InvalidUser => ApiError::not_found("registration", format!("No registration #{uid}")),
            e => ApiError::from(e),
        })?;
        state.audit.record(
            &who,
            "registration.update",
            Some(sid),
            format!("uid={uid} fields={}", changed.join(",")),
        );
        state.mirror.invalidate(sid, "registrations", Some(uid as i64));
    }
    Ok(Json(registration_json(&server, uid).await?))
}

async fn remove(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, uid)): Path<(i32, i32)>,
) -> ApiResult<StatusCode> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    if uid <= 0 {
        return Err(ApiError::invalid_field("uid", "must be > 0; the SuperUser account (0) cannot be unregistered"));
    }
    server.unregister_user(uid).await.map_err(|e| not_found_on_invalid_user(e, uid))?;
    state.audit.record(&who, "registration.delete", Some(sid), format!("uid={uid}"));
    state.mirror.invalidate(sid, "registrations", Some(uid as i64));
    Ok(StatusCode::NO_CONTENT)
}

async fn get_avatar(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, uid)): Path<(i32, i32)>,
) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let tex = server
        .get_texture(uid)
        .await
        .map_err(|e| not_found_on_invalid_user(e, uid))?
        .0;
    let content_type = match avatar_kind(&tex) {
        AvatarKind::None => {
            return Err(ApiError::not_found("avatar", format!("Registration #{uid} has no avatar")))
        }
        AvatarKind::Legacy => {
            return Err(ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "legacy_texture",
                "avatar is in the legacy 600x60 raw format, which is not served",
            ))
        }
        AvatarKind::Png => "image/png",
        AvatarKind::Jpeg => "image/jpeg",
        AvatarKind::Other => "application/octet-stream",
    };
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "private, max-age=60"),
        ],
        tex,
    )
        .into_response())
}

async fn delete_avatar(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, uid)): Path<(i32, i32)>,
) -> ApiResult<StatusCode> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    // setTexture refuses uid <= 0 (InvalidTexture -> 422 on `avatar`).
    server
        .set_texture(uid, &[])
        .await
        .map_err(|e| not_found_on_invalid_user(e, uid))?;
    state.audit.record(&who, "registration.avatar_delete", Some(sid), format!("uid={uid}"));
    state.mirror.invalidate(sid, "registrations", Some(uid as i64));
    Ok(StatusCode::NO_CONTENT)
}

// --- helpers -------------------------------------------------------------------

fn not_found_on_invalid_user(e: MumbleError, uid: i32) -> ApiError {
    match e {
        MumbleError::InvalidUser => ApiError::not_found("registration", format!("No registration #{uid}")),
        e => ApiError::from(e),
    }
}

async fn get_registration(server: &Server, uid: i32) -> ApiResult<UserInfoMap> {
    server
        .get_registration(uid)
        .await
        .map_err(|e| not_found_on_invalid_user(e, uid))
}

/// The `Registration` object of D.7.
async fn registration_json(server: &Server, uid: i32) -> ApiResult<Value> {
    let info = get_registration(server, uid).await?;
    let tex = server
        .get_texture(uid)
        .await
        .map_err(|e| not_found_on_invalid_user(e, uid))?;
    let field = |k: UserInfo| info.get(&k).cloned().unwrap_or_default();
    let raw_last_active = info
        .get(&UserInfo::LastActive)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let last_active = raw_last_active.and_then(parse_db_datetime);
    let last_active_raw = match (raw_last_active, last_active) {
        (Some(raw), None) => Some(raw),
        _ => None,
    };
    Ok(json!({
        "uid": uid,
        "name": field(UserInfo::Name),
        "email": field(UserInfo::Email),
        "comment": field(UserInfo::Comment),
        "cert_hash": field(UserInfo::Hash),
        "last_active": last_active,
        "last_active_raw": last_active_raw,
        "has_avatar": !tex.0.is_empty(),
    }))
}

/// Parse murmur's `LastActive` (an SQL datetime, UTC) as unix seconds.
/// Accepts `YYYY-MM-DD HH:MM:SS` or `YYYY-MM-DDTHH:MM:SS`, optionally with
/// fractional seconds and a trailing `Z`.
fn parse_db_datetime(s: &str) -> Option<i64> {
    let s = s.strip_suffix('Z').unwrap_or(s);
    let (date, time) = s.split_once([' ', 'T'])?;
    let mut d = date.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    let (y, mo, da) = (d.next()??, d.next()??, d.next()??);
    let time = time.split('.').next()?;
    let mut t = time.splitn(3, ':').map(|p| p.parse::<i64>().ok());
    let (h, mi, se) = (t.next()??, t.next()??, t.next()??);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&da) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    if h < 0 || mi < 0 || se < 0 {
        return None;
    }
    Some(days_from_civil(y, mo, da) * 86400 + h * 3600 + mi * 60 + se)
}

/// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

enum AvatarKind {
    None,
    Png,
    Jpeg,
    Legacy,
    Other,
}

fn avatar_kind(tex: &[u8]) -> AvatarKind {
    if tex.is_empty() {
        AvatarKind::None
    } else if tex.starts_with(b"\x89PNG") {
        AvatarKind::Png
    } else if tex.starts_with(b"\xFF\xD8") {
        AvatarKind::Jpeg
    } else if tex.len() >= 4 && u32::from_be_bytes([tex[0], tex[1], tex[2], tex[3]]) == LEGACY_TEXTURE_LEN {
        AvatarKind::Legacy
    } else {
        AvatarKind::Other
    }
}

/// Check a new name against the effective `username` regex (per-server
/// override, else the daemon default), anchored like murmur's
/// `QRegularExpression::anchoredPattern`. A pattern the `regex` crate cannot
/// compile (PCRE-only syntax) is logged and skipped rather than blocking
/// every rename.
async fn check_username(state: &AppState, server: &Server, name: &str) -> ApiResult<()> {
    let over = server.get_conf("username").await?;
    let pattern = if over.trim().is_empty() {
        match state.mirror.defaults().get("username") {
            Some(p) if !p.trim().is_empty() => p.clone(),
            _ => return Ok(()),
        }
    } else {
        over
    };
    match regex::Regex::new(&format!("^(?:{pattern})$")) {
        Ok(re) if re.is_match(name) => Ok(()),
        Ok(_) => Err(ApiError::invalid_field(
            "name",
            "Name does not match the server's username rule",
        )),
        Err(e) => {
            tracing::warn!("username regex {pattern:?} not checkable: {e}");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_datetime() {
        assert_eq!(parse_db_datetime("1970-01-01 00:00:00"), Some(0));
        assert_eq!(parse_db_datetime("2026-10-20 21:14:05"), Some(1_792_530_845));
        assert_eq!(parse_db_datetime("2026-10-20T21:14:05.123Z"), Some(1_792_530_845));
        assert_eq!(parse_db_datetime("2000-02-29 12:00:00"), Some(951_825_600));
        assert_eq!(parse_db_datetime("garbage"), None);
        assert_eq!(parse_db_datetime("2026-13-01 00:00:00"), None);
    }

    #[test]
    fn avatar_sniff() {
        assert!(matches!(avatar_kind(b""), AvatarKind::None));
        assert!(matches!(avatar_kind(b"\x89PNG\r\n"), AvatarKind::Png));
        assert!(matches!(avatar_kind(b"\xFF\xD8\xFF"), AvatarKind::Jpeg));
        assert!(matches!(avatar_kind(&[0, 2, 0x32, 0x80, 0x78]), AvatarKind::Legacy));
        assert!(matches!(avatar_kind(b"GIF89a"), AvatarKind::Other));
    }
}
