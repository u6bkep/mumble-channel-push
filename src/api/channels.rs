//! Channels, channel ACLs and effective permissions (design D.6).
//!
//! Also hosts small helpers shared with `live_sessions.rs` (body parsing,
//! the admin + running-server guard).
//!
//! Mirror upkeep: Ice `addChannel` fires no callback, so every panel write
//! re-reads the channel with `getChannelState` and upserts it into the mirror
//! itself; the response carries the rev of that upsert. The later
//! `channelStateChanged` callback (if any) is then a no-op.

use std::collections::{BTreeMap, BTreeSet};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use mumble_ice::{perm, Acl, AclInfo, Channel, Group, MumbleError, Server};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};

use super::{etag_of, if_match, ApiError, ApiResult};
use crate::auth::Principal;
use crate::mirror::live_channel_json;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/servers/:sid/channels", post(create_channel))
        .route(
            "/servers/:sid/channels/:cid",
            get(get_channel).patch(patch_channel).delete(delete_channel),
        )
        .route("/servers/:sid/channels/:cid/links", put(put_links))
        .route("/servers/:sid/channels/:cid/password", put(put_password))
        .route("/servers/:sid/channels/:cid/message", post(message))
        .route("/servers/:sid/channels/:cid/acl", get(get_acl).put(put_acl))
        .route("/servers/:sid/channels/:cid/permissions", get(permissions))
}

// ---------------------------------------------------------------------------
// Shared helpers (also used by live_sessions.rs)
// ---------------------------------------------------------------------------

/// Parse a JSON request body into `T`, mapping any failure to 400
/// `bad_request` in the D.1 error shape (axum's `Json` rejection is plain
/// text). Does not require a JSON content type; CSRF is enforced by the
/// `Principal` extractor.
pub(super) fn parse_body<T: DeserializeOwned>(body: &Bytes) -> ApiResult<T> {
    serde_json::from_slice(body).map_err(|e| ApiError::bad_request(format!("invalid JSON body: {e}")))
}

/// Like [`parse_body`], but an empty body yields `T::default()`.
pub(super) fn parse_body_opt<T: DeserializeOwned + Default>(body: &Bytes) -> ApiResult<T> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        Ok(T::default())
    } else {
        parse_body(body)
    }
}

/// Admin, sid in scope, daemon reachable, server known, server running.
/// Unknown sids get 404 `server` (not 409 as `running_server` alone would).
pub(super) fn admin_running_server(state: &AppState, who: &Principal, sid: i32) -> ApiResult<Server> {
    who.require_admin()?;
    let server = state.scoped_server(who, sid)?;
    if !state.mirror.exists(sid) {
        return Err(ApiError::not_found("server", format!("Server {sid} not found")));
    }
    if !state.mirror.is_running(sid) {
        return Err(ApiError::server_stopped(sid));
    }
    Ok(server)
}

fn channel_not_found(cid: i32) -> ApiError {
    ApiError::not_found("channel", format!("Channel {cid} not found"))
}

/// Map `InvalidChannel` to 404 `channel` for operations whose only channel
/// argument is the path's `cid`.
fn on_channel(cid: i32) -> impl Fn(MumbleError) -> ApiError {
    move |e| match e {
        MumbleError::InvalidChannel => channel_not_found(cid),
        e => e.into(),
    }
}

async fn fetch_channel(server: &Server, cid: i32) -> ApiResult<Channel> {
    server.get_channel_state(cid).await.map_err(on_channel(cid))
}

/// Re-read a channel from murmur and upsert it into the mirror. Returns the
/// rev to report (the upsert's, or the current rev if nothing changed).
async fn refresh_channel(state: &AppState, sid: i32, server: &Server, cid: i32) -> ApiResult<(u64, Channel)> {
    let c = fetch_channel(server, cid).await?;
    let rev = state
        .mirror
        .upsert_channel(sid, c.clone())
        .or_else(|| state.mirror.rev(sid))
        .unwrap_or(0);
    // Return what the mirror holds (the root carries the registername), so
    // the response matches the stream echo.
    let c = state.mirror.channel(sid, cid).unwrap_or(c);
    Ok((rev, c))
}

fn rev_and_channel(rev: u64, c: &Channel) -> Json<Value> {
    Json(json!({ "rev": rev, "channel": live_channel_json(c) }))
}

// ---------------------------------------------------------------------------
// Channel-password ACL convention (design B.4/B.5)
// ---------------------------------------------------------------------------

/// An ACL change is visible (inherited rules, etag) in every descendant
/// channel, so invalidate the whole subtree.
fn invalidate_acl_subtree(state: &AppState, sid: i32, cid: i32) {
    let mut ids = vec![cid];
    if let Some(channels) = state.mirror.channels(sid) {
        let mut i = 0;
        while i < ids.len() {
            let p = ids[i];
            ids.extend(channels.values().filter(|c| c.parent == p && c.id != p).map(|c| c.id));
            i += 1;
        }
    }
    for id in ids {
        state.mirror.invalidate(sid, "acl", Some(id as i64));
    }
}

/// Enter|Speak|LinkChannel|Whisper|TextMessage = 0x38C = 908.
const PW_MASK: i32 = perm::ENTER | perm::SPEAK | perm::LINK_CHANNEL | perm::WHISPER | perm::TEXT_MESSAGE;
/// The Mumble 1.6 client also includes Traverse (0x38E); recognised, never written.
const PW_MASK_TRAVERSE: i32 = PW_MASK | perm::TRAVERSE;

fn is_pw_mask(m: i32) -> bool {
    m == PW_MASK || m == PW_MASK_TRAVERSE
}

/// The `#<token>` allow entry. Recognition follows the Mumble client
/// (`ChanACL::isPassword`): apply_subs is not checked, so passwords set by
/// clients (here-only) are recognised as well as the panel's here+subs.
fn is_token_entry(a: &Acl) -> bool {
    a.userid < 0 && a.group.starts_with('#') && a.apply_here && a.deny == 0 && is_pw_mask(a.allow)
}

/// The paired `@all` deny entry.
fn is_deny_all_entry(a: &Acl) -> bool {
    a.userid < 0 && a.group == "all" && a.apply_here && a.allow == 0 && is_pw_mask(a.deny)
}

/// Per-entry `is_password` flags. A deny-all entry is only flagged when a
/// token entry with the same `inherited` flag exists.
fn password_flags(acls: &[Acl]) -> Vec<bool> {
    let has_token = |inh: bool| acls.iter().any(|a| a.inherited == inh && is_token_entry(a));
    let (own_tok, inh_tok) = (has_token(false), has_token(true));
    acls.iter()
        .map(|a| is_token_entry(a) || (is_deny_all_entry(a) && if a.inherited { inh_tok } else { own_tok }))
        .collect()
}

/// A password is set when the channel's OWN entries contain the pair.
fn password_set(info: &AclInfo) -> bool {
    let own = || info.acls.iter().filter(|a| !a.inherited);
    own().any(is_token_entry) && own().any(is_deny_all_entry)
}

// ---------------------------------------------------------------------------
// ACL document
// ---------------------------------------------------------------------------

/// Serialises read-modify-write of channel ACLs within this process (the
/// If-Match check and `setACL` are separate Ice calls).
static ACL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// murmur builds the group list and member lists from `QSet`s, whose
/// iteration order is not stable; sort them so the ETag only changes when
/// the content does. ACL order is meaningful and kept.
fn canonical(mut info: AclInfo) -> AclInfo {
    info.groups.sort_by(|a, b| a.name.cmp(&b.name).then(a.inherited.cmp(&b.inherited)));
    for g in &mut info.groups {
        g.add.sort_unstable();
        g.remove.sort_unstable();
        g.members.sort_unstable();
    }
    info
}

fn acl_etag(info: &AclInfo) -> String {
    etag_of(&serde_json::to_vec(info).unwrap_or_default())
}

async fn fetch_acl(server: &Server, cid: i32) -> ApiResult<AclInfo> {
    Ok(canonical(server.get_acl(cid).await.map_err(on_channel(cid))?))
}

fn same_rule(a: &Acl, b: &Acl) -> bool {
    a.apply_here == b.apply_here
        && a.apply_subs == b.apply_subs
        && a.userid == b.userid
        && a.group == b.group
        && a.allow == b.allow
        && a.deny == b.deny
}

/// Best effort: which ancestor each inherited ACL comes from. Mirrors
/// murmur's getACL walk: from the channel always go to the parent, then keep
/// climbing while the ancestor inherits; ancestors contribute their own
/// `apply_subs` entries, root-most first. Returns one entry per ACL (`None`
/// for own entries or when the match fails).
async fn inherited_from(state: &AppState, sid: i32, server: &Server, cid: i32, info: &AclInfo) -> Vec<Option<i32>> {
    let mut out = vec![None; info.acls.len()];
    if !info.acls.iter().any(|a| a.inherited) {
        return out;
    }
    let Some(channels) = state.mirror.channels(sid) else {
        return out;
    };
    let parent_of = |id: i32| channels.get(&id).map(|c| c.parent).filter(|p| *p >= 0);
    let mut chain: Vec<(i32, Vec<Acl>)> = Vec::new();
    let mut p = parent_of(cid);
    while let Some(pid) = p {
        if chain.len() > 64 {
            return out; // corrupt parent chain in the mirror
        }
        let Ok(pinfo) = server.get_acl(pid).await else {
            return out;
        };
        let own: Vec<Acl> = pinfo.acls.into_iter().filter(|a| !a.inherited && a.apply_subs).collect();
        chain.push((pid, own));
        if !pinfo.inherit {
            break;
        }
        p = parent_of(pid);
    }
    chain.reverse();
    let expected: Vec<(i32, &Acl)> = chain.iter().flat_map(|(id, acls)| acls.iter().map(move |a| (*id, a))).collect();
    let inherited_idx: Vec<usize> = (0..info.acls.len()).filter(|&i| info.acls[i].inherited).collect();
    if expected.len() == inherited_idx.len()
        && expected.iter().zip(&inherited_idx).all(|((_, e), &i)| same_rule(e, &info.acls[i]))
    {
        for ((id, _), &i) in expected.iter().zip(&inherited_idx) {
            out[i] = Some(*id);
        }
    }
    out
}

async fn acl_doc(state: &AppState, sid: i32, server: &Server, cid: i32, info: &AclInfo) -> ApiResult<Value> {
    let flags = password_flags(&info.acls);
    let from = inherited_from(state, sid, server, cid, info).await;
    let acls: Vec<Value> = info
        .acls
        .iter()
        .zip(flags)
        .zip(from)
        .map(|((a, is_pw), from)| {
            json!({
                "apply_here": a.apply_here,
                "apply_subs": a.apply_subs,
                "inherited": a.inherited,
                "inherited_from": from,
                "userid": a.userid,
                "group": a.group,
                "allow": a.allow,
                "deny": a.deny,
                "is_password": is_pw,
            })
        })
        .collect();
    let groups: Vec<Value> = info
        .groups
        .iter()
        .map(|g| {
            json!({
                "name": g.name,
                "inherited": g.inherited,
                "inherit": g.inherit,
                "inheritable": g.inheritable,
                "add": g.add,
                "remove": g.remove,
                "members": g.members,
            })
        })
        .collect();
    let mut uids: BTreeSet<i32> = info.acls.iter().map(|a| a.userid).collect();
    for g in &info.groups {
        uids.extend(g.add.iter().chain(&g.remove).chain(&g.members));
    }
    let uids: Vec<i32> = uids.into_iter().filter(|u| *u >= 0).collect();
    let names = if uids.is_empty() {
        BTreeMap::new()
    } else {
        server.get_user_names(&uids).await?
    };
    let user_names: serde_json::Map<String, Value> = names
        .into_iter()
        .map(|(id, n)| (id.to_string(), Value::String(n)))
        .collect();
    Ok(json!({
        "cid": cid,
        "etag": acl_etag(info),
        "inherit_acls": info.inherit,
        "acls": acls,
        "groups": groups,
        "user_names": user_names,
    }))
}

fn with_etag(doc: Value) -> Response {
    let etag = doc["etag"].as_str().unwrap_or_default().to_owned();
    let mut resp = Json(doc).into_response();
    if let Ok(v) = HeaderValue::from_str(&format!("\"{etag}\"")) {
        resp.headers_mut().insert(header::ETAG, v);
    }
    resp
}

// ---------------------------------------------------------------------------
// Handlers: channels
// ---------------------------------------------------------------------------

pub async fn get_channel(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let c = fetch_channel(&server, cid).await?;
    let info = fetch_acl(&server, cid).await?;
    let is_default = state
        .mirror
        .conf(sid)
        .map(|conf| conf.default_channel == cid)
        .unwrap_or(cid == 0);
    Ok(Json(json!({
        "channel": live_channel_json(&c),
        "description": c.description,
        "is_default": is_default,
        "password_set": password_set(&info),
        "acl_etag": acl_etag(&info),
    })))
}

#[derive(Deserialize)]
struct CreateBody {
    #[serde(default)]
    parent: i32,
    name: String,
    description: Option<String>,
    position: Option<i32>,
}

fn valid_name(name: &str) -> ApiResult<String> {
    let n = name.trim();
    if n.is_empty() {
        return Err(ApiError::invalid_field("name", "channel name is empty"));
    }
    Ok(n.to_owned())
}

pub async fn create_channel(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    body: Bytes,
) -> ApiResult<Response> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: CreateBody = parse_body(&body)?;
    let name = valid_name(&body.name)?;
    let id = server.add_channel(&name, body.parent).await?;
    state
        .audit
        .record(&who, "channel.create", Some(sid), format!("id={id} parent={} name={name}", body.parent));
    // addChannel only takes name and parent; the rest needs setChannelState.
    let extra = if body.description.is_some() || body.position.is_some() {
        match fetch_channel(&server, id).await {
            Ok(mut c) => {
                if let Some(d) = body.description {
                    c.description = d;
                }
                if let Some(p) = body.position {
                    c.position = p;
                }
                server.set_channel_state(&c).await.map_err(ApiError::from)
            }
            Err(e) => Err(e),
        }
    } else {
        Ok(())
    };
    // Insert into the mirror even if the follow-up failed: the channel exists.
    let (rev, c) = refresh_channel(&state, sid, &server, id).await?;
    extra?;
    Ok((StatusCode::CREATED, rev_and_channel(rev, &c)).into_response())
}

#[derive(Deserialize)]
struct PatchBody {
    name: Option<String>,
    parent: Option<i32>,
    position: Option<i32>,
    description: Option<String>,
}

pub async fn patch_channel(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: PatchBody = parse_body(&body)?;
    let mut c = fetch_channel(&server, cid).await?;
    let before = c.clone();
    if let Some(n) = &body.name {
        c.name = valid_name(n)?;
    }
    if let Some(p) = body.parent {
        if cid == 0 && p != c.parent {
            return Err(ApiError::unprocessable("invalid_channel", "the root channel cannot be moved"));
        }
        if p == cid {
            return Err(ApiError::unprocessable("invalid_channel", "a channel cannot be its own parent"));
        }
        c.parent = p;
    }
    if let Some(p) = body.position {
        c.position = p;
    }
    if let Some(d) = body.description {
        c.description = d;
    }
    if c != before {
        // InvalidChannel here means a bad parent or a loop: 422, not 404.
        server.set_channel_state(&c).await?;
        let mut changed = Vec::new();
        if c.name != before.name {
            changed.push(format!("name={}", c.name));
        }
        if c.parent != before.parent {
            changed.push(format!("parent={}", c.parent));
        }
        if c.position != before.position {
            changed.push(format!("position={}", c.position));
        }
        if c.description != before.description {
            changed.push("description".to_owned());
        }
        state
            .audit
            .record(&who, "channel.update", Some(sid), format!("id={cid} {}", changed.join(" ")));
    }
    let (rev, c) = refresh_channel(&state, sid, &server, cid).await?;
    Ok(rev_and_channel(rev, &c))
}

pub async fn delete_channel(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
) -> ApiResult<StatusCode> {
    let server = admin_running_server(&state, &who, sid)?;
    if cid == 0 {
        return Err(ApiError::unprocessable("invalid_channel", "the root channel cannot be removed"));
    }
    let channels = server.get_channels().await?;
    if !channels.contains_key(&cid) {
        return Err(channel_not_found(cid));
    }
    // Subtree, breadth-first from cid.
    let mut subtree = vec![cid];
    let mut i = 0;
    while i < subtree.len() {
        let p = subtree[i];
        subtree.extend(channels.values().filter(|c| c.parent == p && c.id != p).map(|c| c.id));
        i += 1;
    }
    server.remove_channel(cid).await.map_err(on_channel(cid))?;
    state
        .audit
        .record(&who, "channel.delete", Some(sid), format!("id={cid} subtree={}", subtree.len()));

    // murmur fires userStateChanged for moved users and channelRemoved per
    // channel; apply the same to the mirror now (the callbacks then no-op).
    // Users first, so no user points at a removed channel.
    if let Ok(users) = server.get_users().await {
        for u in users.into_values() {
            // Update-only: a user who disconnected meanwhile must not be
            // resurrected by this stale read.
            state.mirror.refresh_user(sid, u);
        }
    }
    for id in subtree.iter().rev() {
        state.mirror.remove_channel(sid, *id);
    }
    // murmur unlinks surviving channels that were linked into the subtree
    // without firing channelStateChanged for them; re-read those.
    let partners: Vec<i32> = channels
        .values()
        .filter(|c| !subtree.contains(&c.id) && c.links.iter().any(|l| subtree.contains(l)))
        .map(|c| c.id)
        .collect();
    for id in partners {
        let _ = refresh_channel(&state, sid, &server, id).await;
    }

    // Reset the default channel if it pointed into the removed subtree.
    let in_subtree = |state: &AppState| {
        state
            .mirror
            .conf(sid)
            .map(|c| subtree.contains(&c.default_channel))
            .unwrap_or(false)
    };
    if in_subtree(&state) {
        server.set_conf("defaultchannel", "").await?;
        state.mirror.set_override(sid, "defaultchannel", None, false);
        if in_subtree(&state) {
            // The global default points there too; pin the root.
            server.set_conf("defaultchannel", "0").await?;
            state.mirror.set_override(sid, "defaultchannel", Some("0"), false);
        }
        state.audit.record(&who, "config.reset", Some(sid), "defaultchannel (channel deleted)");
        state.mirror.invalidate(sid, "config", None);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct LinksBody {
    links: Vec<i32>,
}

pub async fn put_links(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: LinksBody = parse_body(&body)?;
    let wanted: BTreeSet<i32> = body.links.into_iter().collect();
    if wanted.contains(&cid) {
        return Err(ApiError::invalid_field("links", "a channel cannot link to itself"));
    }
    let mut c = fetch_channel(&server, cid).await?;
    let old: BTreeSet<i32> = c.links.iter().copied().collect();
    if old != wanted {
        c.links = wanted.iter().copied().collect();
        server.set_channel_state(&c).await?;
        state.audit.record(
            &who,
            "channel.links",
            Some(sid),
            format!("id={cid} links={:?}", c.links),
        );
    }
    let (rev, c) = refresh_channel(&state, sid, &server, cid).await?;
    // Links are symmetric; refresh the other side of every changed link.
    // Their revs are higher than the one returned, so their events still
    // apply on a client that already applied this response.
    for other in old.symmetric_difference(&wanted) {
        let _ = refresh_channel(&state, sid, &server, *other).await;
    }
    Ok(rev_and_channel(rev, &c))
}

#[derive(Deserialize)]
struct PasswordBody {
    password: String,
}

pub async fn put_password(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: PasswordBody = parse_body(&body)?;
    let _guard = ACL_LOCK.lock().await;
    let info = fetch_acl(&server, cid).await?;
    let mut acls: Vec<Acl> = info.acls.into_iter().filter(|a| !a.inherited).collect();
    let had = acls.iter().any(is_token_entry);
    acls.retain(|a| !is_token_entry(a));
    if had {
        // Remove the paired deny-all only when a token entry was present.
        acls.retain(|a| !is_deny_all_entry(a));
    }
    if !body.password.is_empty() {
        // Written exactly as the Mumble 1.5 client does (ACLEditor.cpp):
        // apply here only, so sub-channels are not password-gated.
        let pair = |group: String, allow: i32, deny: i32| Acl {
            apply_here: true,
            apply_subs: false,
            inherited: false,
            userid: -1,
            group,
            allow,
            deny,
        };
        // Order matters: the token allow must come after the deny-all.
        acls.push(pair("all".to_owned(), 0, PW_MASK));
        acls.push(pair(format!("#{}", body.password), PW_MASK, 0));
    }
    server.set_acl(cid, &acls, &info.groups, info.inherit).await?;
    let after = fetch_acl(&server, cid).await?;
    drop(_guard);
    state.audit.record(
        &who,
        "channel.password",
        Some(sid),
        format!("id={cid} {}", if body.password.is_empty() { "cleared" } else { "set" }),
    );
    invalidate_acl_subtree(&state, sid, cid);
    Ok(Json(json!({
        "password_set": password_set(&after),
        "acl_etag": acl_etag(&after),
    })))
}

#[derive(Deserialize)]
struct MessageBody {
    text: String,
    #[serde(default)]
    tree: bool,
}

pub async fn message(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: MessageBody = parse_body(&body)?;
    if body.text.trim().is_empty() {
        return Err(ApiError::invalid_field("text", "message is empty"));
    }
    server
        .send_message_channel(cid, body.tree, &body.text)
        .await
        .map_err(on_channel(cid))?;
    state
        .audit
        .record(&who, "channel.message", Some(sid), format!("id={cid} tree={}", body.tree));
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Handlers: ACL and permissions
// ---------------------------------------------------------------------------

pub async fn get_acl(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
) -> ApiResult<Response> {
    let server = admin_running_server(&state, &who, sid)?;
    let info = fetch_acl(&server, cid).await?;
    Ok(with_etag(acl_doc(&state, sid, &server, cid, &info).await?))
}

fn default_true() -> bool {
    true
}
fn default_neg1() -> i32 {
    -1
}

#[derive(Deserialize)]
struct RuleIn {
    #[serde(default = "default_true")]
    apply_here: bool,
    #[serde(default = "default_true")]
    apply_subs: bool,
    #[serde(default)]
    inherited: bool,
    #[serde(default = "default_neg1")]
    userid: i32,
    #[serde(default)]
    group: String,
    #[serde(default)]
    allow: i64,
    #[serde(default)]
    deny: i64,
}

#[derive(Deserialize)]
struct GroupIn {
    name: String,
    #[serde(default)]
    inherited: bool,
    #[serde(default = "default_true")]
    inherit: bool,
    #[serde(default = "default_true")]
    inheritable: bool,
    #[serde(default)]
    add: Vec<i32>,
    #[serde(default)]
    remove: Vec<i32>,
}

#[derive(Deserialize)]
struct AclBody {
    inherit_acls: bool,
    acls: Vec<RuleIn>,
    groups: Vec<GroupIn>,
}

fn validate_acl(body: AclBody) -> ApiResult<(Vec<Acl>, Vec<Group>, bool)> {
    let mut errors = serde_json::Map::new();
    let mut acls = Vec::new();
    for (i, r) in body.acls.into_iter().enumerate().filter(|(_, r)| !r.inherited) {
        let has_user = r.userid >= 0;
        let has_group = !r.group.trim().is_empty();
        if has_user == has_group {
            errors.insert(
                format!("acls[{i}]"),
                json!("exactly one of userid >= 0 or a non-empty group is required"),
            );
        }
        for (k, m) in [("allow", r.allow), ("deny", r.deny)] {
            if !(0..=i32::MAX as i64).contains(&m) {
                errors.insert(format!("acls[{i}].{k}"), json!("must be a non-negative 32-bit mask"));
            }
        }
        acls.push(Acl {
            apply_here: r.apply_here,
            apply_subs: r.apply_subs,
            inherited: false,
            userid: if has_group { -1 } else { r.userid },
            group: if has_group { r.group } else { String::new() },
            allow: r.allow as i32,
            deny: r.deny as i32,
        });
    }
    let mut groups = Vec::new();
    let mut seen = BTreeSet::new();
    for (i, g) in body.groups.into_iter().enumerate().filter(|(_, g)| !g.inherited) {
        let name = g.name.trim().to_owned();
        if name.is_empty() {
            errors.insert(format!("groups[{i}].name"), json!("group name is empty"));
        } else if !seen.insert(name.clone()) {
            errors.insert(format!("groups[{i}].name"), json!("duplicate group name"));
        }
        if g.add.iter().chain(&g.remove).any(|u| *u < 0) {
            errors.insert(format!("groups[{i}]"), json!("member ids must be >= 0"));
        }
        groups.push(Group {
            name,
            inherited: false,
            inherit: g.inherit,
            inheritable: g.inheritable,
            add: g.add,
            remove: g.remove,
            members: Vec::new(),
        });
    }
    if !errors.is_empty() {
        return Err(ApiError::invalid_input(Value::Object(errors)));
    }
    Ok((acls, groups, body.inherit_acls))
}

pub async fn put_acl(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let server = admin_running_server(&state, &who, sid)?;
    let body: AclBody = parse_body(&body)?;
    let (acls, groups, inherit) = validate_acl(body)?;
    let guard = ACL_LOCK.lock().await;
    let current = fetch_acl(&server, cid).await?;
    if_match(&headers, &acl_etag(&current))?;
    server.set_acl(cid, &acls, &groups, inherit).await.map_err(on_channel(cid))?;
    let after = fetch_acl(&server, cid).await?;
    drop(guard);
    state.audit.record(
        &who,
        "channel.acl",
        Some(sid),
        format!("id={cid} rules={} groups={} inherit={inherit}", acls.len(), groups.len()),
    );
    invalidate_acl_subtree(&state, sid, cid);
    Ok(with_etag(acl_doc(&state, sid, &server, cid, &after).await?))
}

const PERM_NAMES: &[(i32, &str)] = &[
    (perm::WRITE, "write"),
    (perm::TRAVERSE, "traverse"),
    (perm::ENTER, "enter"),
    (perm::SPEAK, "speak"),
    (perm::MUTE_DEAFEN, "mute_deafen"),
    (perm::MOVE, "move"),
    (perm::MAKE_CHANNEL, "make_channel"),
    (perm::LINK_CHANNEL, "link_channel"),
    (perm::WHISPER, "whisper"),
    (perm::TEXT_MESSAGE, "text_message"),
    (perm::MAKE_TEMP_CHANNEL, "make_temp_channel"),
    (perm::LISTEN, "listen"),
    (perm::KICK, "kick"),
    (perm::BAN, "ban"),
    (perm::REGISTER, "register"),
    (perm::REGISTER_SELF, "self_register"),
    (perm::RESET_USER_CONTENT, "reset_user_content"),
];

#[derive(Deserialize)]
pub struct PermQuery {
    session: i32,
}

pub async fn permissions(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, cid)): Path<(i32, i32)>,
    q: Result<Query<PermQuery>, axum::extract::rejection::QueryRejection>,
) -> ApiResult<Json<Value>> {
    let server = admin_running_server(&state, &who, sid)?;
    let Query(q) = q.map_err(|e| ApiError::bad_request(e.body_text()))?;
    // InvalidSession maps to 404 session via From.
    let mask = server
        .effective_permissions(q.session, cid)
        .await
        .map_err(on_channel(cid))?;
    let granted: Vec<&str> = PERM_NAMES
        .iter()
        .filter(|(bit, _)| mask & bit != 0)
        .map(|(_, n)| *n)
        .collect();
    Ok(Json(json!({
        "session": q.session,
        "channel": cid,
        "mask": mask,
        "granted": granted,
    })))
}
