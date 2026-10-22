//! Per-server TLS certificate (design D.8 "Certificate", page B.10).
//!
//! The effective certificate is the per-server `certificate` override if set,
//! else the daemon default from `getDefaultConf`. Uploads use
//! `updateCertificate`, which validates the pair and applies it live; on a
//! stopped server the three keys are written with `setConf` and apply at
//! start. The private key is never read back (getConf("key") is write-only).

use axum::{
    extract::{Path, State},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use x509_parser::extensions::GeneralName;
use x509_parser::pem::Pem;

use super::{ApiError, ApiResult};
use crate::auth::Principal;
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/servers/:sid/certificate",
        get(get_certificate).put(put_certificate).delete(delete_certificate),
    )
}

/// Upload size limit per PEM field (the client enforces the same).
const MAX_PEM: usize = 64 * 1024;

fn hex_colon(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(":")
}

/// DER bytes of every CERTIFICATE block in `pem`, in order.
fn cert_ders(pem: &str) -> Result<Vec<Vec<u8>>, String> {
    let mut out = Vec::new();
    for block in Pem::iter_from_buffer(pem.as_bytes()) {
        let block = block.map_err(|e| format!("PEM: {e}"))?;
        if block.label == "CERTIFICATE" {
            out.push(block.contents);
        }
    }
    Ok(out)
}

/// Fields describing the leaf certificate of `pem`.
pub fn describe(pem: &str) -> Result<Value, String> {
    let ders = cert_ders(pem)?;
    let der = ders.first().ok_or("no CERTIFICATE block found")?;
    let (_, cert) = x509_parser::parse_x509_certificate(der).map_err(|e| format!("X.509: {e}"))?;
    let mut sans: Vec<String> = Vec::new();
    if let Ok(Some(ext)) = cert.subject_alternative_name() {
        for name in &ext.value.general_names {
            match name {
                GeneralName::DNSName(d) => sans.push((*d).to_owned()),
                GeneralName::IPAddress(b) => match b.len() {
                    4 => sans.push(std::net::Ipv4Addr::new(b[0], b[1], b[2], b[3]).to_string()),
                    16 => {
                        let a: [u8; 16] = (*b).try_into().unwrap_or([0; 16]);
                        sans.push(std::net::Ipv6Addr::from(a).to_string());
                    }
                    _ => {}
                },
                GeneralName::RFC822Name(m) => sans.push(format!("email:{m}")),
                GeneralName::URI(u) => sans.push(format!("uri:{u}")),
                _ => {}
            }
        }
    }
    Ok(json!({
        "subject": cert.subject().to_string(),
        "issuer": cert.issuer().to_string(),
        "not_before": cert.validity().not_before.timestamp(),
        "not_after": cert.validity().not_after.timestamp(),
        "sans": sans,
        "sha256": hex_colon(&Sha256::digest(der)),
        "sha1": hex_colon(&Sha1::digest(der)),
        "chain_length": ders.len(),
    }))
}

/// Splits `PRIVATE KEY` PEM blocks (any flavour: PKCS#8, RSA, EC,
/// ENCRYPTED) out of `pem`. Returns (rest, key blocks).
fn split_private_keys(pem: &str) -> (String, String) {
    let mut rest = String::new();
    let mut keys = String::new();
    let mut in_key = false;
    for line in pem.lines() {
        let t = line.trim();
        if !in_key && t.starts_with("-----BEGIN ") && t.ends_with("PRIVATE KEY-----") {
            in_key = true;
        }
        if in_key {
            keys.push_str(t);
            keys.push('\n');
            if t.starts_with("-----END ") && t.ends_with("PRIVATE KEY-----") {
                in_key = false;
            }
        } else {
            rest.push_str(line);
            rest.push('\n');
        }
    }
    (rest, keys)
}

fn restart_pending(state: &AppState, sid: i32) -> bool {
    state
        .mirror
        .summary_json(sid)
        .and_then(|s| {
            s.get("restart_pending")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|k| k.as_str() == Some("certificate")))
        })
        .unwrap_or(false)
}

fn require_exists(state: &AppState, sid: i32) -> ApiResult<()> {
    if state.mirror.exists(sid) {
        Ok(())
    } else {
        Err(ApiError::not_found("server", format!("Server {sid} not found")))
    }
}

/// The GET shape for the server's current effective certificate.
async fn current(state: &AppState, server: &mumble_ice::Server, sid: i32) -> ApiResult<Value> {
    let own = server.get_conf("certificate").await?;
    let (source, pem) = if own.trim().is_empty() {
        ("default", state.mirror.defaults().get("certificate").cloned().unwrap_or_default())
    } else {
        ("server", own)
    };
    let mut out = match describe(&pem) {
        Ok(v) => {
            let mut v = v;
            v["parse_error"] = Value::Null;
            v
        }
        Err(e) => json!({
            "subject": null, "issuer": null, "not_before": null, "not_after": null,
            "sans": [], "sha256": null, "sha1": null, "chain_length": 0,
            "parse_error": if pem.trim().is_empty() { "no certificate configured".to_owned() } else { e },
        }),
    };
    out["source"] = json!(source);
    out["pending_restart"] = json!(restart_pending(state, sid));
    Ok(out)
}

pub async fn get_certificate(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    Ok(Json(current(&state, &server, sid).await?))
}

#[derive(Deserialize)]
pub struct PutBody {
    cert_pem: String,
    #[serde(default)]
    key_pem: String,
    #[serde(default)]
    passphrase: String,
}

pub async fn put_certificate(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
    Json(body): Json<PutBody>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    if body.cert_pem.len() > MAX_PEM || body.key_pem.len() > MAX_PEM {
        return Err(ApiError::invalid_input(json!({ "cert_pem": "PEM fields are limited to 64 KB" })));
    }
    let (cert_pem, embedded_key) = split_private_keys(&body.cert_pem);
    let key_pem = if body.key_pem.trim().is_empty() {
        embedded_key
    } else {
        body.key_pem.clone()
    };
    let cert_pem = cert_pem.trim().to_owned() + "\n";
    if key_pem.trim().is_empty() {
        return Err(ApiError::invalid_field("key_pem", "a private key is required"));
    }
    if let Err(e) = describe(&cert_pem) {
        return Err(ApiError::unprocessable(
            "invalid_certificate",
            format!("certificate could not be parsed: {e}"),
        ));
    }

    if state.mirror.is_running(sid) {
        // Validates parse, decryption and that key matches certificate
        // (InvalidInputData -> 422 invalid_certificate), stores the three
        // keys and re-initialises TLS live.
        server
            .update_certificate(&cert_pem, &key_pem, &body.passphrase)
            .await?;
        state.mirror.set_override(sid, "certificate", Some(&cert_pem), false);
        // Applied live: no longer restart-pending even if a DELETE preceded it.
        state.mirror.mark_applied(sid, "certificate");
    } else {
        // Applies at the next start; murmur cannot check the pair now.
        server.set_conf("certificate", &cert_pem).await?;
        server.set_conf("key", &key_pem).await?;
        server.set_conf("passphrase", &body.passphrase).await?;
        state.mirror.set_override(sid, "certificate", Some(&cert_pem), false);
    }
    state.audit.record(&who, "certificate.set", Some(sid), "");
    state.mirror.invalidate(sid, "certificate", None);
    state.mirror.invalidate(sid, "config", None);
    Ok(Json(current(&state, &server, sid).await?))
}

pub async fn delete_certificate(
    State(state): State<AppState>,
    who: Principal,
    Path(sid): Path<i32>,
) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let server = state.scoped_server(&who, sid)?;
    require_exists(&state, sid)?;
    for k in ["certificate", "key", "passphrase"] {
        server.set_conf(k, "").await?;
    }
    // The running server keeps its current certificate until restarted.
    state.mirror.set_override(sid, "certificate", None, true);
    state.audit.record(&who, "certificate.delete", Some(sid), "");
    state.mirror.invalidate(sid, "certificate", None);
    state.mirror.invalidate(sid, "config", None);
    Ok(Json(current(&state, &server, sid).await?))
}
