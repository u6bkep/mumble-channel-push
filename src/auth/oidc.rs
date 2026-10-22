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

use super::{random_urlsafe, removal_cookie, role_for_groups, session_cookie, sessions, Principal, PrincipalKind, Scope, SESSION_COOKIE};
use crate::api::ApiError;
use crate::AppState;

const TX_COOKIE: &str = "cvp_auth_tx";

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

#[derive(Serialize, Deserialize)]
struct AuthTx {
    state: String,
    verifier: String,
    nonce: String,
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

fn tx_cookie(value: String, secure: bool) -> Cookie<'static> {
    Cookie::build((TX_COOKIE.to_owned(), value))
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .max_age(time::Duration::minutes(10))
        .build()
}

pub async fn auth_login(State(state): State<AppState>, Query(params): Query<LoginParams>) -> Response {
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_IMPLEMENTED, "OIDC login is not configured").into_response();
    };
    let tx_state = random_urlsafe(24);
    let verifier = random_urlsafe(48);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let nonce = random_urlsafe(24);
    let tx = AuthTx {
        state: tx_state.clone(),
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
        ("state", tx_state.as_str()),
        ("nonce", nonce.as_str()),
        ("code_challenge", challenge.as_str()),
        ("code_challenge_method", "S256"),
    ]);
    let jar = CookieJar::new().add(tx_cookie(tx_value, state.config.secure_cookies()));
    (jar, Redirect::to(url.as_str())).into_response()
}

pub async fn auth_callback(
    State(state): State<AppState>,
    jar: CookieJar,
    Query(params): Query<CallbackParams>,
    req_parts: axum::extract::OriginalUri,
    headers: axum::http::HeaderMap,
) -> Response {
    let _ = req_parts;
    let Some(oidc) = &state.oidc else {
        return (StatusCode::NOT_IMPLEMENTED, "OIDC login is not configured").into_response();
    };
    if let Some(err) = params.error {
        let desc = params.error_description.unwrap_or_default();
        tracing::warn!("authorization error from provider: {err} {desc}");
        return (StatusCode::BAD_REQUEST, format!("login failed: {err}")).into_response();
    }
    let (Some(code), Some(tx_state)) = (params.code, params.state) else {
        return (StatusCode::BAD_REQUEST, "missing code/state").into_response();
    };
    let Some(tx_cookie_v) = jar.get(TX_COOKIE) else {
        return Redirect::to("/auth/login").into_response();
    };
    let tx: AuthTx = match URL_SAFE_NO_PAD
        .decode(tx_cookie_v.value())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
    {
        Some(t) => t,
        None => return Redirect::to("/auth/login").into_response(),
    };
    if tx.state != tx_state {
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
    let Some(role) = role_for_groups(&state.config, &claims.groups) else {
        return (StatusCode::FORBIDDEN, "your account is not permitted to use this panel").into_response();
    };

    // Mint the server-side session.
    let ua = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .unwrap_or("")
        .trim();
    let cookie_value = match sessions::create(
        &state,
        &claims.sub,
        &claims.display_name(),
        role,
        &Scope::All,
        ua,
        ip,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::error!("session create failed: {}", e.message);
            return (StatusCode::INTERNAL_SERVER_ERROR, "could not create session").into_response();
        }
    };
    tracing::info!(user = %claims.display_name(), role = role.as_str(), "login");

    let jar = jar
        .remove(removal_cookie(TX_COOKIE))
        .add(session_cookie(
            cookie_value,
            state.config.secure_cookies(),
            state.config.session_ttl,
        ));
    let dest = tx
        .next
        .as_deref()
        .and_then(sanitize_next)
        .unwrap_or_else(|| "/".to_owned());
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
    use super::sanitize_next;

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
