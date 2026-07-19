use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::Arc;

mod auth;
mod ice;
mod tracker;
mod web;

use ice::Communicator;
use tracker::Tracker;
use web::AppState;

fn env_or(key: &str, default: &str) -> String {
    env::var(key).unwrap_or_else(|_| default.to_string())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Load .env (secrets: CVP_OIDC_*/CVP_DASHBOARD_*) if present; ignore if absent.
    dotenvy::dotenv().ok();

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("MUMBLE_LOG_LEVEL")
                .or_else(|_| tracing_subscriber::EnvFilter::try_new("info"))
                .unwrap(),
        )
        .init();

    let host = env_or("MUMBLE_ICE_HOST", "localhost");
    let port: i32 = env_or("MUMBLE_ICE_PORT", "6502").parse()?;
    let secret = env_or("MUMBLE_ICE_SECRET", "");
    let cb_host = env_or("CVP_ICE_HOST", "localhost");
    let web_host = env_or("CVP_HTTP_HOST", "0.0.0.0");
    let web_port: u16 = env_or("CVP_HTTP_PORT", "5000").parse()?;

    tracing::info!("connecting to Murmur at {host}:{port}");
    let comm = Arc::new(Communicator::connect(&host, port, &secret, &cb_host)?);
    tracing::info!("Murmur version: {}", comm.version()?);

    let server_ids = comm.booted_servers()?;
    tracing::info!("booted servers: {server_ids:?}");

    let mut trackers: HashMap<i32, Arc<Tracker>> = HashMap::new();
    for sid in server_ids {
        let tracker = Tracker::bootstrap(&comm, sid)?;
        comm.register_callbacks(sid, tracker.clone())?;
        tracing::info!("tracker registered for server {sid} ({})", tracker.display_name);
        trackers.insert(sid, tracker);
    }

    if trackers.is_empty() {
        tracing::warn!("no booted servers found; HTTP layer will return empty results");
    }

    // Auth: load OIDC config and fetch discovery + JWKS. Fail fast so the
    // server never comes up with broken authentication.
    let auth_cfg = auth::AuthConfig::from_env().map_err(std::io::Error::other)?;
    tracing::info!("OIDC issuer {}", auth_cfg.issuer);
    if let Some(g) = &auth_cfg.required_group {
        tracing::info!("access restricted to group '{g}'");
    }
    let oidc = auth::Oidc::discover(auth_cfg)
        .await
        .map_err(std::io::Error::other)?;
    tracing::info!("OIDC discovery + JWKS loaded");

    let static_dir = locate_static_dir();
    let state = AppState { trackers: Arc::new(trackers) };
    let app = web::router(state, static_dir, oidc);

    let addr: std::net::SocketAddr = format!("{web_host}:{web_port}")
        .parse()
        .map_err(|e| std::io::Error::other(format!("invalid CVP_HTTP_HOST/PORT: {e}")))?;

    // TLS is terminated in-process (no reverse proxy). Both must be set to
    // enable HTTPS; with neither, we serve plain HTTP (local dev).
    let tls_cert = std::env::var("CVP_TLS_CERT").ok().filter(|s| !s.is_empty());
    let tls_key = std::env::var("CVP_TLS_KEY").ok().filter(|s| !s.is_empty());

    let handle = axum_server::Handle::new();
    tokio::spawn(shutdown_signal(handle.clone()));

    let serve = match (tls_cert, tls_key) {
        (Some(cert), Some(key)) => serve_https(addr, app, handle, cert, key).await,
        (None, None) => {
            tracing::info!(
                "HTTP listening on {addr} (plain HTTP; terminate TLS at a reverse proxy, \
                 or build with --features tls and set CVP_TLS_CERT/CVP_TLS_KEY)"
            );
            axum_server::bind(addr)
                .handle(handle)
                .serve(app.into_make_service())
                .await
        }
        _ => {
            return Err(std::io::Error::other(
                "set both CVP_TLS_CERT and CVP_TLS_KEY, or neither",
            )
            .into())
        }
    };
    serve?;

    tracing::info!("shutting down");
    // `comm` Drop fires here, calling mcp_destroy.
    drop(comm);
    Ok(())
}

/// Serve HTTPS from PEM cert/key files. Compiled only with the `tls` feature;
/// the default build terminates TLS at a reverse proxy instead.
#[cfg(feature = "tls")]
async fn serve_https(
    addr: std::net::SocketAddr,
    app: axum::Router,
    handle: axum_server::Handle,
    cert: String,
    key: String,
) -> std::io::Result<()> {
    // rustls 0.23 needs a process-default crypto provider before a ServerConfig
    // is built; install the one already in-tree (aws-lc-rs).
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(&cert, &key)
        .await
        .map_err(|e| std::io::Error::other(format!("loading TLS cert/key: {e}")))?;
    // Pick up Let's Encrypt renewals without a restart.
    tokio::spawn(reload_tls(tls.clone(), cert.into(), key.into()));
    tracing::info!("HTTPS listening on {addr}");
    axum_server::bind_rustls(addr, tls)
        .handle(handle)
        .serve(app.into_make_service())
        .await
}

/// Stub for the default (no-`tls`) build: reject if TLS env is set so the
/// misconfiguration is loud rather than silently serving plaintext.
#[cfg(not(feature = "tls"))]
async fn serve_https(
    _addr: std::net::SocketAddr,
    _app: axum::Router,
    _handle: axum_server::Handle,
    _cert: String,
    _key: String,
) -> std::io::Result<()> {
    Err(std::io::Error::other(
        "CVP_TLS_CERT/CVP_TLS_KEY are set but this binary was built without the `tls` feature; \
         rebuild with `--features tls`, or unset them and terminate TLS at a reverse proxy",
    ))
}

fn locate_static_dir() -> PathBuf {
    if let Ok(s) = std::env::var("CVP_STATIC_DIR") {
        return PathBuf::from(s);
    }
    PathBuf::from("static")
}

async fn shutdown_signal(handle: axum_server::Handle) {
    use tokio::signal::unix::{signal, SignalKind};
    let mut int = signal(SignalKind::interrupt()).expect("install SIGINT");
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM");
    tokio::select! {
        _ = int.recv()  => tracing::info!("SIGINT received"),
        _ = term.recv() => tracing::info!("SIGTERM received"),
    }
    // Give in-flight requests (incl. SSE) a moment, then stop accepting.
    handle.graceful_shutdown(Some(std::time::Duration::from_secs(10)));
}

/// Periodically reload the TLS cert/key from disk so certbot/Let's Encrypt
/// renewals take effect without restarting the process.
#[cfg(feature = "tls")]
async fn reload_tls(
    tls: axum_server::tls_rustls::RustlsConfig,
    cert: PathBuf,
    key: PathBuf,
) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(12 * 3600)).await;
        match tls.reload_from_pem_file(&cert, &key).await {
            Ok(()) => tracing::info!("TLS certificate reloaded"),
            Err(e) => tracing::warn!("TLS certificate reload failed: {e}"),
        }
    }
}
