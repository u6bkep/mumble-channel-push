//! Per-server murmur log with classification, filters and stable paging
//! (design D.8 "Log", D.8.3, page B.11).
//!
//! `getLog` is newest-first and addressed by offset from the newest entry,
//! so new entries shift every offset. A cursor therefore records
//! `(total_at_query, offset)`, and the offset is advanced by however much
//! `getLogLen` has grown since. Pruning (logdays) removes the oldest
//! entries and does not move newest-first offsets, so shrinkage is ignored.

use std::sync::OnceLock;

use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new().route("/servers/:sid/log", get(get_log))
}

const DEFAULT_LIMIT: usize = 200;
const MAX_LIMIT: usize = 1000;
/// Entries fetched per Ice call while filtering.
const CHUNK: i32 = 500;
/// Entries scanned per filtered request before giving up with a cursor.
const SCAN_CAP: usize = 10_000;

// ---------------------------------------------------------------------------
// Classification (D.8.3)
// ---------------------------------------------------------------------------

pub const KINDS: &[&str] = &[
    "connect",
    "auth",
    "version",
    "crypt",
    "codec",
    "speak",
    "move",
    "listen",
    "denied",
    "ban",
    "channel",
    "acl",
    "registration",
    "server",
    "other",
];

/// Prefix rules, checked in order (so `Moved channel ` wins over `Moved `).
/// Strings are from v1.5.735 Server.cpp, Messages.cpp, ServerDB.cpp.
const PREFIXES: &[(&str, &[&str])] = &[
    ("connect", &["New connection: ", "Connection closed: ", "Timeout", "Disconnecting ghost"]),
    ("auth", &["Authenticated", "Strong certificate for "]),
    ("version", &["Client version "]),
    ("crypt", &["Requesting crypt-nonce resync", "Requested crypt-nonce resync"]),
    ("codec", &["CELT codec switch"]),
    ("speak", &["Changed speak-state of "]),
    ("channel", &["Added channel ", "Moved channel ", "Renamed channel ", "Removed channel "]),
    ("move", &["Moved "]),
    (
        "ban",
        &[
            "Kicked ",
            "Kickbanned ",
            "Ignoring connection: ",
            "Certificate hash is banned",
            "New ban:",
            "Removed ban:",
            "Updated banlist",
            "Rejected connection from ",
        ],
    ),
    (
        "acl",
        &[
            "Updating ACL in channel ",
            "Updated ACL in channel ",
            // group listings written when loggroupchanges is on
            "Listing groups specified for channel ",
            "Group \"",
            "Group: \"",
        ],
    ),
    ("registration", &["Unregistered user ", "Renamed user "]),
    (
        "server",
        &[
            "Server listening on",
            "Stopped",
            "Starting voice thread",
            "Ending voice thread",
            "Binding to address",
            "Registering zeroconf",
            "Unregistering zeroconf",
            "Failed to ",
            "SSL Error",
            "Server: ",
            "Reloading certificates",
            "Not reloading certificates",
            "Lookup of bind hostname",
            "Session ID pool",
            "Ignoring welcometextfile",
            "Password for 'SuperUser' set to",
            "Generating new server certificate",
            "Not registering server as public",
            "Registering server",
            "Registration needs ",
            // Ice callback/authenticator (un)registration by panels and scripts
            "Added Ice ",
            "Removed Ice ",
            "Removed all Ice ",
            "Set Ice ",
            "Ice ",
        ],
    ),
];

/// Substring rules, checked after the prefixes.
const CONTAINS: &[(&str, &[&str])] = &[
    ("listen", &["is now listening to", "is no longer listening to"]),
    ("denied", &[" not allowed to "]),
    ("acl", &["has no groups set", "contains following users", "doesn't contain any users"]),
];

pub fn classify(text: &str) -> &'static str {
    // Group listings are indented with tabs.
    let t = text.trim_start();
    for (kind, prefixes) in PREFIXES {
        if prefixes.iter().any(|p| t.starts_with(p)) {
            return kind;
        }
    }
    for (kind, needles) in CONTAINS {
        if needles.iter().any(|n| t.contains(n)) {
            return kind;
        }
    }
    "other"
}

struct Actor {
    session: i64,
    name: String,
    userid: i64,
}

/// Parses murmur's `<session:name(userid)> ` prefix (Server::log(user, …)).
fn split_actor(raw: &str) -> (Option<Actor>, &str) {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^<(\d+):(.*?)\((-?\d+)\)> ").expect("static regex"));
    match re.captures(raw) {
        Some(c) => {
            let whole = c.get(0).map(|m| m.end()).unwrap_or(0);
            // Connections that have not authenticated yet log as
            // `<0:(-1)>`; there is no one to point at.
            let actor = (!c[2].is_empty()).then(|| Actor {
                session: c[1].parse().unwrap_or(0),
                name: c[2].to_owned(),
                userid: c[3].parse().unwrap_or(-1),
            });
            (actor, &raw[whole..])
        }
        None => (None, raw),
    }
}

fn entry_json(ts: i32, raw: &str) -> (Value, &'static str) {
    let (actor, text) = split_actor(raw);
    let kind = classify(text);
    let v = json!({
        "ts": ts as i64,
        "text": text,
        "raw": raw,
        "actor": actor.map(|a| json!({ "session": a.session, "name": a.name, "userid": a.userid })),
        "kind": kind,
    });
    (v, kind)
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

fn encode_cursor(total: i64, offset: i64) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("{total}:{offset}"))
}

fn decode_cursor(s: &str) -> ApiResult<(i64, i64)> {
    let bad = || ApiError::bad_request("invalid cursor");
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s.trim().trim_end_matches('='))
        .map_err(|_| bad())?;
    let text = String::from_utf8(bytes).map_err(|_| bad())?;
    let (t, o) = text.split_once(':').ok_or_else(bad)?;
    let t: i64 = t.parse().map_err(|_| bad())?;
    let o: i64 = o.parse().map_err(|_| bad())?;
    if t < 0 || o < 0 {
        return Err(bad());
    }
    Ok((t, o))
}

// ---------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------

struct Filter {
    q: Option<String>,
    exclude: Vec<&'static str>,
    include: Vec<&'static str>,
}

impl Filter {
    fn parse(q: &LogQuery) -> ApiResult<Self> {
        let kinds = |s: &Option<String>, field: &str| -> ApiResult<Vec<&'static str>> {
            let mut out = Vec::new();
            for k in s.as_deref().unwrap_or("").split(',').map(str::trim).filter(|k| !k.is_empty()) {
                match KINDS.iter().find(|x| **x == k) {
                    Some(x) => out.push(*x),
                    None => {
                        return Err(ApiError::bad_request(format!("unknown log kind in {field}: {k}"))
                            .with_details(json!({ "kinds": KINDS })))
                    }
                }
            }
            Ok(out)
        };
        Ok(Self {
            q: q.q.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_lowercase),
            exclude: kinds(&q.exclude, "exclude")?,
            include: kinds(&q.kinds, "kinds")?,
        })
    }

    fn is_active(&self) -> bool {
        self.q.is_some() || !self.exclude.is_empty() || !self.include.is_empty()
    }

    fn matches(&self, kind: &str, raw: &str) -> bool {
        if self.exclude.contains(&kind) {
            return false;
        }
        if !self.include.is_empty() && !self.include.contains(&kind) {
            return false;
        }
        match &self.q {
            Some(q) => raw.to_lowercase().contains(q.as_str()),
            None => true,
        }
    }
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

struct Scan {
    entries: Vec<Value>,
    scanned: usize,
    /// Offset of the first entry not yet looked at.
    next_offset: i64,
    /// Reached `end` (nothing left in the range).
    exhausted: bool,
}

/// Walks newest-first offsets `[start, end)` collecting up to `limit`
/// matches, scanning at most `SCAN_CAP` entries when filtering.
/// `fetch(offset, count)` returns newest-first entries (getLog semantics).
async fn scan<F, Fut>(
    mut fetch: F,
    filter: &Filter,
    start: i64,
    end: i64,
    limit: usize,
) -> ApiResult<Scan>
where
    F: FnMut(i32, i32) -> Fut,
    Fut: std::future::Future<Output = ApiResult<Vec<mumble_ice::LogEntry>>>,
{
    let filtering = filter.is_active();
    let chunk = if filtering { CHUNK as i64 } else { limit as i64 };
    let mut out = Scan {
        entries: Vec::new(),
        scanned: 0,
        next_offset: start,
        exhausted: false,
    };
    let mut pos = start;
    loop {
        if pos >= end {
            out.exhausted = true;
            break;
        }
        let mut n = chunk.min(end - pos);
        if filtering {
            n = n.min((SCAN_CAP - out.scanned) as i64);
        } else {
            n = n.min((limit - out.entries.len()) as i64);
        }
        let batch = fetch(pos.min(i32::MAX as i64) as i32, n.min(i32::MAX as i64) as i32).await?;
        let got = batch.len() as i64;
        let mut full = false;
        for (i, e) in batch.iter().enumerate() {
            out.scanned += 1;
            let (v, kind) = entry_json(e.timestamp, &e.txt);
            if filter.matches(kind, &e.txt) {
                out.entries.push(v);
                if out.entries.len() >= limit {
                    pos += i as i64 + 1;
                    full = true;
                    break;
                }
            }
        }
        if full {
            out.exhausted = pos >= end;
            break;
        }
        pos += got;
        if got < n {
            // The log ended earlier than getLogLen said (pruned meanwhile).
            out.exhausted = true;
            break;
        }
        if filtering && out.scanned >= SCAN_CAP {
            out.exhausted = pos >= end;
            break;
        }
    }
    out.next_offset = pos;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

async fn fetch_log(server: &mumble_ice::Server, offset: i32, count: i32) -> ApiResult<Vec<mumble_ice::LogEntry>> {
    Ok(server.get_log(offset, count).await?)
}

#[derive(Deserialize, Default)]
pub struct LogQuery {
    limit: Option<usize>,
    q: Option<String>,
    exclude: Option<String>,
    kinds: Option<String>,
    cursor: Option<String>,
    after: Option<String>,
}

pub async fn get_log(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    Query(q): Query<LogQuery>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    if !state.mirror.exists(sid) {
        return Err(ApiError::not_found("server", format!("Server {sid} not found")));
    }
    let limit = q.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let filter = Filter::parse(&q)?;
    let total = server.get_log_len().await? as i64;

    if let Some(after) = q.after.as_deref().filter(|s| !s.is_empty()) {
        // Follow: entries newer than the cursor's entry. With the cursor at
        // (t, o), the entry it names now sits at offset o + (total - t).
        let (t, o) = decode_cursor(after)?;
        let newer = (o + (total - t).max(0)).min(total);
        let s = scan(|o, n| fetch_log(&server, o, n), &filter, 0, newer, limit).await?;
        return Ok(Json(json!({
            "total": total,
            "entries": s.entries,
            "next": null,
            "head": encode_cursor(total, 0),
            "scanned": s.scanned,
            "exhausted": s.exhausted,
        })));
    }

    let (start, first_page) = match q.cursor.as_deref().filter(|s| !s.is_empty()) {
        Some(c) => {
            let (t, o) = decode_cursor(c)?;
            (o + (total - t).max(0), false)
        }
        None => (0, true),
    };
    let s = scan(|o, n| fetch_log(&server, o, n), &filter, start, total, limit).await?;
    let next = if s.exhausted || s.next_offset >= total {
        Value::Null
    } else {
        json!(encode_cursor(total, s.next_offset))
    };
    Ok(Json(json!({
        "total": total,
        "entries": s.entries,
        "next": next,
        "head": if first_page { json!(encode_cursor(total, 0)) } else { Value::Null },
        "scanned": s.scanned,
        "exhausted": s.exhausted || s.next_offset >= total,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actor_prefix() {
        let (a, t) = split_actor("<18:bob(17)> Moved alice:17(42) to Lobby");
        let a = a.unwrap();
        assert_eq!((a.session, a.name.as_str(), a.userid), (18, "bob", 17));
        assert_eq!(t, "Moved alice:17(42) to Lobby");
        let (a, t) = split_actor("<3:we(ird)(-1)> Authenticated");
        let a = a.unwrap();
        assert_eq!((a.name.as_str(), a.userid), ("we(ird)", -1));
        assert_eq!(t, "Authenticated");
        assert!(split_actor("Server listening on 0.0.0.0:64738").0.is_none());
        let (a, t) = split_actor("<0:(-1)> New connection: 1.2.3.4:5");
        assert!(a.is_none());
        assert_eq!(t, "New connection: 1.2.3.4:5");
    }

    #[test]
    fn kinds() {
        assert_eq!(classify("Moved channel 3 from 0 to 1"), "channel");
        assert_eq!(classify("Moved alice:17(42) to Lobby"), "move");
        assert_eq!(classify("New connection: 1.2.3.4:5"), "connect");
        assert_eq!(classify("alice not allowed to Enter in Lobby"), "denied");
        assert_eq!(classify("alice is now listening to channel \"x\""), "listen");
        assert_eq!(classify("\tGroup \"admin\" contains following users: a"), "acl");
        assert_eq!(classify("Stopped"), "server");
        assert_eq!(classify("hello"), "other");
    }

    /// A fake newest-first log of `n` entries; entry with offset `o` has
    /// text "e{n-1-o}" (its index from the oldest), every 7th is a kick.
    fn fake_log(n: i64) -> Vec<mumble_ice::LogEntry> {
        (0..n)
            .rev()
            .map(|i| mumble_ice::LogEntry {
                timestamp: i as i32,
                txt: if i % 7 == 0 { format!("Kicked u{i} (x)") } else { format!("Timeout e{i}") },
            })
            .collect()
    }

    fn run_scan(log: &[mumble_ice::LogEntry], filter: &Filter, start: i64, limit: usize) -> (Scan, usize) {
        let calls = std::cell::Cell::new(0usize);
        let end = log.len() as i64;
        let fut = scan(
            |o, c| {
                calls.set(calls.get() + 1);
                let o = o as usize;
                let v: Vec<_> = log.iter().skip(o).take(c as usize).cloned().collect();
                async move { Ok(v) }
            },
            filter,
            start,
            end,
            limit,
        );
        let s = futures_util::FutureExt::now_or_never(fut).unwrap().unwrap();
        (s, calls.get())
    }

    fn filter(exclude: &[&'static str]) -> Filter {
        Filter { q: None, exclude: exclude.to_vec(), include: Vec::new() }
    }

    #[test]
    fn unfiltered_pages() {
        let log = fake_log(12);
        let (s, calls) = run_scan(&log, &filter(&[]), 0, 5);
        assert_eq!((s.entries.len(), s.scanned, s.next_offset, s.exhausted, calls), (5, 5, 5, false, 1));
        let (s, _) = run_scan(&log, &filter(&[]), 10, 5);
        assert_eq!((s.entries.len(), s.next_offset, s.exhausted), (2, 12, true));
    }

    #[test]
    fn filtered_chunks_and_cap() {
        // 12_000 entries, only kicks (1 in 7) match.
        let log = fake_log(12_000);
        let (s, calls) = run_scan(&log, &filter(&["connect"]), 0, 1000);
        // 1000 matches need ~7000 entries scanned in chunks of 500.
        assert_eq!(s.entries.len(), 1000);
        assert!(!s.exhausted);
        assert_eq!(calls, s.scanned.div_ceil(500));
        // the next page resumes right after the last match
        let last = s.entries.last().unwrap()["text"].as_str().unwrap().to_owned();
        let idx: i64 = last.trim_start_matches("Kicked u").split(' ').next().unwrap().parse().unwrap();
        assert_eq!(s.next_offset, 12_000 - idx);
        // Nothing matches: stops at the scan cap with a cursor.
        let (s, _) = run_scan(&log, &filter(&["connect", "ban"]), 0, 10);
        assert_eq!((s.entries.len(), s.scanned, s.next_offset, s.exhausted), (0, SCAN_CAP, SCAN_CAP as i64, false));
        let (s, _) = run_scan(&log, &filter(&["connect", "ban"]), SCAN_CAP as i64, 10);
        assert_eq!((s.scanned, s.exhausted), (2_000, true));
    }

    #[test]
    fn cursor_roundtrip() {
        let c = encode_cursor(48211, 1950);
        assert_eq!(decode_cursor(&c).unwrap(), (48211, 1950));
        assert!(decode_cursor("!!").is_err());
    }
}
