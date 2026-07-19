# Authentik setup for CVP authentication

Provisioning steps to add Authentik-backed auth to the channel-viewer server
(`mumble-channel-push`) and its browser web UI.

This produces the values the server reads from the environment
(`CVP_OIDC_*` / `CVP_REQUIRED_GROUP` / `CVP_PUBLIC_URL`). Do these in the
Authentik admin **before** the server code lands so we can drop real values in.

## Design recap (what these steps support)

- **One OAuth2/OpenID provider + application** serves both access patterns, so
  every token shares a single audience (`aud == client_id`) and the server has
  **one** validation path.
  - **Browser web UI** — Authorization Code flow, run server-side (BFF). The
    server sets the resulting JWT as an HttpOnly cookie; `EventSource`/`fetch`
    send it automatically.
  - **Dashboards / unmanned** — `client_credentials` grant using a **service
    account**, sending `Authorization: Bearer <jwt>`.
- The server validates any incoming JWT the same way: signature against
  Authentik's JWKS, plus `iss` / `aud` / `exp`. Authorization is
  "any authenticated principal," optionally narrowed to one group.

> Assumptions below: your Authentik lives at `https://authentik.example.com`
> and the CVP will be reachable at `https://cvp.example.com`. Substitute your
> real hostnames. The CVP public URL **must be HTTPS** (Authentik rejects
> non-HTTPS redirect URIs except bare `localhost`), which is why a reverse
> proxy terminating TLS in front of the server is a prerequisite.

---

## Step 1 — Signing key (RS256)

Authentik always signs JWTs, but confirm which key so we validate against the
right JWKS.

1. **Admin → System → Certificates.** The built-in
   `authentik Self-signed Certificate` is fine — it is only used to sign/verify
   tokens, not for TLS. Note which cert you'll use; you'll select it as the
   provider's **Signing Key** in Step 2.
2. No action needed if you're happy with the default self-signed key.

## Step 2 — Create the OAuth2/OpenID provider

**Admin → Applications → Providers → Create → OAuth2/OpenID Provider.**

| Field | Value |
|---|---|
| **Name** | `CVP` (any label) |
| **Authorization flow** | `default-provider-authorization-explicit-consent` (or implicit-consent to skip the consent screen for a homelab) |
| **Client type** | **Confidential** |
| **Client ID** | leave auto-generated → **record it** (this is `CVP_OIDC_CLIENT_ID`, and the `aud` value) |
| **Client Secret** | leave auto-generated → **record it** (`CVP_OIDC_CLIENT_SECRET`) |
| **Redirect URIs/Origins** | `https://cvp.example.com/auth/callback` (Strict). Add `http://localhost:5000/auth/callback` too if you'll test locally. |
| **Signing Key** | the certificate from Step 1 (ensures RS256, exposes it in JWKS) |
| **Scopes** | include at least `openid`, `profile`, `email`. `profile` is what carries the **`groups`** claim we need for optional group-restriction. |
| **Subject mode** | `Based on the User's hashed ID` (default) — stable `sub` |

Save.

> **Why one provider for both browser + dashboards:** the `client_credentials`
> grant (Step 6) authenticates a *service account* against this same
> provider/`client_id`, so its token carries the same `aud`. Authentik's own
> guidance is "one provider per app" — this **is** one app (the CVP) with two
> access patterns, so a single provider is correct here.

## Step 3 — Create the application

**Admin → Applications → Applications → Create.**

| Field | Value |
|---|---|
| **Name** | `Channel Viewer` |
| **Slug** | `cvp` → **record it**; it defines every OIDC endpoint URL |
| **Provider** | select the `CVP` provider from Step 2 |

With slug `cvp`, the endpoints are:

- Issuer: `https://authentik.example.com/application/o/cvp/`
- Discovery: `https://authentik.example.com/application/o/cvp/.well-known/openid-configuration`
- JWKS: `https://authentik.example.com/application/o/cvp/jwks/`
- Authorize: `https://authentik.example.com/application/o/authorize/`
- Token: `https://authentik.example.com/application/o/token/`
- UserInfo: `https://authentik.example.com/application/o/userinfo/`

The server only needs the **issuer** — it fetches the rest from the discovery
document.

## Step 4 — (Optional) Access group for restriction

Only if you want to gate access to a subset of users (`CVP_REQUIRED_GROUP`).

1. **Admin → Directory → Groups → Create** → e.g. `mumble-viewers`. **Record
   the exact name** — that's the `CVP_REQUIRED_GROUP` value; the server matches
   it against the token's `groups` claim.
2. Add the human users (and the Step 6 service account, if it should have
   access) to this group.
3. *(Optional, tighter)* Also bind a policy on the application itself
   (**Application → Policy/Group/User Bindings → Bind group**) so Authentik
   refuses to even issue a token to non-members. Belt-and-suspenders with the
   server-side group check.

The default `profile` scope mapping already emits `groups`, so no extra mapping
is needed — verify in Step 7 by decoding a token.

## Step 5 — Record the browser (BFF) env values

From Steps 2–3:

```sh
CVP_OIDC_ISSUER=https://authentik.example.com/application/o/cvp/
CVP_OIDC_CLIENT_ID=<client id from Step 2>
CVP_OIDC_CLIENT_SECRET=<client secret from Step 2>
CVP_OIDC_AUDIENCE=<same as CVP_OIDC_CLIENT_ID>   # aud == client_id
CVP_PUBLIC_URL=https://cvp.example.com           # builds redirect_uri, marks cookies Secure
# CVP_REQUIRED_GROUP=mumble-viewers              # optional; unset = any authenticated user
```

## Step 6 — Service account for dashboards (client_credentials)

For long-lived, unmanned consumers.

1. **Admin → Directory → Users → Create Service account.**
   - Username e.g. `svc-dashboard`.
   - Choose **not** to expire the password (or set a long expiry) for a
     genuinely long-lived credential. Authentik shows the **app password /
     token once** — record it.
   - If you set up Step 4's group and want the dashboard restricted the same
     way, add this service account to `mumble-viewers`.
2. Ensure the service account is allowed to access the `cvp` application (it is
   by default unless you added a restrictive policy binding in Step 4).

**Obtaining a token** (this is what the dashboard does, e.g. on a schedule):

```sh
curl -s https://authentik.example.com/application/o/token/ \
  -d grant_type=client_credentials \
  -d client_id=<CVP_OIDC_CLIENT_ID> \
  -d client_secret=<CVP_OIDC_CLIENT_SECRET> \
  -d username=svc-dashboard \
  -d password=<app password from step 6.1> \
  -d scope='openid profile email'
```

> **The `client_secret` is required** because the provider is Confidential —
> Authentik returns `invalid_client` without it. Sending `client_secret` alone
> (no `username`/`password`) also mints a token, but under an auto-created
> `ak-<provider>-client_credentials` identity instead of your named service
> account — so include the service-account `username`/`password` to keep a
> stable, group-assignable `preferred_username`.

Response contains `access_token` — a signed JWT. The dashboard then calls the
CVP with `Authorization: Bearer <access_token>` (including on `/listen/:sid`,
which works fine outside a browser). Re-request when it nears expiry.

## Step 7 — Verify before wiring up the server

1. **Discovery reachable:**
   ```sh
   curl -s https://authentik.example.com/application/o/cvp/.well-known/openid-configuration | jq '{issuer, jwks_uri, token_endpoint}'
   ```
   `issuer` must exactly equal `CVP_OIDC_ISSUER` (trailing slash included) — the
   server does a strict string compare on `iss`.

2. **Get a token and decode its claims** (needs Step 6 done):
   ```sh
   TOKEN=$(curl -s https://authentik.example.com/application/o/token/ \
     -d grant_type=client_credentials -d client_id=<CLIENT_ID> -d client_secret=<CLIENT_SECRET> \
     -d username=svc-dashboard -d password=<APP_PW> -d scope='openid profile' \
     | jq -r .access_token)
   echo "$TOKEN" | cut -d. -f2 | base64 -d 2>/dev/null | jq '{iss, aud, exp, groups, preferred_username}'
   ```
   **Confirm:**
   - `iss` == `CVP_OIDC_ISSUER`
   - `aud` == `CVP_OIDC_CLIENT_ID`  ← the assumption the single-audience design rests on
   - `groups` present and contains your group (if using Step 4)

   > **Verified for this deployment (2026-07-19):** the `client_credentials`
   > access token carries `aud` == `client_id` and a `groups` claim (empty for
   > the dashboard service account until it's added to a group). The
   > custom-audience fallback below is therefore not needed here.

> **If `aud` is missing or not the client_id** on your Authentik version: add a
> custom **Scope Mapping** (Admin → Customization → Property Mappings → Create →
> Scope Mapping) named e.g. `cvp-audience` returning
> `return {"aud": "https://cvp.example.com"}`, attach it to the provider's
> scopes, and set `CVP_OIDC_AUDIENCE=https://cvp.example.com` instead. Re-run
> the decode to confirm. Flag this to me and I'll target that audience value.

---

## Summary of what to hand back

- `CVP_OIDC_ISSUER`, `CVP_OIDC_CLIENT_ID`, `CVP_OIDC_CLIENT_SECRET`,
  `CVP_OIDC_AUDIENCE`, `CVP_PUBLIC_URL`, and optionally `CVP_REQUIRED_GROUP`.
- The service-account app password (kept wherever the dashboard runs).
- Confirmation from Step 7 that a real token's `iss`/`aud`/`groups` match — that
  de-risks the server-side validation before I write it.
