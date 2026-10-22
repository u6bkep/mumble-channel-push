//! Process configuration from environment variables (and `.env`).

use std::time::Duration;

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.to_string())
}

fn env_opt(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|s| !s.is_empty())
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub ice_host: String,
    pub ice_port: u16,
    pub ice_secret: Option<String>,
    /// Host murmur uses to reach our callback adapter.
    pub ice_callback_host: String,
    /// Fixed callback port, or 0 for ephemeral.
    pub ice_callback_port: u16,

    pub http_host: String,
    pub http_port: u16,
    /// Serve the frontend from this directory instead of the embedded copy.
    pub static_dir: Option<String>,
    /// Public origin, e.g. `https://mumble.example.com` (no trailing slash).
    pub public_url: String,
    /// Host advertised in `mumble://` connect links, if different from the
    /// public URL's host.
    pub mumble_public_host: Option<String>,

    pub db_path: String,
    /// Sliding session lifetime.
    pub session_ttl: Duration,
    /// Absolute maximum session age regardless of activity.
    pub session_max_age: Duration,

    /// Authentik groups: members of `admin_group` are admins; members of
    /// `required_group` (if set) may sign in as viewers; others are refused.
    pub admin_group: Option<String>,
    pub required_group: Option<String>,

    /// DEVELOPMENT ONLY: treat every request as an all-servers admin.
    pub dev_insecure_admin: bool,

    pub tls_cert: Option<String>,
    pub tls_key: Option<String>,
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        let public_url = env_or("CVP_PUBLIC_URL", "http://localhost:5000")
            .trim_end_matches('/')
            .to_owned();
        let dev_insecure_admin = env_opt("CVP_DEV_INSECURE_ADMIN").as_deref() == Some("1");
        let session_days: u64 = env_or("CVP_SESSION_DAYS", "90")
            .parse()
            .map_err(|_| "CVP_SESSION_DAYS must be an integer".to_string())?;
        let session_max_days: u64 = env_or("CVP_SESSION_MAX_DAYS", "365")
            .parse()
            .map_err(|_| "CVP_SESSION_MAX_DAYS must be an integer".to_string())?;
        Ok(Self {
            ice_host: env_or("MUMBLE_ICE_HOST", "localhost"),
            ice_port: env_or("MUMBLE_ICE_PORT", "6502")
                .parse()
                .map_err(|_| "MUMBLE_ICE_PORT must be a port number".to_string())?,
            ice_secret: env_opt("MUMBLE_ICE_SECRET"),
            ice_callback_host: env_or("CVP_ICE_HOST", "localhost"),
            ice_callback_port: env_or("CVP_ICE_CALLBACK_PORT", "0")
                .parse()
                .map_err(|_| "CVP_ICE_CALLBACK_PORT must be a port number".to_string())?,
            http_host: env_or("CVP_HTTP_HOST", "0.0.0.0"),
            http_port: env_or("CVP_HTTP_PORT", "5000")
                .parse()
                .map_err(|_| "CVP_HTTP_PORT must be a port number".to_string())?,
            static_dir: env_opt("CVP_STATIC_DIR"),
            public_url,
            mumble_public_host: env_opt("CVP_MUMBLE_PUBLIC_HOST"),
            db_path: env_or("CVP_DB_PATH", "data/mumble-admin.sqlite"),
            session_ttl: Duration::from_secs(session_days * 86_400),
            session_max_age: Duration::from_secs(session_max_days.max(session_days) * 86_400),
            admin_group: env_opt("CVP_ADMIN_GROUP"),
            required_group: env_opt("CVP_REQUIRED_GROUP"),
            dev_insecure_admin,
            tls_cert: env_opt("CVP_TLS_CERT"),
            tls_key: env_opt("CVP_TLS_KEY"),
        })
    }

    pub fn secure_cookies(&self) -> bool {
        self.public_url.starts_with("https://")
    }

    /// Host part of the public URL, for `mumble://` links when
    /// `mumble_public_host` is unset.
    pub fn public_host(&self) -> Option<String> {
        url::Url::parse(&self.public_url)
            .ok()
            .and_then(|u| u.host_str().map(|h| h.to_owned()))
    }
}
