//! Per-server configuration editor (design D.8 "Config", page B.9).
//!
//! Two layers exist on the daemon: the ini defaults (`Meta.getDefaultConf`,
//! mirrored in `Mirror::defaults`) and per-server overrides
//! (`getAllConf`/`setConf`). The panel merges them. The catalog below says,
//! for every key Mumble 1.5.735 honours per server, how to edit it and when a
//! change takes effect (ice survey §D: LIVE, RESTART and the broken keys).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use axum::{
    extract::{Path, State},
    routing::{get, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/servers/:sid/config", get(get_config))
        .route("/servers/:sid/config/:key", put(put_key).delete(delete_key))
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/// When a change to a key takes effect (ConfigRow `apply`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Apply {
    /// `setLiveConf` applies it immediately.
    Live,
    /// Applied live, but only clients connecting afterwards see it.
    NewConnections,
    /// Read only in `Server::readParams`, i.e. at the next start.
    Restart,
    /// Applied live, but `readParams` never reads the per-server value, so
    /// the override is ignored after a restart.
    LostOnRestart,
    /// Known to be mishandled by this murmur version (see notes).
    Broken,
    /// Edited elsewhere in the panel (Home's start/stop, Certificate page).
    Managed,
}

impl Apply {
    fn as_str(self) -> &'static str {
        match self {
            Apply::Live => "live",
            Apply::NewConnections => "new_connections",
            Apply::Restart => "restart",
            Apply::LostOnRestart => "lost_on_restart",
            Apply::Broken => "broken",
            Apply::Managed => "managed",
        }
    }

    fn needs_restart(self) -> bool {
        matches!(self, Apply::Restart | Apply::Broken)
    }
}

/// Editor type (ConfigRow `type`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Int,
    Bool,
    Tribool,
    Str,
    Secret,
    Regex,
    Html,
    Channel,
    Port,
    Path,
    Raw,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Int => "int",
            Kind::Bool => "bool",
            Kind::Tribool => "tribool",
            Kind::Str => "string",
            Kind::Secret => "secret",
            Kind::Regex => "regex",
            Kind::Html => "html",
            Kind::Channel => "channel",
            Kind::Port => "port",
            Kind::Path => "path",
            Kind::Raw => "raw",
        }
    }
}

pub struct Entry {
    pub key: &'static str,
    pub label: &'static str,
    pub group: &'static str,
    pub kind: Kind,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub apply: Apply,
    pub help: &'static str,
    /// murmur's compiled-in default (MetaParams), shown when
    /// `getDefaultConf` does not report the key. The ini may override it,
    /// which Ice cannot tell us.
    pub builtin: Option<&'static str>,
    pub note: Option<&'static str>,
}

fn e(key: &'static str, label: &'static str, group: &'static str, kind: Kind, apply: Apply, help: &'static str) -> Entry {
    Entry {
        key,
        label,
        group,
        kind,
        min: None,
        max: None,
        apply,
        help,
        builtin: None,
        note: None,
    }
}

impl Entry {
    fn range(mut self, min: Option<i64>, max: Option<i64>) -> Self {
        self.min = min;
        self.max = max;
        self
    }
    fn builtin(mut self, v: &'static str) -> Self {
        self.builtin = Some(v);
        self
    }
    fn note(mut self, n: &'static str) -> Self {
        self.note = Some(n);
        self
    }
}

/// Keys that only the ini can set; per-server overrides of them are ignored.
pub const GLOBAL_KEYS: &[&str] = &[
    "listenersperchannel",
    "listenersperuser",
    "kdfiterations",
    "legacypasswordhash",
    "obfuscate",
    "sendversion",
    "sslCiphers",
    "logdays",
    "database",
    "loggroupchanges",
    "logaclchanges",
    "autobanAttempts",
    "autobanTimeframe",
    "autobanTime",
    "autobanSuccessfulConnections",
];

/// Written through the certificate endpoints; `key` and `passphrase` are
/// write-only on the server (getConf throws WriteOnlyException).
const CERT_KEYS: &[&str] = &["certificate", "key", "passphrase"];

/// The key murmur 1.5 actually reads for the plugin message limit.
const PLUGIN_LIMIT_TYPO: &str = "mpluginessagelimit";

pub fn catalog() -> &'static [Entry] {
    static CATALOG: OnceLock<Vec<Entry>> = OnceLock::new();
    CATALOG.get_or_init(build_catalog)
}

fn build_catalog() -> Vec<Entry> {
    use Apply::*;
    use Kind::*;
    let n0 = Some(0);
    let n1 = Some(1);
    vec![
        // identity
        e("registername", "Server name", "identity", Str, Live,
            "Name of the root channel, also used for the public server list and Bonjour.")
            .note("Clients see it as the root channel's name; connected clients get the change live."),
        e("welcometext", "Welcome text", "identity", Html, NewConnections,
            "Message sent to clients when they connect; empty sends none."),
        e("welcometextfile", "Welcome text file", "identity", Path, Restart,
            "File on the Mumble host to read the welcome text from; ignored when welcome text is set."),
        e("defaultchannel", "Default channel", "identity", Channel, Live,
            "Channel new users (or users without a remembered channel) are placed in.")
            .range(n0, None),
        // access
        e("password", "Server password", "access", Secret, Live,
            "Password required to join; empty means no password."),
        e("certrequired", "Require certificate", "access", Bool, Live,
            "Only allow clients that present a certificate."),
        e("forceExternalAuth", "Force external authentication", "access", Bool, Live,
            "Reject users the external Ice authenticator does not know, instead of falling back to the database."),
        // limits
        e("users", "Max users", "limits", Int, Live,
            "Maximum number of concurrent clients on this server.")
            .range(n1, None),
        e("usersperchannel", "Max users per channel", "limits", Int, Live,
            "Maximum number of users in one channel; 0 means no limit.")
            .range(n0, None)
            .builtin("0"),
        e("bandwidth", "Max bandwidth", "limits", Int, Live,
            "Maximum bandwidth in bits per second a client may send speech at.")
            .range(n1, None),
        // messages
        e("textmessagelength", "Max text message length", "messages", Int, Live,
            "Maximum length of text messages in characters; 0 means no limit.")
            .range(n0, None),
        e("imagemessagelength", "Max image message length", "messages", Int, Live,
            "Maximum length of text messages with image data, in bytes; 0 means no limit.")
            .range(n0, None)
            .builtin("131072"),
        e("allowhtml", "Allow HTML", "messages", Bool, Live,
            "Allow HTML in messages, user comments and channel descriptions."),
        e("messagelimit", "Message rate limit", "messages", Int, Live,
            "Messages per second a user may send over a longer period (minimum 1).")
            .range(n1, None)
            .builtin("1"),
        e("messageburst", "Message burst", "messages", Int, Live,
            "Number of messages a user may send in a short burst (minimum 1).")
            .range(n1, None)
            .builtin("5"),
        e("pluginmessagelimit", "Plugin message rate limit", "messages", Int, Broken,
            "Plugin messages per second a client may send over a longer period (minimum 1).")
            .range(n1, None)
            .builtin("4"),
        e("pluginmessageburst", "Plugin message burst", "messages", Int, Restart,
            "Number of plugin messages a client may send in a short burst (minimum 1).")
            .range(n1, None)
            .builtin("15"),
        // channels & names
        e("channelnestinglimit", "Channel nesting limit", "channels", Int, Live,
            "Maximum depth of channel nesting.")
            .range(n1, None),
        e("channelcountlimit", "Channel count limit", "channels", Int, Live,
            "Maximum number of channels on this server; 0 means no limit.")
            .range(n0, None),
        e("channelname", "Channel name pattern", "channels", Regex, Live,
            "Regular expression channel names must match."),
        e("username", "User name pattern", "channels", Regex, Live,
            "Regular expression user names must match."),
        e("rememberchannel", "Remember channel", "channels", Bool, Live,
            "Move returning registered users back to the channel they were last in."),
        e("rememberchannelduration", "Remember channel for", "channels", Int, Live,
            "How many seconds the last channel is remembered; 0 means forever.")
            .range(n0, None),
        // public listing
        e("registerpassword", "Registration password", "registration", Secret, Live,
            "Password that protects this server's entry in the public server list."),
        e("registerhostname", "Registration hostname", "registration", Str, Live,
            "Hostname announced to the public server list; leave empty unless the address is static."),
        e("registerlocation", "Registration location", "registration", Str, Live,
            "Two-letter country code announced to the public server list."),
        e("registerurl", "Registration URL", "registration", Str, Live,
            "Website announced to the public server list."),
        // client hints
        e("suggestversion", "Suggested client version", "suggestions", Str, Live,
            "Clients older than this version (X.Y.Z) are told to upgrade when they connect."),
        e("suggestpositional", "Suggest positional audio", "suggestions", Tribool, Live,
            "Tell clients whose positional audio setting differs that the server recommends it on (true) or off (false)."),
        e("suggestpushtotalk", "Suggest push-to-talk", "suggestions", Tribool, Live,
            "Tell clients whose push-to-talk setting differs that the server recommends it on (true) or off (false)."),
        e("opusthreshold", "Opus threshold", "suggestions", Int, Live,
            "Percentage of clients with Opus support needed to force Opus; 0 always uses Opus.")
            .range(n0, Some(100)),
        // network
        e("host", "Bind address", "network", Str, Restart,
            "Addresses or hostnames to bind to, separated by spaces; empty binds all."),
        e("port", "Port", "network", Port, Restart,
            "TCP and UDP port to listen on.")
            .range(n1, Some(65535)),
        e("timeout", "Timeout", "network", Int, Live,
            "Seconds without traffic after which a dead client is disconnected.")
            .range(n1, None),
        e("allowping", "Allow ping", "network", Bool, Live,
            "Answer UDP pings, which exposes the user count, max users and bandwidth to unauthenticated clients.")
            .builtin("true"),
        e("bonjour", "Bonjour", "network", Bool, Live,
            "Announce the server on the local network via Bonjour/zeroconf."),
        // security
        e("certificate", "Certificate", "security", Str, Managed,
            "TLS certificate (PEM) this server presents; managed on the Certificate page.")
            .note("Set through the Certificate page, which applies it live with its key."),
        e("sslDHParams", "DH parameters", "security", Str, Restart,
            "Diffie-Hellman parameters: a PEM block or a named group such as @ffdhe2048."),
        // advanced
        e("allowrecording", "Allow recording", "advanced", Bool, LostOnRestart,
            "Allow clients to use the built-in recording feature; clients that record anyway are kicked.")
            .builtin("true")
            .note("Applies live, but Mumble never reads the per-server value at start, so after a restart the ini setting applies again."),
        e("broadcastlistenervolumeadjustments", "Broadcast listener volume", "advanced", Bool, Live,
            "Send channel listener volume adjustments to all clients, not just the listener.")
            .builtin("false"),
        e("boot", "Start on daemon boot", "advanced", Bool, Managed,
            "Start this server automatically when the Mumble daemon starts.")
            .builtin("true")
            .note("Managed by start/stop on the Home page; read only at daemon start."),
    ]
}

pub fn entry(key: &str) -> Option<&'static Entry> {
    catalog().iter().find(|e| e.key == key)
}

/// Keys never shown or accepted: Ice endpoint and secrets.
pub fn is_redacted(key: &str) -> bool {
    key.to_ascii_lowercase().contains("secret") || key.eq_ignore_ascii_case("ice")
}

/// Names that refer to a catalog key under another spelling.
fn canonical_key(key: &str) -> &str {
    match key {
        "serverpassword" => "password",
        PLUGIN_LIMIT_TYPO => "pluginmessagelimit",
        k => k,
    }
}

// ---------------------------------------------------------------------------
// Row building
// ---------------------------------------------------------------------------

struct Ctx {
    sid: i32,
    overrides: BTreeMap<String, String>,
    defaults: BTreeMap<String, String>,
    restart_pending: BTreeSet<String>,
    /// murmur < 1.6 reads the plugin message limit under a misspelled key.
    plugin_typo: bool,
}

impl Ctx {
    fn new(state: &AppState, sid: i32, overrides: BTreeMap<String, String>) -> Self {
        let restart_pending = state
            .mirror
            .summary_json(sid)
            .and_then(|s| {
                s.get("restart_pending").and_then(|v| v.as_array()).map(|a| {
                    a.iter()
                        .filter_map(|k| k.as_str().map(str::to_owned))
                        .collect()
                })
            })
            .unwrap_or_default();
        let plugin_typo = state
            .mirror
            .version()
            .map(|v| !v.at_least(1, 6))
            .unwrap_or(true);
        Self {
            sid,
            overrides,
            defaults: state.mirror.defaults(),
            restart_pending,
            plugin_typo,
        }
    }

    /// The key the value is stored under on the server.
    fn storage_key(&self, e: &Entry) -> &'static str {
        if e.key == "pluginmessagelimit" && self.plugin_typo {
            PLUGIN_LIMIT_TYPO
        } else {
            e.key
        }
    }

    fn apply(&self, e: &Entry) -> Apply {
        if e.key == "pluginmessagelimit" && !self.plugin_typo {
            Apply::Restart
        } else {
            e.apply
        }
    }

    fn override_of(&self, key: &str) -> Option<String> {
        self.overrides.get(key).filter(|v| !v.trim().is_empty()).cloned()
    }

    /// Default value, plus a note when it is not the daemon-reported one.
    fn default_of(&self, e: &Entry) -> (Option<String>, Option<&'static str>) {
        if e.key == "port" {
            let base: i32 = self
                .defaults
                .get("port")
                .and_then(|p| p.trim().parse().ok())
                .unwrap_or(64738);
            return (Some((base + self.sid - 1).to_string()), None);
        }
        if let Some(v) = self.defaults.get(e.key) {
            return (Some(v.clone()), None);
        }
        match e.builtin {
            Some(b) => (
                Some(b.to_owned()),
                Some("The daemon does not report this default over Ice; Mumble's built-in default is shown, and the ini may set another."),
            ),
            None => (None, None),
        }
    }

    fn row(&self, e: &Entry) -> Value {
        let skey = self.storage_key(e);
        let value = self.override_of(skey);
        let (default, default_note) = self.default_of(e);
        let effective = value.clone().or_else(|| default.clone());
        let apply = self.apply(e);
        let mut notes: Vec<String> = Vec::new();
        if let Some(n) = e.note {
            notes.push(n.to_owned());
        }
        if e.key == "pluginmessagelimit" && self.plugin_typo {
            notes.push(format!(
                "Mumble 1.5 only reads the misspelled key {PLUGIN_LIMIT_TYPO}, and only at start; the panel writes that key."
            ));
            if let Some(stray) = self.override_of("pluginmessagelimit") {
                notes.push(format!(
                    "An ignored override under the correct spelling is also stored ({stray}); saving or resetting removes it."
                ));
            }
        }
        if let Some(n) = default_note {
            notes.push(n.to_owned());
        }
        json!({
            "key": e.key,
            "label": e.label,
            "group": e.group,
            "type": e.kind.as_str(),
            "min": e.min,
            "max": e.max,
            "help": e.help,
            "source": if value.is_some() { "override" } else { "default" },
            "value": value,
            "default": default,
            "effective": effective,
            "apply": apply.as_str(),
            "pending_restart": self.restart_pending.contains(e.key),
            "notes": if notes.is_empty() { Value::Null } else { Value::String(notes.join(" ")) },
        })
    }

    /// Row for an override that is not in the catalog.
    fn raw_row(&self, key: &str) -> Value {
        let value = self.override_of(key);
        let default = self.defaults.get(key).cloned();
        let effective = value.clone().or_else(|| default.clone());
        let notes = if GLOBAL_KEYS.contains(&key) {
            "Global-only key: Mumble ignores per-server overrides of it; set it in the ini instead."
        } else {
            "Not a key Mumble reads per server; it is stored but probably has no effect."
        };
        json!({
            "key": key,
            "label": key,
            "group": "other",
            "type": Kind::Raw.as_str(),
            "min": null,
            "max": null,
            "help": "",
            "source": if value.is_some() { "override" } else { "default" },
            "value": value,
            "default": default,
            "effective": effective,
            "apply": "unknown",
            "pending_restart": self.restart_pending.contains(key),
            "notes": notes,
        })
    }

    /// Storage keys the catalog accounts for (so they are not "other").
    fn catalog_storage_keys(&self) -> BTreeSet<&'static str> {
        let mut s: BTreeSet<&'static str> = catalog().iter().map(|e| self.storage_key(e)).collect();
        // Both spellings of the plugin limit belong to its catalog row.
        s.insert("pluginmessagelimit");
        s.insert(PLUGIN_LIMIT_TYPO);
        s
    }

    fn other_rows(&self) -> Vec<Value> {
        let known = self.catalog_storage_keys();
        self.overrides
            .keys()
            .filter(|k| !known.contains(k.as_str()) && !CERT_KEYS.contains(&k.as_str()) && !is_redacted(k))
            .map(|k| self.raw_row(k))
            .collect()
    }

    fn global_rows(&self) -> Vec<Value> {
        let known = self.catalog_storage_keys();
        let mut keys: BTreeSet<&str> = GLOBAL_KEYS.iter().copied().collect();
        for k in self.defaults.keys() {
            if !known.contains(k.as_str()) && !CERT_KEYS.contains(&k.as_str()) {
                keys.insert(k.as_str());
            }
        }
        keys.into_iter()
            .filter(|k| !is_redacted(k))
            .map(|k| json!({ "key": k, "value": self.defaults.get(k) }))
            .collect()
    }

    /// The row for `key` after a write: catalog row or raw row.
    fn row_for(&self, key: &str) -> Value {
        match entry(key) {
            Some(e) => self.row(e),
            None => self.raw_row(key),
        }
    }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::invalid_field("value", msg)
}

fn validate_int(e: &Entry, v: &str) -> ApiResult<String> {
    let n: i64 = v
        .trim()
        .parse()
        .map_err(|_| invalid("must be a whole number"))?;
    let min = e.min.unwrap_or(i32::MIN as i64);
    let max = e.max.unwrap_or(i32::MAX as i64);
    if n < min || n > max {
        let msg = if n > max {
            format!("must be at most {max}")
        } else {
            match (e.min, e.max) {
                (Some(lo), Some(hi)) => format!("must be between {lo} and {hi}"),
                (Some(lo), None) => format!("must be at least {lo}"),
                (None, Some(hi)) => format!("must be at most {hi}"),
                (None, None) => "out of range".to_owned(),
            }
        };
        return Err(invalid(msg));
    }
    Ok(n.to_string())
}

fn validate_bool(v: &str) -> ApiResult<String> {
    match v.trim().to_ascii_lowercase().as_str() {
        "true" => Ok("true".to_owned()),
        "false" => Ok("false".to_owned()),
        _ => Err(invalid("must be \"true\" or \"false\"")),
    }
}

/// Mumble compiles these patterns with Qt's QRegExp. The `regex` crate
/// rejects a few constructs QRegExp accepts (look-ahead, backreferences);
/// those are let through rather than refused.
fn validate_regex(v: &str) -> ApiResult<String> {
    match regex::Regex::new(v) {
        Ok(_) => Ok(v.to_owned()),
        Err(regex::Error::Syntax(msg))
            if msg.contains("look-around") || msg.contains("backreferences") =>
        {
            Ok(v.to_owned())
        }
        Err(regex::Error::Syntax(msg)) => {
            let last = msg.lines().rfind(|l| !l.trim().is_empty()).unwrap_or("invalid regex");
            let last = last.trim();
            let last = last.strip_prefix("error: ").unwrap_or(last);
            Err(invalid(format!("invalid regular expression: {last}")))
        }
        Err(e) => Err(invalid(format!("invalid regular expression: {e}"))),
    }
}

fn validate(state: &AppState, sid: i32, e: &Entry, v: &str) -> ApiResult<String> {
    match e.kind {
        Kind::Int | Kind::Port => validate_int(e, v),
        Kind::Bool | Kind::Tribool => validate_bool(v),
        Kind::Regex => validate_regex(v),
        Kind::Channel => {
            let id = validate_int(e, v)?;
            let cid: i32 = id.parse().map_err(|_| invalid("not a channel id"))?;
            // A stopped server has no channel tree in the mirror; then only
            // the shape can be checked.
            if state.mirror.is_running(sid) {
                let exists = state
                    .mirror
                    .channels(sid)
                    .map(|m| m.contains_key(&cid))
                    .unwrap_or(false);
                if !exists {
                    return Err(invalid(format!("channel {cid} does not exist")));
                }
            }
            Ok(id)
        }
        Kind::Str if e.key == "suggestversion" => {
            let t = v.trim();
            let ok = (2..=3).contains(&t.split('.').count())
                && t.split('.').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()));
            if ok {
                Ok(t.to_owned())
            } else {
                Err(invalid("must be a version like 1.5.0"))
            }
        }
        Kind::Str | Kind::Secret | Kind::Html | Kind::Path | Kind::Raw => Ok(v.to_owned()),
    }
}

fn validate_raw_key(key: &str) -> ApiResult<()> {
    let ok = !key.is_empty()
        && key.len() <= 64
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
    if ok {
        Ok(())
    } else {
        Err(ApiError::invalid_field("key", "keys are 1-64 characters of A-Z, a-z, 0-9, _ - ."))
    }
}

/// Rejects keys that cannot be written through this endpoint at all.
fn check_writable_key(key: &str) -> ApiResult<()> {
    if is_redacted(key) {
        return Err(ApiError::invalid_field("key", "this key cannot be managed through the panel"));
    }
    if CERT_KEYS.contains(&key) {
        return Err(ApiError::invalid_field(
            "key",
            "certificate, key and passphrase are set through /certificate",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

fn require_exists(state: &AppState, sid: i32) -> ApiResult<()> {
    if state.mirror.exists(sid) {
        Ok(())
    } else {
        Err(ApiError::not_found("server", format!("Server {sid} not found")))
    }
}

pub async fn get_config(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    let overrides = server.get_all_conf().await?;
    let ctx = Ctx::new(&state, sid, overrides);
    let keys: Vec<Value> = catalog().iter().map(|e| ctx.row(e)).collect();
    Ok(Json(json!({
        "running": state.mirror.is_running(sid),
        "keys": keys,
        "other": ctx.other_rows(),
        "global": ctx.global_rows(),
    })))
}

#[derive(Deserialize)]
pub struct PutBody {
    value: Value,
}

pub async fn put_key(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, key)): Path<(i32, String)>,
    Json(body): Json<PutBody>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    let key = canonical_key(&key).to_owned();
    check_writable_key(&key)?;
    if GLOBAL_KEYS.contains(&key.as_str()) {
        return Err(ApiError::invalid_field(
            "key",
            "global-only key: Mumble ignores per-server overrides; set it in the ini",
        ));
    }
    let raw = match body.value {
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => return Err(invalid("must be a string")),
    };
    if raw.trim().is_empty() {
        return Err(invalid("empty value; use DELETE to reset to the default"));
    }

    let ctx_pre = Ctx::new(&state, sid, BTreeMap::new());
    let (storage_key, value, needs_restart): (&str, String, bool) = match entry(&key) {
        Some(e) => {
            let v = validate(&state, sid, e, &raw)?;
            (ctx_pre.storage_key(e), v, ctx_pre.apply(e).needs_restart())
        }
        None => {
            validate_raw_key(&key)?;
            (&key, raw, false)
        }
    };

    server.set_conf(storage_key, &value).await?;
    if storage_key == PLUGIN_LIMIT_TYPO {
        // Drop an ignored override under the correct spelling, if any.
        server.set_conf("pluginmessagelimit", "").await?;
        state.mirror.set_override(sid, PLUGIN_LIMIT_TYPO, Some(&value), false);
        state.mirror.set_override(sid, "pluginmessagelimit", None, true);
    } else {
        state.mirror.set_override(sid, storage_key, Some(&value), needs_restart);
    }
    after_write(&state, &server, sid, &key).await;
    state.audit.record(&who, "config.set", Some(sid), format!("key={key}"));

    let ctx = Ctx::new(&state, sid, server.get_all_conf().await?);
    Ok(Json(ctx.row_for(&key)))
}

pub async fn delete_key(
    State(state): State<AppState>,
    who: Principal,
    Path((sid, key)): Path<(i32, String)>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    let key = canonical_key(&key).to_owned();
    check_writable_key(&key)?;

    let ctx_pre = Ctx::new(&state, sid, BTreeMap::new());
    match entry(&key) {
        Some(e) if e.key == "pluginmessagelimit" => {
            // Clear both spellings.
            server.set_conf(PLUGIN_LIMIT_TYPO, "").await?;
            server.set_conf("pluginmessagelimit", "").await?;
            state.mirror.set_override(sid, PLUGIN_LIMIT_TYPO, None, false);
            state
                .mirror
                .set_override(sid, "pluginmessagelimit", None, ctx_pre.apply(e).needs_restart());
        }
        Some(e) => {
            server.set_conf(e.key, "").await?;
            state.mirror.set_override(sid, e.key, None, ctx_pre.apply(e).needs_restart());
        }
        None => {
            validate_raw_key(&key)?;
            server.set_conf(&key, "").await?;
            state.mirror.set_override(sid, &key, None, false);
        }
    }
    after_write(&state, &server, sid, &key).await;
    state.audit.record(&who, "config.delete", Some(sid), format!("key={key}"));

    let ctx = Ctx::new(&state, sid, server.get_all_conf().await?);
    Ok(Json(ctx.row_for(&key)))
}

/// Side effects shared by set and delete.
async fn after_write(state: &AppState, server: &mumble_ice::Server, sid: i32, key: &str) {
    // murmur never renames channel 0 itself (getChannelState(0) keeps
    // "Root"): clients are shown registername as the root's name, via a
    // ChannelState broadcast on change and on connect ("Root" when empty).
    // No callback fires, so mirror what clients see.
    if key == "registername" && state.mirror.is_running(sid) {
        match server.get_channel_state(0).await {
            Ok(mut root) => {
                let regname = state.mirror.conf(sid).map(|c| c.registername).unwrap_or_default();
                root.name = if regname.is_empty() { "Root".to_owned() } else { regname };
                state.mirror.upsert_channel(sid, root);
            }
            Err(e) => tracing::warn!(server = sid, "refreshing root channel failed: {e}"),
        }
    }
    state.mirror.invalidate(sid, "config", None);
}
