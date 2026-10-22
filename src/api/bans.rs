//! The server ban list (design D.8 "Bans", B.8).
//!
//! murmur only offers whole-list `getBans` / `setBans`, so every write is a
//! read-modify-write guarded by `If-Match` (the ETag of the raw list) and a
//! per-server mutex that serializes this backend's own writers. Bans apply
//! to new connections only.
//!
//! Encoding (ice survey §B Bans): addresses are 16 bytes with IPv4 mapped as
//! `::ffff:a.b.c.d` and `bits = 96 + prefix`; an all-zero address with
//! `bits = 128` is a hash-only ban (it can match no peer); `bits = 0` would
//! match everyone and is refused. A ban's `id` is a hash of its content, so
//! it changes when the ban is edited.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, OnceLock};

use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, put},
    Json, Router,
};
use mumble_ice::{ban_bits_for, ip_to_net_address, net_address_to_ip, Ban, Bytes};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{etag_of, if_match, ApiError, ApiResult};
use crate::auth::Principal;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/servers/:sid/bans", get(list).post(create))
        .route("/servers/:sid/bans/:id", put(update).delete(remove))
}

// --- handlers --------------------------------------------------------------------

async fn list(State(state): State<AppState>, who: Principal, Path(sid): Path<i32>) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let bans = server.get_bans().await?;
    let etag = list_etag(&bans);
    let now = now();
    let rendered: Vec<Value> = bans.iter().map(|b| ban_json(b, now)).collect();
    Ok(with_etag(StatusCode::OK, &etag, json!({ "etag": etag, "bans": rendered })))
}

async fn create(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    headers: HeaderMap,
    Json(input): Json<BanInput>,
) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let ban = input.into_ban()?;
    let written = ban.clone();
    let (etag, after) = write_bans(&server, sid, &headers, move |bans| {
        // An identical entry would be indistinguishable (same id); keep one.
        if !bans.contains(&ban) {
            bans.push(ban);
        }
        Ok(())
    })
    .await?;
    state
        .audit
        .record(&who, "ban.create", Some(sid), format!("id={} {}", ban_id(&written), describe(&written)));
    state.mirror.invalidate(sid, "bans", None);
    let ban = find_written(&after, &written);
    Ok(with_etag(
        StatusCode::CREATED,
        &etag,
        json!({ "etag": etag, "ban": ban_json(&ban, now()) }),
    ))
}

async fn update(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, id)): Path<(i32, String)>,
    headers: HeaderMap,
    Json(input): Json<BanInput>,
) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    // `start: null` keeps the edited ban's start (resolved under the lock).
    let keep_start = input.start.is_none();
    let mut ban = input.into_ban()?;
    let target_id = id.clone();
    let (etag, after, written) = {
        let mut written = None;
        let (etag, after) = write_bans(&server, sid, &headers, |bans| {
            let pos = bans
                .iter()
                .position(|b| ban_id(b) == target_id)
                .ok_or_else(|| ApiError::not_found("ban", format!("No ban {target_id}")))?;
            if keep_start {
                ban.start = bans[pos].start;
            }
            // Identical copies share the id; the edit replaces all of them.
            bans.retain(|b| ban_id(b) != target_id && *b != ban);
            bans.insert(pos.min(bans.len()), ban.clone());
            written = Some(ban);
            Ok(())
        })
        .await?;
        (etag, after, written.expect("set on success"))
    };
    state
        .audit
        .record(&who, "ban.update", Some(sid), format!("id={id} -> {}", describe(&written)));
    state.mirror.invalidate(sid, "bans", None);
    let ban = find_written(&after, &written);
    Ok(with_etag(StatusCode::OK, &etag, json!({ "etag": etag, "ban": ban_json(&ban, now()) })))
}

async fn remove(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, id)): Path<(i32, String)>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    who.require_admin()?;
    let server = state.running_server(&who, sid)?;
    let mut removed = None;
    let (etag, _) = write_bans(&server, sid, &headers, |bans| {
        let pos = bans
            .iter()
            .position(|b| ban_id(b) == id)
            .ok_or_else(|| ApiError::not_found("ban", format!("No ban {id}")))?;
        removed = Some(bans[pos].clone());
        bans.retain(|b| ban_id(b) != id);
        Ok(())
    })
    .await?;
    let detail = removed.map(|b| describe(&b)).unwrap_or_default();
    state.audit.record(&who, "ban.delete", Some(sid), format!("id={id} {detail}"));
    state.mirror.invalidate(sid, "bans", None);
    Ok(with_etag(StatusCode::OK, &etag, json!({ "etag": etag })))
}

// --- read-modify-write -----------------------------------------------------------

/// Per-server write locks. Entries are never removed; there is one per sid.
pub(super) fn server_lock(sid: i32) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<i32, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .entry(sid)
        .or_default()
        .clone()
}

/// Under the server's lock: read the list, check `If-Match` against it,
/// apply `edit`, write the list back, and re-read it. Returns the new etag
/// and the list as murmur now reports it.
async fn write_bans(
    server: &mumble_ice::Server,
    sid: i32,
    headers: &HeaderMap,
    edit: impl FnOnce(&mut Vec<Ban>) -> ApiResult<()>,
) -> ApiResult<(String, Vec<Ban>)> {
    let lock = server_lock(sid);
    let _guard = lock.lock().await;
    let mut bans = server.get_bans().await?;
    if_match(headers, &list_etag(&bans))?;
    edit(&mut bans)?;
    server.set_bans(&bans).await?;
    let after = server.get_bans().await?;
    Ok((list_etag(&after), after))
}

/// The entry we wrote, as murmur reports it after the write (matched by
/// content); falls back to what we sent if murmur altered or pruned it.
fn find_written(after: &[Ban], written: &Ban) -> Ban {
    let id = ban_id(written);
    match after.iter().find(|b| ban_id(b) == id) {
        Some(b) => b.clone(),
        None => {
            tracing::warn!("ban {id} not found in the list after setBans");
            written.clone()
        }
    }
}

// --- encoding --------------------------------------------------------------------

pub(super) fn list_etag(bans: &[Ban]) -> String {
    etag_of(&serde_json::to_vec(bans).unwrap_or_default())
}

pub(super) fn ban_id(b: &Ban) -> String {
    let canon = json!([
        hex::encode(&b.address.0),
        b.bits,
        b.name,
        b.hash,
        b.reason,
        b.start,
        b.duration
    ]);
    format!("b_{}", etag_of(canon.to_string().as_bytes()))
}

fn is_hash_only(b: &Ban) -> bool {
    b.bits == 128 && b.address.0.iter().all(|&x| x == 0)
}

/// CIDR text for a stored ban address; IPv4-mapped addresses with at least
/// 96 bits are given in IPv4 terms. `None` for a hash-only ban.
pub(super) fn render_address(b: &Ban) -> Option<String> {
    if is_hash_only(b) {
        return None;
    }
    Some(match net_address_to_ip(&b.address.0) {
        Some(IpAddr::V4(v4)) if b.bits >= 96 => format!("{v4}/{}", b.bits - 96),
        Some(IpAddr::V4(v4)) => format!("{}/{}", v4.to_ipv6_mapped(), b.bits),
        Some(IpAddr::V6(v6)) => format!("{v6}/{}", b.bits),
        None => format!("invalid:{}/{}", hex::encode(&b.address.0), b.bits),
    })
}

pub(super) fn ban_json(b: &Ban, now: i64) -> Value {
    let expires_at = (b.duration > 0).then(|| b.start as i64 + b.duration as i64);
    json!({
        "id": ban_id(b),
        "address": render_address(b),
        "name": b.name,
        "hash": b.hash,
        "reason": b.reason,
        "start": b.start,
        "duration": b.duration,
        "expires_at": expires_at,
        "expired": expires_at.is_some_and(|e| e < now),
    })
}

fn describe(b: &Ban) -> String {
    format!(
        "address={} hash={} name={:?} duration={}",
        render_address(b).unwrap_or_else(|| "-".into()),
        if b.hash.is_empty() { "-" } else { &b.hash },
        b.name,
        b.duration
    )
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn with_etag(status: StatusCode, etag: &str, body: Value) -> Response {
    let mut resp = (status, Json(body)).into_response();
    if let Ok(v) = HeaderValue::from_str(&format!("\"{etag}\"")) {
        resp.headers_mut().insert(header::ETAG, v);
    }
    resp
}

// --- input -----------------------------------------------------------------------

#[derive(Deserialize)]
struct BanInput {
    address: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    hash: String,
    #[serde(default)]
    reason: String,
    start: Option<i64>,
    #[serde(default)]
    duration: i64,
}

impl BanInput {
    /// Validate and encode. `start: None` becomes now.
    fn into_ban(self) -> ApiResult<Ban> {
        let mut errors = serde_json::Map::new();
        let address = match self.address.as_deref().map(str::trim).filter(|a| !a.is_empty()) {
            None => None,
            Some(a) => match parse_cidr(a) {
                Ok(v) => v,
                Err(msg) => {
                    errors.insert("address".into(), msg.into());
                    None
                }
            },
        };
        let hash = self.hash.trim().to_ascii_lowercase();
        let is_sha1_hex = hash.len() == 40 && hash.bytes().all(|c| c.is_ascii_hexdigit());
        if !hash.is_empty() && !is_sha1_hex {
            errors.insert(
                "hash".into(),
                "certificate hash must be 40 hex characters (SHA-1)".into(),
            );
        }
        if address.is_none() && hash.is_empty() && errors.is_empty() {
            let msg = "an address range or a certificate hash is required";
            errors.insert("address".into(), msg.into());
            errors.insert("hash".into(), msg.into());
        }
        let start = match self.start {
            None => now() as i32,
            Some(s) => i32::try_from(s).ok().filter(|s| *s >= 0).unwrap_or_else(|| {
                errors.insert("start".into(), "must be unix seconds within 0..2^31".into());
                0
            }),
        };
        let duration = i32::try_from(self.duration)
            .ok()
            .filter(|d| *d >= 0)
            .unwrap_or_else(|| {
                errors.insert("duration".into(), "must be 0 (permanent) or positive seconds".into());
                0
            });
        if !errors.is_empty() {
            return Err(ApiError::invalid_input(Value::Object(errors)));
        }
        let (address, bits) = address.unwrap_or_else(|| (Bytes(vec![0; 16]), 128));
        Ok(Ban {
            address,
            bits,
            name: self.name,
            hash,
            reason: self.reason,
            start,
            duration,
        })
    }
}

/// Parse `a.b.c.d[/n]` or `v6[/n]` into murmur's (address, bits), with the
/// host bits cleared. `Ok(None)` for `::/128`, which is the hash-only
/// sentinel rather than an address.
fn parse_cidr(s: &str) -> Result<Option<(Bytes, i32)>, &'static str> {
    let (ip_s, prefix_s) = match s.split_once('/') {
        Some((ip, p)) => (ip.trim(), Some(p.trim())),
        None => (s, None),
    };
    let ip: IpAddr = ip_s.parse().map_err(|_| "not an IP address or CIDR range")?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let prefix: u8 = match prefix_s {
        None => max,
        Some(p) => p
            .parse()
            .ok()
            .filter(|p| *p <= max)
            .ok_or("prefix length out of range")?,
    };
    if prefix == 0 {
        return Err("This would ban everyone");
    }
    let masked = match ip {
        IpAddr::V4(v4) => {
            let mask = u32::MAX << (32 - prefix as u32);
            IpAddr::V4((u32::from(v4) & mask).into())
        }
        IpAddr::V6(v6) => {
            if v6.to_ipv4_mapped().is_some() && prefix <= 96 {
                return Err("This would ban every IPv4 address");
            }
            let mask = if prefix == 128 { u128::MAX } else { !(u128::MAX >> prefix) };
            IpAddr::V6((u128::from(v6) & mask).into())
        }
    };
    let bytes = ip_to_net_address(masked);
    let bits = ban_bits_for(masked, prefix);
    if bits == 128 && bytes.iter().all(|&b| b == 0) {
        return Ok(None);
    }
    Ok(Some((Bytes(bytes), bits)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ban_for(s: &str) -> Ban {
        let (address, bits) = parse_cidr(s).unwrap().unwrap();
        Ban {
            address,
            bits,
            ..Default::default()
        }
    }

    #[test]
    fn cidr_round_trip() {
        let b = ban_for("203.0.113.7/24");
        assert_eq!(b.bits, 120);
        assert_eq!(render_address(&b).as_deref(), Some("203.0.113.0/24"));
        assert_eq!(render_address(&ban_for("10.1.2.3")).as_deref(), Some("10.1.2.3/32"));
        let b = ban_for("2001:db8:1234:5678::1/48");
        assert_eq!(b.bits, 48);
        assert_eq!(render_address(&b).as_deref(), Some("2001:db8:1234::/48"));
        assert_eq!(render_address(&ban_for("::1")).as_deref(), Some("::1/128"));
        assert_eq!(render_address(&ban_for("::ffff:1.2.3.4/120")).as_deref(), Some("1.2.3.0/24"));
    }

    #[test]
    fn cidr_rejects() {
        assert!(parse_cidr("1.2.3.4/0").is_err());
        assert!(parse_cidr("::/0").is_err());
        assert!(parse_cidr("1.2.3.4/33").is_err());
        assert!(parse_cidr("::ffff:1.2.3.4/96").is_err());
        assert!(parse_cidr("nope").is_err());
        assert_eq!(parse_cidr("::/128"), Ok(None));
    }

    #[test]
    fn hash_only_and_validation() {
        let hash = "AB".repeat(20);
        let b = BanInput {
            address: None,
            name: "x".into(),
            hash: hash.clone(),
            reason: String::new(),
            start: Some(5),
            duration: 0,
        }
        .into_ban()
        .unwrap();
        assert!(is_hash_only(&b));
        assert_eq!(b.hash, hash.to_ascii_lowercase());
        assert_eq!(render_address(&b), None);
        let none = BanInput {
            address: Some(" ".into()),
            name: String::new(),
            hash: String::new(),
            reason: String::new(),
            start: None,
            duration: 0,
        }
        .into_ban();
        assert!(none.is_err());
    }

    #[test]
    fn expiry() {
        let b = Ban {
            start: 100,
            duration: 50,
            ..ban_for("1.2.3.4")
        };
        let j = ban_json(&b, 151);
        assert_eq!(j["expires_at"], 150);
        assert_eq!(j["expired"], true);
        let p = ban_json(&Ban { duration: 0, ..b }, 10_000);
        assert_eq!(p["expires_at"], Value::Null);
        assert_eq!(p["expired"], false);
    }
}
