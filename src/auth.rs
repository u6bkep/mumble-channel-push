//! Authentik-backed authentication.
//!
//! Two access patterns, one validation path:
//!   - Browser web UI: server-side Authorization Code + PKCE (BFF). The JWT is
//!     stored in an HttpOnly cookie so the existing `fetch`/`EventSource` calls
//!     carry it automatically (EventSource cannot set an `Authorization` header).
//!   - Dashboards / unmanned: `client_credentials`, sending `Authorization:
//!     Bearer <jwt>`.
//!
//! Every request's JWT is validated the same way: RS256 signature against
//! Authentik's JWKS, plus `iss` / `aud` / `exp`. Authorization is "any
//! authenticated principal", optionally narrowed to one group.

use std::sync::Arc;

use axum::{
    extract::{Query, Request},
    http::{header::AUTHORIZATION, StatusCode},
    middleware::Next,
    response::{IntoResponse, Redirect, Response},
    Extension,
};
use axum_extra::extract::{
    cookie::{Cookie, SameSite},
    CookieJar,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use jsonwebtoken::{decode, decode_header, jwk::JwkSet, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;

const SESSION_COOKIE: &str = "cvp_session";
const TX_COOKIE: &str = "cvp_auth_tx";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct AuthConfig {
    /// OIDC issuer, e.g. `https://auth.example/application/o/<slug>/` (trailing slash).
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    /// Required `aud`; defaults to `client_id`.
    pub audience: String,
    /// Absolute `redirect_uri`, e.g. `https://cvp.example/auth/callback`.
    pub redirect_uri: String,
    /// `Secure` cookie flag — true when the public URL is HTTPS.
    pub secure_cookies: bool,
    /// When set, the token's `groups` claim must contain this value.
    pub required_group: Option<String>,
}

impl AuthConfig {
    pub fn from_env() -> Result<Self, String> {
        let req = |k: &str| std::env::var(k).map_err(|_| format!("missing env var {k}"));
        let authentik = req("CVP_AUTHENTIK_URL")?;
        let slug = req("CVP_OIDC_SLUG")?;
        let client_id = req("CVP_OIDC_CLIENT_ID")?;
        let client_secret = req("CVP_OIDC_CLIENT_SECRET")?;
        let public_url = req("CVP_PUBLIC_URL")?;

        let issuer = format!(
            "{}/application/o/{}/",
            authentik.trim_end_matches('/'),
            slug
        );
        let redirect_uri = format!("{}/auth/callback", public_url.trim_end_matches('/'));
        let secure_cookies = public_url.starts_with("https://");
        let audience = std::env::var("CVP_OIDC_AUDIENCE").unwrap_or_else(|_| client_id.clone());
        let required_group = std::env::var("CVP_REQUIRED_GROUP")
            .ok()
            .filter(|s| !s.is_empty());

        if !secure_cookies {
            tracing::warn!(
                "CVP_PUBLIC_URL is not HTTPS ({public_url}); session cookies will not be marked Secure (dev/local only)"
            );
        }

        Ok(Self {
            issuer,
            client_id,
            client_secret,
            audience,
            redirect_uri,
            secure_cookies,
            required_group,
        })
    }
}

// ---------------------------------------------------------------------------
// OIDC provider handle
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ProviderMeta {
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
}

pub struct Oidc {
    http: reqwest::Client,
    cfg: AuthConfig,
    meta: ProviderMeta,
    jwks: RwLock<JwkSet>,
}

impl Oidc {
    /// Fetch the discovery document + JWKS. Fails fast so the server won't come
    /// up with broken auth.
    pub async fn discover(cfg: AuthConfig) -> Result<Arc<Self>, String> {
        let http = reqwest::Client::builder()
            .build()
            .map_err(|e| format!("http client: {e}"))?;

        let disc_url = format!("{}.well-known/openid-configuration", cfg.issuer);
        let meta: ProviderMeta = http
            .get(&disc_url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("OIDC discovery ({disc_url}): {e}"))?
            .json()
            .await
            .map_err(|e| format!("OIDC discovery parse: {e}"))?;

        let oidc = Oidc {
            http,
            cfg,
            meta,
            jwks: RwLock::new(JwkSet { keys: Vec::new() }),
        };
        oidc.refresh_jwks().await?;
        Ok(Arc::new(oidc))
    }

    async fn refresh_jwks(&self) -> Result<(), String> {
        let set: JwkSet = self
            .http
            .get(&self.meta.jwks_uri)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("JWKS fetch: {e}"))?
            .json()
            .await
            .map_err(|e| format!("JWKS parse: {e}"))?;
        *self.jwks.write().await = set;
        Ok(())
    }

    /// Resolve a signing key by `kid`, refreshing the JWKS once on a miss to
    /// tolerate key rotation.
    async fn key(&self, kid: &str) -> Option<DecodingKey> {
        if let Some(jwk) = self.jwks.read().await.find(kid) {
            return DecodingKey::from_jwk(jwk).ok();
        }
        self.refresh_jwks().await.ok()?;
        DecodingKey::from_jwk(self.jwks.read().await.find(kid)?).ok()
    }

    /// Validate an RS256 JWT (ID token or access token) and return its claims.
    pub async fn validate(&self, token: &str) -> Result<Claims, ()> {
        let header = decode_header(token).map_err(|_| ())?;
        let kid = header.kid.ok_or(())?;
        let key = self.key(&kid).await.ok_or(())?;

        let mut v = Validation::new(Algorithm::RS256);
        v.set_issuer(&[&self.cfg.issuer]);
        v.set_audience(&[&self.cfg.audience]);
        // `validate_exp` is on by default.

        decode::<Claims>(token, &key, &v)
            .map(|data| data.claims)
            .map_err(|_| ())
    }

    async fn exchange_code(&self, code: &str, verifier: &str) -> Result<TokenResponse, ()> {
        let params = [
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", self.cfg.redirect_uri.as_str()),
            ("client_id", self.cfg.client_id.as_str()),
            ("client_secret", self.cfg.client_secret.as_str()),
            ("code_verifier", verifier),
        ];
        let resp = self
            .http
            .post(&self.meta.token_endpoint)
            .form(&params)
            .send()
            .await
            .map_err(|e| tracing::warn!("token endpoint request failed: {e}"))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            tracing::warn!("token exchange rejected ({status}): {body}");
            return Err(());
        }
        resp.json::<TokenResponse>()
            .await
            .map_err(|e| tracing::warn!("token response parse failed: {e}"))
    }
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    id_token: Option<String>,
}

// ---------------------------------------------------------------------------
// Claims / principal
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct Claims {
    pub sub: String,
    #[serde(default)]
    pub preferred_username: Option<String>,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub nonce: Option<String>,
}

/// Authenticated caller, injected into request extensions for handlers/logging.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct Principal {
    pub sub: String,
    pub username: Option<String>,
    pub groups: Vec<String>,
}

impl From<Claims> for Principal {
    fn from(c: Claims) -> Self {
        Principal {
            sub: c.sub,
            username: c.preferred_username,
            groups: c.groups,
        }
    }
}

fn group_allowed(cfg: &AuthConfig, groups: &[String]) -> bool {
    match &cfg.required_group {
        Some(g) => groups.iter().any(|x| x == g),
        None => true,
    }
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

fn bearer_or_cookie(req: &Request) -> Option<String> {
    if let Some(val) = req.headers().get(AUTHORIZATION) {
        if let Ok(s) = val.to_str() {
            let s = s.trim();
            if let Some(t) = s
                .strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
            {
                return Some(t.trim().to_string());
            }
        }
    }
    CookieJar::from_headers(req.headers())
        .get(SESSION_COOKIE)
        .map(|c| c.value().to_string())
}

/// Guards the JSON/SSE API. Accepts a Bearer header (dashboards) or the session
/// cookie (browser). Rejects with 401/403 rather than redirecting.
pub async fn api_auth(
    Extension(oidc): Extension<Arc<Oidc>>,
    mut req: Request,
    next: Next,
) -> Response {
    let Some(token) = bearer_or_cookie(&req) else {
        return unauthorized();
    };
    let Ok(claims) = oidc.validate(&token).await else {
        return unauthorized();
    };
    if !group_allowed(&oidc.cfg, &claims.groups) {
        return forbidden();
    }
    req.extensions_mut().insert(Principal::from(claims));
    next.run(req).await
}

/// Guards the HTML shell. Cookie-only; unauthenticated top-level navigation is
/// redirected into the login flow so the page only loads once authenticated.
/// The requested URI (query string included — the UI keeps all its settings
/// there) rides along as `next` so the login round-trip lands back on it.
pub async fn browser_auth(
    Extension(oidc): Extension<Arc<Oidc>>,
    mut req: Request,
    next: Next,
) -> Response {
    let login = login_redirect(req.uri().path_and_query().map(|pq| pq.as_str()));
    let token = CookieJar::from_headers(req.headers())
        .get(SESSION_COOKIE)
        .map(|c| c.value().to_string());
    let Some(token) = token else {
        return login.into_response();
    };
    let Ok(claims) = oidc.validate(&token).await else {
        return login.into_response();
    };
    if !group_allowed(&oidc.cfg, &claims.groups) {
        return forbidden();
    }
    req.extensions_mut().insert(Principal::from(claims));
    next.run(req).await
}

fn unauthorized() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        [("WWW-Authenticate", "Bearer")],
        "authentication required",
    )
        .into_response()
}

fn forbidden() -> Response {
    (StatusCode::FORBIDDEN, "not authorized for this resource").into_response()
}

// ---------------------------------------------------------------------------
// BFF login flow
// ---------------------------------------------------------------------------

/// Cross-request state for the Authorization Code + PKCE flow, stashed in a
/// short-lived HttpOnly cookie between `/auth/login` and `/auth/callback`.
#[derive(Serialize, Deserialize)]
struct AuthTx {
    state: String,
    verifier: String,
    nonce: String,
    /// Where to land after a successful callback; a site-relative path, already
    /// validated by `sanitize_next`. `None` means `/`.
    #[serde(default)]
    next: Option<String>,
}

#[derive(Deserialize)]
pub struct LoginParams {
    next: Option<String>,
}

#[derive(Deserialize)]
pub struct CallbackParams {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

/// Accept a post-login destination only if it is unambiguously a path on this
/// site. Anything scheme-relative (`//evil`, `/\evil`) would be an open
/// redirect, and anything outside printable ASCII can't go in a `Location`
/// header — reject both rather than sanitizing them into something else.
fn sanitize_next(next: &str) -> Option<String> {
    if next.len() > 2048 || !next.starts_with('/') {
        return None;
    }
    if next.starts_with("//") || next.starts_with("/\\") {
        return None;
    }
    if !next.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return None;
    }
    Some(next.to_owned())
}

/// `/auth/login`, carrying `next` when there's a destination worth preserving.
fn login_redirect(next: Option<&str>) -> Redirect {
    match next.and_then(sanitize_next).filter(|n| n != "/") {
        Some(n) => {
            let q: String = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("next", &n)
                .finish();
            Redirect::to(&format!("/auth/login?{q}"))
        }
        None => Redirect::to("/auth/login"),
    }
}

fn random_urlsafe(bytes: usize) -> String {
    use rand::RngCore;
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn session_cookie(name: &str, value: String, secure: bool) -> Cookie<'static> {
    Cookie::build((name.to_owned(), value))
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .build()
}

fn removal_cookie(name: &str) -> Cookie<'static> {
    Cookie::build((name.to_owned(), String::new()))
        .path("/")
        .build()
}

pub async fn auth_login(
    Extension(oidc): Extension<Arc<Oidc>>,
    Query(params): Query<LoginParams>,
) -> Response {
    let state = random_urlsafe(24);
    let verifier = random_urlsafe(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let nonce = random_urlsafe(24);

    let tx = AuthTx {
        state: state.clone(),
        verifier,
        nonce: nonce.clone(),
        next: params.next.as_deref().and_then(sanitize_next),
    };
    let tx_value = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&tx).expect("serialize AuthTx"));

    let mut url = match url::Url::parse(&oidc.meta.authorization_endpoint) {
        Ok(u) => u,
        Err(e) => {
            tracing::error!("bad authorization_endpoint: {e}");
            return (StatusCode::INTERNAL_SERVER_ERROR, "auth misconfigured").into_response();
        }
    };
    url.query_pairs_mut().extend_pairs([
        ("response_type", "code"),
        ("client_id", oidc.cfg.client_id.as_str()),
        ("redirect_uri", oidc.cfg.redirect_uri.as_str()),
        ("scope", "openid profile email"),
        ("state", state.as_str()),
        ("nonce", nonce.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ]);

    let jar = CookieJar::new().add(session_cookie(TX_COOKIE, tx_value, oidc.cfg.secure_cookies));
    (jar, Redirect::to(url.as_str())).into_response()
}

pub async fn auth_callback(
    Extension(oidc): Extension<Arc<Oidc>>,
    jar: CookieJar,
    Query(params): Query<CallbackParams>,
) -> Response {
    if let Some(err) = params.error {
        let desc = params.error_description.unwrap_or_default();
        tracing::warn!("authorization error from provider: {err} {desc}");
        return (StatusCode::BAD_REQUEST, format!("login failed: {err}")).into_response();
    }
    let (Some(code), Some(state)) = (params.code, params.state) else {
        return (StatusCode::BAD_REQUEST, "missing code/state").into_response();
    };

    // Recover and consume the login transaction.
    let Some(tx_cookie) = jar.get(TX_COOKIE) else {
        // No transaction cookie — stale/replayed callback. Restart.
        return Redirect::to("/auth/login").into_response();
    };
    let tx: AuthTx = match URL_SAFE_NO_PAD
        .decode(tx_cookie.value())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
    {
        Some(tx) => tx,
        None => return Redirect::to("/auth/login").into_response(),
    };
    if tx.state != state {
        tracing::warn!("state mismatch on callback");
        return (StatusCode::BAD_REQUEST, "state mismatch").into_response();
    }

    let Ok(tokens) = oidc.exchange_code(&code, &tx.verifier).await else {
        return (StatusCode::BAD_GATEWAY, "token exchange failed").into_response();
    };
    let Some(id_token) = tokens.id_token else {
        return (StatusCode::BAD_GATEWAY, "no id_token in response").into_response();
    };
    let Ok(claims) = oidc.validate(&id_token).await else {
        return (StatusCode::BAD_GATEWAY, "id_token validation failed").into_response();
    };
    if claims.nonce.as_deref() != Some(tx.nonce.as_str()) {
        tracing::warn!("nonce mismatch on id_token");
        return (StatusCode::BAD_REQUEST, "nonce mismatch").into_response();
    }
    if !group_allowed(&oidc.cfg, &claims.groups) {
        return forbidden();
    }

    let jar = jar
        .remove(removal_cookie(TX_COOKIE))
        .add(session_cookie(
            SESSION_COOKIE,
            id_token,
            oidc.cfg.secure_cookies,
        ));
    // Re-validate on the way out: the cookie is ours, but it round-tripped
    // through the user agent.
    let dest = tx
        .next
        .as_deref()
        .and_then(sanitize_next)
        .unwrap_or_else(|| "/".to_owned());
    (jar, Redirect::to(&dest)).into_response()
}

pub async fn auth_logout(jar: CookieJar) -> Response {
    let jar = jar.remove(removal_cookie(SESSION_COOKIE));
    (jar, Redirect::to("/")).into_response()
}

#[cfg(test)]
mod tests {
    use super::sanitize_next;

    #[test]
    fn accepts_site_relative_paths() {
        assert_eq!(sanitize_next("/").as_deref(), Some("/"));
        let ui = "/?servers=1%2C2&autoRefresh=true&theme=dark&minimal=true";
        assert_eq!(sanitize_next(ui).as_deref(), Some(ui));
    }

    #[test]
    fn rejects_offsite_and_unheaderable() {
        for bad in [
            "//evil.example/",           // scheme-relative
            "/\\evil.example/",          // ditto, as some parsers see it
            "https://evil.example/",     // absolute
            "web?x=1",                   // not rooted
            "/a\r\nLocation: /b",        // header injection
            "/a b",                      // space is not header-safe
        ] {
            assert!(sanitize_next(bad).is_none(), "should reject {bad:?}");
        }
        assert!(sanitize_next(&format!("/{}", "x".repeat(2048))).is_none());
    }
}
