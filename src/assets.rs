//! Frontend assets: embedded at build time (or served from `CVP_STATIC_DIR`
//! for development), versioned under `/assets/<build>/`, with the app shell
//! served for every client-side route (design A.1, E.4).

use std::path::PathBuf;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::get,
    Router,
};
use rust_embed::RustEmbed;
use sha2::Digest;

use crate::auth::oidc::shell_principal;
use crate::AppState;

#[derive(RustEmbed)]
#[folder = "static/"]
#[exclude = "js/mock/*"]
#[exclude = "dev/*"]
struct Embedded;

pub const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; \
img-src 'self' data: blob:; frame-src 'self'; connect-src 'self'; base-uri 'none'; \
frame-ancestors 'none'; form-action 'self'";

#[derive(Clone)]
pub struct Assets {
    /// `None` = embedded.
    dir: Option<PathBuf>,
    pub build_id: String,
}

impl Assets {
    pub fn new(static_dir: Option<&str>) -> Self {
        match static_dir {
            Some(d) => Self {
                dir: Some(PathBuf::from(d)),
                build_id: "dev".to_owned(),
            },
            None => {
                let mut h = sha2::Sha256::new();
                let mut names: Vec<_> = Embedded::iter().collect();
                names.sort();
                for n in &names {
                    if let Some(f) = Embedded::get(n) {
                        h.update(n.as_bytes());
                        h.update(f.data.as_ref());
                    }
                }
                Self {
                    dir: None,
                    build_id: hex::encode(&h.finalize()[..6]),
                }
            }
        }
    }

    pub fn is_dev(&self) -> bool {
        self.dir.is_some()
    }

    pub async fn read(&self, rel: &str) -> Option<Vec<u8>> {
        if rel.contains("..") {
            return None;
        }
        match &self.dir {
            Some(d) => tokio::fs::read(d.join(rel)).await.ok(),
            None => Embedded::get(rel).map(|f| f.data.into_owned()),
        }
    }
}

fn with_type(bytes: Vec<u8>, rel: &str, cache: &'static str) -> Response {
    let mime = mime_guess::from_path(rel).first_or_octet_stream();
    let mut r = Body::from(bytes).into_response();
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_str(mime.as_ref()).unwrap());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    r
}

async fn file(state: &AppState, rel: &str, cache: &'static str) -> Response {
    match state.assets.read(rel).await {
        Some(b) => with_type(b, rel, cache),
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

/// `/assets/:build/*path`
async fn versioned(State(state): State<AppState>, Path((build, path)): Path<(String, String)>) -> Response {
    if build != state.assets.build_id {
        return (StatusCode::NOT_FOUND, "unknown build").into_response();
    }
    let cache = if state.assets.is_dev() {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };
    file(&state, &path, cache).await
}

/// The app shell, cookie-guarded.
async fn shell(State(state): State<AppState>, req: Request) -> Response {
    let (parts, _) = req.into_parts();
    if parts.uri.path() != "/login" {
        if let Err(redirect) = shell_principal(&state, &parts).await {
            return redirect;
        }
    }
    let Some(bytes) = state.assets.read("index.html").await else {
        return (StatusCode::NOT_FOUND, "index.html missing; frontend not built").into_response();
    };
    let html = String::from_utf8_lossy(&bytes).replace("{{BUILD}}", &state.assets.build_id);
    let mut r = axum::response::Html(html).into_response();
    let h = r.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("same-origin"));
    r
}

/// Legacy viewer page, cookie-guarded.
async fn legacy_viewer(State(state): State<AppState>, req: Request) -> Response {
    let (parts, _) = req.into_parts();
    if let Err(redirect) = shell_principal(&state, &parts).await {
        return redirect;
    }
    file(&state, "server_viewer.html", "no-cache").await
}

async fn favicon(State(state): State<AppState>) -> Response {
    file(&state, "favicon.ico", "public, max-age=86400").await
}

async fn theme_init(State(state): State<AppState>) -> Response {
    file(&state, "theme-init.js", "no-cache").await
}

async fn manifest(State(state): State<AppState>) -> Response {
    file(&state, "manifest.webmanifest", "no-cache").await
}

async fn icon(State(state): State<AppState>, Path(name): Path<String>) -> Response {
    file(&state, &format!("icons/{name}"), "public, max-age=86400").await
}

async fn s_redirect(Path(sid): Path<i32>) -> Redirect {
    Redirect::to(&format!("/s/{sid}/live"))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(shell))
        .route("/login", get(shell))
        .route("/settings", get(shell))
        .route("/settings/*rest", get(shell))
        .route("/activity", get(shell))
        .route("/servers/new", get(shell))
        .route("/s/:sid", get(s_redirect))
        .route("/s/:sid/*rest", get(shell))
        .route("/web", get(legacy_viewer))
        .route("/favicon.ico", get(favicon))
        .route("/manifest.webmanifest", get(manifest))
        .route("/theme-init.js", get(theme_init))
        .route("/icons/:name", get(icon))
        .route("/assets/:build/*path", get(versioned))
}
