//! Authentik OIDC: the browser login flow (Authorization Code + PKCE, BFF
//! style) that mints a server-side session, and bearer-JWT validation for
//! existing client_credentials dashboards.

use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::{request::Parts, StatusCode},
    response::{IntoResponse, Redirect, Response},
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

use super::sessions::SessionSpec;
use super::{random_urlsafe, removal_cookie, role_for_groups, session_cookie, sessions, Principal, PrincipalKind, Scope, SESSION_COOKIE};
use crate::api::ApiError;
use crate::AppState;

#[derive(Clone, Debug)]
pub struct OidcConfig {
    pub issuer: String,
    pub client_id: String,
    pub client_secret: String,
    pub audience: String,
    pub redirect_uri: String,
}

impl OidcConfig {
    /// `None` if OIDC is not configured at all (then only API keys and the
    /// dev override can authenticate).
    pub fn from_env(public_url: &str) -> Result<Option<Self>, String> {
        let get = |k: &str| std::env::var(k).ok().filter(|s| !s.is_empty());
        let (Some(authentik), Some(slug), Some(client_id), Some(client_secret)) = (
            get("CVP_AUTHENTIK_URL"),
            get("CVP_OIDC_SLUG"),
            get("CVP_OIDC_CLIENT_ID"),
            get("CVP_OIDC_CLIENT_SECRET"),
        ) else {
            return Ok(None);
        };
        Ok(Some(Self {
            issuer: format!("{}/application/o/{}/", authentik.trim_end_matches('/'), slug),
            audience: get("CVP_OIDC_AUDIENCE").unwrap_or_else(|| client_id.clone()),
            client_id,
            client_secret,
            redirect_uri: format!("{public_url}/auth/callback"),
        }))
    }
}

#[derive(Debug, Deserialize)]
struct ProviderMeta {
    authorization_endpoint: String,
    token_endpoint: String,
    jwks_uri: String,
}

pub struct Oidc {
    http: reqwest::Client,
    pub cfg: OidcConfig,
    meta: ProviderMeta,
    jwks: RwLock<JwkSet>,
    /// Last JWKS refresh, to throttle refreshes triggered by unknown `kid`s.
    jwks_refreshed: std::sync::Mutex<Option<std::time::Instant>>,
}

const JWKS_REFRESH_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

impl Oidc {
    pub async fn discover(cfg: OidcConfig) -> Result<Arc<Self>, String> {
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
            jwks_refreshed: std::sync::Mutex::new(None),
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
        *self.jwks_refreshed.lock().unwrap() = Some(std::time::Instant::now());
        Ok(())
    }

    async fn key_for(&self, kid: &str) -> Option<DecodingKey> {
        if let Some(k) = self.jwks.read().await.find(kid) {
            return DecodingKey::from_jwk(k).ok();
        }
        // Unknown kid: refresh at most once a minute, so unauthenticated
        // callers cannot drive requests at the provider.
        let allowed = {
            let last = self.jwks_refreshed.lock().unwrap();
            last.map(|t| t.elapsed() >= JWKS_REFRESH_MIN_INTERVAL).unwrap_or(true)
        };
        if !allowed {
            return None;
        }
        self.refresh_jwks().await.ok()?;
        let set = self.jwks.read().await;
        DecodingKey::from_jwk(set.find(kid)?).ok()
    }

    /// Validate an RS256 ID token from the login flow (`aud` = client id).
    pub async fn validate(&self, token: &str) -> Result<Claims, ()> {
        self.validate_with_audience(token, &self.cfg.client_id).await
    }

    /// Validate a bearer access token (`aud` = configured audience).
    pub async fn validate_bearer(&self, token: &str) -> Result<Claims, ()> {
        self.validate_with_audience(token, &self.cfg.audience).await
    }

    async fn validate_with_audience(&self, token: &str, audience: &str) -> Result<Claims, ()> {
        let header = decode_header(token).map_err(|_| ())?;
        let kid = header.kid.ok_or(())?;
        let key = self.key_for(&kid).await.ok_or(())?;
        let mut v = Validation::new(Algorithm::RS256);
        v.set_issuer(&[&self.cfg.issuer]);
        v.set_audience(&[audience]);
        decode::<Claims>(token, &key, &v)
            .map(|d| d.claims)
            .map_err(|e| tracing::debug!("jwt rejected: {e}"))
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

    /// Finish a login attempt: exchange the authorization code and check
    /// that the ID token is genuine and was issued for this attempt.
    async fn redeem(&self, code: &str, tx: &AuthTx) -> Result<Claims, ()> {
        let tokens = self.exchange_code(code, &tx.verifier).await?;
        let id_token = tokens
            .id_token
            .ok_or_else(|| tracing::warn!("no id_token in token response"))?;
        let claims = self
            .validate(&id_token)
            .await
            .map_err(|()| tracing::warn!("id_token validation failed"))?;
        if claims.nonce.as_deref() != Some(tx.nonce.as_str()) {
            tracing::warn!("nonce mismatch on id_token");
            return Err(());
        }
        Ok(claims)
    }
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    id_token: Option<String>,
}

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

impl Claims {
    fn display_name(&self) -> String {
        self.preferred_username
            .clone()
            .unwrap_or_else(|| self.sub.clone())
    }
}

/// Bearer JWT (client_credentials dashboards): role from groups, scope all.
pub async fn authenticate_jwt(state: &AppState, token: &str) -> Result<Principal, ApiError> {
    let Some(oidc) = &state.oidc else {
        return Err(ApiError::unauthenticated("OIDC not configured"));
    };
    let claims = oidc
        .validate_bearer(token)
        .await
        .map_err(|_| ApiError::unauthenticated("invalid token"))?;
    let role = role_for_groups(&state.config, &claims.groups)
        .ok_or_else(|| ApiError::forbidden("not in an allowed group"))?;
    Ok(Principal {
        kind: PrincipalKind::Jwt {
            sub: claims.sub.clone(),
        },
        name: claims.display_name(),
        role,
        scope: Scope::All,
    })
}

// ---------------------------------------------------------------------------
// Login flow
// ---------------------------------------------------------------------------

/// One login attempt's state between `/auth/login` and `/auth/callback`,
/// kept in a short-lived cookie.
#[derive(Serialize, Deserialize)]
struct AuthTx {
    state: String,
    verifier: String,
    nonce: String,
    #[serde(default)]
    next: Option<String>,
    /// When the attempt started (unix seconds), to tell old from new.
    #[serde(default)]
    iat: i64,
}

impl AuthTx {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).expect("serialize AuthTx"))
    }

    fn decode(value: &str) -> Option<Self> {
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).ok()?).ok()
    }
}

/// Every attempt has its own transaction cookie, named after its `state`.
/// With a single shared cookie, tabs signing in at the same time (all of
/// them, when a session ends) overwrote each other's transaction, and all
/// but the last failed the state check.
const TX_COOKIE_PREFIX: &str = "cvp_auth_tx_";
const TX_MAX_AGE: time::Duration = time::Duration::minutes(10);
/// Attempts one browser may have pending. Past this the oldest are dropped,
/// so abandoned ones cannot pile up in the Cookie header.
const TX_MAX_PENDING: usize = 16;

/// The transaction cookie name for a `state` value, if it has the shape of
/// one we issue. `state` comes back from the provider in the query string,
/// so it is checked before it is used in a cookie name.
fn tx_cookie_name(state: &str) -> Option<String> {
    let well_formed = (16..=64).contains(&state.len())
        && state.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    well_formed.then(|| format!("{TX_COOKIE_PREFIX}{state}"))
}

#[derive(Deserialize)]
pub struct LoginParams {
    next: Option<String>,
    /// Present: only report whether OIDC login is available (204 or 501),
    /// without starting an attempt. The `/login` page asks this.
    check: Option<String>,
}

#[derive(Deserialize)]
pub struct CallbackParams {
    code: Option<String>,
    state: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

/// Accept a post-login destination only if it is unambiguously a path on
/// this site and header-safe.
pub fn sanitize_next(next: &str) -> Option<String> {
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

pub fn login_redirect(next: Option<&str>) -> Redirect {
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

/// Why a sign-in did not complete. The `/login` page explains each one and
/// offers to try again; the detail goes to the log.
#[derive(Debug, Clone, Copy)]
enum LoginError {
    /// The provider refused: consent declined, or a policy denied access.
    Denied,
    /// The provider reported some other error.
    Provider,
    /// No transaction matches the callback: the attempt took too long, or
    /// the callback URL was replayed.
    Expired,
    /// The code exchange or the ID token checks failed.
    Exchange,
    /// Signed in at the provider, but not in a group allowed to use this.
    Forbidden,
    /// The session could not be stored.
    Server,
}

impl LoginError {
    fn code(self) -> &'static str {
        match self {
            LoginError::Denied => "denied",
            LoginError::Provider => "provider",
            LoginError::Expired => "expired",
            LoginError::Exchange => "exchange",
            LoginError::Forbidden => "forbidden",
            LoginError::Server => "server",
        }
    }
}

/// Send a failed sign-in to `/login?error=<code>`, keeping the destination
/// so that trying again still lands where the user was going.
fn login_failed(jar: CookieJar, err: LoginError, next: Option<&str>) -> Response {
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    q.append_pair("error", err.code());
    if let Some(n) = next.and_then(sanitize_next).filter(|n| n != "/") {
        q.append_pair("next", &n);
    }
    (jar, Redirect::to(&format!("/login?{}", q.finish()))).into_response()
}

pub async fn auth_login(
    State(state): State<AppState>,
    mut jar: CookieJar,
    Query(params): Query<LoginParams>,
) -> Response {
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_IMPLEMENTED, "OIDC login is not configured").into_response();
    };
    if params.check.is_some() {
        return StatusCode::NO_CONTENT.into_response();
    }
    let tx_state = random_urlsafe(24);
    let verifier = random_urlsafe(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let nonce = random_urlsafe(24);
    let tx = AuthTx {
        state: tx_state.clone(),
        verifier,
        nonce: nonce.clone(),
        next: params.next.as_deref().and_then(sanitize_next),
        iat: crate::db::now(),
    };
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
        ("state", tx_state.as_str()),
        ("nonce", nonce.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ]);

    // Make room for this attempt, oldest first. An undecodable cookie
    // counts as oldest.
    let mut pending: Vec<(i64, String)> = jar
        .iter()
        .filter(|c| c.name().starts_with(TX_COOKIE_PREFIX))
        .map(|c| (AuthTx::decode(c.value()).map_or(0, |tx| tx.iat), c.name().to_owned()))
        .collect();
    pending.sort();
    let excess = (pending.len() + 1).saturating_sub(TX_MAX_PENDING);
    for (_, name) in pending.iter().take(excess) {
        jar = jar.remove(removal_cookie(name));
    }
    let name = tx_cookie_name(&tx_state).expect("generated state is well-formed");
    let cookie = Cookie::build((name, tx.encode()))
        .path("/")
        .http_only(true)
        .secure(state.config.secure_cookies())
        .same_site(SameSite::Lax)
        .max_age(TX_MAX_AGE)
        .build();
    (jar.add(cookie), Redirect::to(url.as_str())).into_response()
}

pub async fn auth_callback(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(params): Query<CallbackParams>,
    req: axum::extract::Request,
) -> Response {
    let (parts, _) = req.into_parts();
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_IMPLEMENTED, "OIDC login is not configured").into_response();
    };

    // Recover this attempt's transaction. It is consumed whatever happens.
    let tx_name = params.state.as_deref().and_then(tx_cookie_name);
    let tx = tx_name
        .as_deref()
        .and_then(|name| jar.get(name))
        .and_then(|c| AuthTx::decode(c.value()))
        .filter(|tx| Some(tx.state.as_str()) == params.state.as_deref());
    let jar = match &tx_name {
        Some(name) => jar.remove(removal_cookie(name)),
        None => jar,
    };
    let next = tx.as_ref().and_then(|tx| tx.next.clone());

    if let Some(err) = &params.error {
        let desc = params.error_description.as_deref().unwrap_or_default();
        tracing::warn!("authorization error from provider: {err} {desc}");
        let kind = if err == "access_denied" {
            LoginError::Denied
        } else {
            LoginError::Provider
        };
        return login_failed(jar, kind, next.as_deref());
    }
    let (Some(tx), Some(code)) = (tx, params.code.as_deref()) else {
        // Nothing to complete: the attempt outlived its cookie, or this is a
        // callback URL being replayed (back button, restored tab). That is
        // harmless when the browser is signed in anyway.
        if let Ok(Some(_)) = super::authenticate(&state, &parts).await {
            return (jar, Redirect::to("/")).into_response();
        }
        tracing::info!("callback without a matching login transaction");
        return login_failed(jar, LoginError::Expired, None);
    };

    let Ok(claims) = oidc.redeem(code, &tx).await else {
        return login_failed(jar, LoginError::Exchange, next.as_deref());
    };
    let Some(role) = role_for_groups(&state.config, &claims.groups) else {
        tracing::info!(user = %claims.display_name(), "login refused: not in an allowed group");
        return login_failed(jar, LoginError::Forbidden, None);
    };
    let dest = next
        .as_deref()
        .and_then(sanitize_next)
        .unwrap_or_else(|| "/".to_owned());

    // Another tab may have completed the same sign-in while this one was at
    // the provider. Keep that session instead of minting a duplicate.
    if let Ok(Some(p)) = super::authenticate(&state, &parts).await {
        let same_user = matches!(&p.kind, PrincipalKind::Session { sub, .. } if *sub == claims.sub);
        if same_user && p.role == role && p.scope.is_all() {
            return (jar, Redirect::to(&dest)).into_response();
        }
    }

    let session = match sessions::create(
        &state,
        SessionSpec {
            sub: &claims.sub,
            name: &claims.display_name(),
            role,
            scope: &Scope::All,
            user_agent: &sessions::user_agent(&parts),
            ip: &sessions::client_ip(&parts),
            not_after: None,
        },
    )
    .await
    {
        Ok(s) => s,
        Err(e) => {
            tracing::error!("session create failed: {}", e.message);
            return login_failed(jar, LoginError::Server, next.as_deref());
        }
    };
    tracing::info!(user = %claims.display_name(), role = role.as_str(), "login");

    let jar = jar.add(session_cookie(&session, state.config.secure_cookies()));
    (jar, Redirect::to(&dest)).into_response()
}

/// `POST /auth/logout`: revoke the session and clear the cookie (204).
/// `GET /auth/logout` only shows a confirmation form: a bare GET must not
/// sign anyone out, or any same-origin navigation (e.g. a link inside a
/// sandboxed HTML preview) could do it.
pub async fn auth_logout(
    State(state): State<AppState>,
    method: axum::http::Method,
    headers: axum::http::HeaderMap,
    jar: CookieJar,
) -> Response {
    if method != axum::http::Method::POST {
        return axum::response::Html(
            "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">\
             <title>Sign out</title><body style=\"font-family:sans-serif;padding:2em\">\
             <form method=post action=/auth/logout><p>Sign out of the Mumble admin panel?</p>\
             <button type=submit>Sign out</button> <a href=/>Cancel</a></form>",
        )
        .into_response();
    }
    if let Some(c) = jar.get(SESSION_COOKIE) {
        let _ = sessions::revoke_by_cookie(&state, c.value()).await;
    }
    let jar = jar.remove(removal_cookie(SESSION_COOKIE));
    // The confirmation form posts as a form; the SPA posts with fetch.
    let is_form = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.starts_with("application/x-www-form-urlencoded"))
        .unwrap_or(false);
    if is_form {
        (jar, Redirect::to("/login")).into_response()
    } else {
        (jar, StatusCode::NO_CONTENT).into_response()
    }
}

/// Cookie-only guard for the HTML shell: redirect into the login flow when
/// there is no valid session. Returns the principal on success.
pub async fn shell_principal(state: &AppState, parts: &Parts) -> Result<Principal, Response> {
    match super::authenticate(state, parts).await {
        Ok(Some(p)) => Ok(p),
        Ok(None) | Err(_) => {
            let pq = parts.uri.path_and_query().map(|pq| pq.as_str());
            Err(login_redirect(pq).into_response())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{sanitize_next, tx_cookie_name};

    #[test]
    fn tx_cookie_names_only_for_state_shaped_values() {
        let state = super::random_urlsafe(24);
        assert_eq!(tx_cookie_name(&state), Some(format!("cvp_auth_tx_{state}")));
        for bad in ["", "short", "has space in the middle!", "semi;colon=in-the-state-value", &"x".repeat(65)] {
            assert!(tx_cookie_name(bad).is_none(), "should reject {bad:?}");
        }
    }

    #[test]
    fn accepts_site_relative_paths() {
        assert_eq!(sanitize_next("/").as_deref(), Some("/"));
        let ui = "/?servers=1%2C2&theme=dark&minimal=true";
        assert_eq!(sanitize_next(ui).as_deref(), Some(ui));
    }

    #[test]
    fn rejects_offsite_and_unheaderable() {
        for bad in [
            "//evil.example/",
            "/\\evil.example/",
            "https://evil.example/",
            "web?x=1",
            "/a\r\nLocation: /b",
            "/a b",
        ] {
            assert!(sanitize_next(bad).is_none(), "should reject {bad:?}");
        }
    }
}
