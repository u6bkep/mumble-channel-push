//! mumble-admin: admin panel and live channel viewer for Mumble servers.

mod api;
mod assets;
mod audit;
mod auth;
mod config;
mod db;
mod legacy;
mod mirror;

use std::sync::Arc;

use axum::{
    routing::get,
    Router,
};
use mumble_ice::{ClientConfig, MumbleClient};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<config::AppConfig>,
    pub db: db::Db,
    pub audit: audit::Audit,
    pub oidc: Option<Arc<auth::oidc::Oidc>>,
    pub client: MumbleClient,
    pub mirror: Arc<mirror::Mirror>,
    pub assets: Arc<assets::Assets>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("MUMBLE_LOG_LEVEL")
                .or_else(|_| tracing_subscriber::EnvFilter::try_new("info"))
                .unwrap(),
        )
        .init();

    let config = Arc::new(config::AppConfig::from_env().map_err(std::io::Error::other)?);
    if config.dev_insecure_admin {
        tracing::warn!("CVP_DEV_INSECURE_ADMIN=1: EVERY request is treated as an admin. Never expose this.");
    }

    let db = db::Db::open(&config.db_path)?;
    tracing::info!("database {}", config.db_path);

    let oidc = match auth::oidc::OidcConfig::from_env(&config.public_url).map_err(std::io::Error::other)? {
        Some(cfg) => {
            tracing::info!("OIDC issuer {}", cfg.issuer);
            Some(auth::oidc::Oidc::discover(cfg).await.map_err(std::io::Error::other)?)
        }
        None => {
            tracing::warn!("OIDC not configured (CVP_AUTHENTIK_URL/CVP_OIDC_*); browser login disabled");
            None
        }
    };
    match &config.admin_group {
        Some(a) => tracing::info!("admin group '{a}'"),
        None => tracing::warn!("CVP_ADMIN_GROUP unset: no OIDC user will be an admin"),
    }
    match &config.required_group {
        Some(g) => tracing::info!("viewer access requires group '{g}'"),
        None => tracing::warn!("CVP_REQUIRED_GROUP unset: every account at the identity provider can sign in as a viewer"),
    }

    let mut ice_cfg = ClientConfig::new(config.ice_host.clone(), config.ice_port);
    ice_cfg.secret = config.ice_secret.clone();
    ice_cfg.callback_host = config.ice_callback_host.clone();
    ice_cfg.callback_bind = format!("0.0.0.0:{}", config.ice_callback_port);
    let (client, events) = MumbleClient::start(ice_cfg).await?;
    tracing::info!(
        "mumble ice {}:{} (callbacks advertised at {}:{})",
        config.ice_host,
        config.ice_port,
        config.ice_callback_host,
        client.callback_port()
    );

    let mirror = mirror::Mirror::new(
        config
            .mumble_public_host
            .clone()
            .or_else(|| config.public_host()),
    );
    tokio::spawn(mirror::run_feed(mirror.clone(), client.clone(), events));

    let assets = Arc::new(assets::Assets::new(config.static_dir.as_deref()));
    tracing::info!(
        "frontend build {} ({})",
        assets.build_id,
        if assets.is_dev() { "from CVP_STATIC_DIR" } else { "embedded" }
    );

    let state = AppState {
        config: config.clone(),
        db: db.clone(),
        audit: audit::Audit::new(db),
        oidc,
        client,
        mirror,
        assets,
    };

    let app = Router::new()
        .nest("/api/v1", api::router())
        .route("/auth/login", get(auth::oidc::auth_login))
        .route("/auth/callback", get(auth::oidc::auth_callback))
        .route("/auth/logout", get(auth::oidc::auth_logout).post(auth::oidc::auth_logout))
        .route("/auth/kiosk", get(auth::kiosk::auth_kiosk))
        .route("/servers", get(legacy::servers))
        .route("/:sid", get(legacy::tree))
        .route("/listen/:sid", get(legacy::listen))
        .merge(assets::router())
        .with_state(state);

    let addr: std::net::SocketAddr = format!("{}:{}", config.http_host, config.http_port)
        .parse()
        .map_err(|e| std::io::Error::other(format!("invalid CVP_HTTP_HOST/PORT: {e}")))?;
    let handle = axum_server::Handle::new();
    tokio::spawn(shutdown_signal(handle.clone()));
    let service = app.into_make_service_with_connect_info::<std::net::SocketAddr>();

    match (config.tls_cert.clone(), config.tls_key.clone()) {
        (Some(cert), Some(key)) => serve_https(addr, service, handle, cert, key).await?,
        (None, None) => {
            tracing::info!("HTTP listening on {addr}");
            axum_server::bind(addr).handle(handle).serve(service).await?;
        }
        _ => {
            return Err(std::io::Error::other("set both CVP_TLS_CERT and CVP_TLS_KEY, or neither").into());
        }
    }
    tracing::info!("shutting down");
    Ok(())
}

type Service = axum::extract::connect_info::IntoMakeServiceWithConnectInfo<Router, std::net::SocketAddr>;

#[cfg(feature = "tls")]
async fn serve_https(
    addr: std::net::SocketAddr,
    service: Service,
    handle: axum_server::Handle,
    cert: String,
    key: String,
) -> std::io::Result<()> {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let tls = axum_server::tls_rustls::RustlsConfig::from_pem_file(&cert, &key)
        .await
        .map_err(|e| std::io::Error::other(format!("loading TLS cert/key: {e}")))?;
    let (c, k) = (cert.clone(), key.clone());
    let t2 = tls.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(12 * 3600)).await;
            match t2.reload_from_pem_file(&c, &k).await {
                Ok(()) => tracing::info!("TLS certificate reloaded"),
                Err(e) => tracing::warn!("TLS certificate reload failed: {e}"),
            }
        }
    });
    tracing::info!("HTTPS listening on {addr}");
    axum_server::bind_rustls(addr, tls).handle(handle).serve(service).await
}

#[cfg(not(feature = "tls"))]
async fn serve_https(
    _addr: std::net::SocketAddr,
    _service: Service,
    _handle: axum_server::Handle,
    _cert: String,
    _key: String,
) -> std::io::Result<()> {
    Err(std::io::Error::other(
        "CVP_TLS_CERT/CVP_TLS_KEY are set but this binary was built without the `tls` feature",
    ))
}

async fn shutdown_signal(handle: axum_server::Handle) {
    use tokio::signal::unix::{signal, SignalKind};
    let mut int = signal(SignalKind::interrupt()).expect("install SIGINT");
    let mut term = signal(SignalKind::terminate()).expect("install SIGTERM");
    tokio::select! {
        _ = int.recv()  => tracing::info!("SIGINT received"),
        _ = term.recv() => tracing::info!("SIGTERM received"),
    }
    handle.graceful_shutdown(Some(std::time::Duration::from_secs(10)));
}
