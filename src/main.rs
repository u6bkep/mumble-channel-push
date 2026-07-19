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

    let bind = format!("{web_host}:{web_port}");
    tracing::info!("HTTP listening on {bind}");
    let listener = tokio::net::TcpListener::bind(&bind).await?;

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    tracing::info!("shutting down");
    // `comm` Drop fires here, calling mcp_destroy.
    drop(comm);
    Ok(())
}

fn locate_static_dir() -> PathBuf {
    if let Ok(s) = std::env::var("CVP_STATIC_DIR") {
        return PathBuf::from(s);
    }
    PathBuf::from("static")
}

async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut int = signal(SignalKind::interrupt()).expect("install SIGINT");
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM");
    tokio::select! {
        _ = int.recv()  => tracing::info!("SIGINT received"),
        _ = term.recv() => tracing::info!("SIGTERM received"),
    }
}
