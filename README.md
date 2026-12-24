# mumble-admin

A web admin panel and live channel viewer for [Mumble](https://www.mumble.info/)
servers (murmur 1.5+). It replaces phpMumbleAdmin and the earlier
`mumble-channel-push` viewer with one Rust binary that talks to the server
over its ZeroC Ice control interface, implemented natively (no Ice runtime
or toolchain needed).

What it does:

- **Live channel viewer.** Every running virtual server's channels and users,
  pushed to the browser over one Server-Sent Events stream. Phone-first, with
  light, dark and monochrome (e-ink) themes and a kiosk mode.
- **Admin.** Start, stop, restart, create and delete virtual servers; kick,
  ban, move, mute, deafen, message and register connected users; registered
  users; bans; channels, links and channel passwords; ACLs and groups; the
  per-server config with live-vs-restart indication; certificate upload; the
  murmur log with noise filters; a panel activity log.
- **Auth.** Sign in with Authentik (OIDC); members of an admin group are
  admins, everyone else allowed is a viewer. API keys scoped to a set of
  virtual servers with read or admin level. Kiosk links that turn a read key
  into a long-lived viewer session for unattended displays.
- **Compatibility.** The old viewer's `GET /servers`, `GET /<sid>` and
  `GET /listen/<sid>` endpoints and the old `server_viewer.html` (at `/web`)
  are kept unchanged.

## Layout

```
crates/ice/          native ZeroC Ice: protocol 1.0 framing, encoding 1.1,
                     TCP client connection, callback-side object adapter
crates/mumble-ice/   typed bindings for the MumbleServer slice (all Meta and
                     Server operations), and MumbleClient: a supervised
                     connection that reconnects and re-registers callbacks
src/                 the axum web app: in-memory mirror with revisions and SSE
                     fan-out, SQLite sessions / API keys / audit log, the
                     /api/v1 handlers, legacy endpoints, embedded frontend
static/              the frontend (Preact + htm, vendored, no build step)
slices/              the server's slice definition, for reference
docs/                surveys of the Ice interface and of phpMumbleAdmin, and
                     the frontend design spec the UI was built from
```

## Running with Docker

```yaml
services:
  mumble-server:
    image: ghcr.io/mumble-voip/mumble-server:v1.5.735-3
    # env must include:
    #   MUMBLE_CONFIG_ice=tcp -h 0.0.0.0 -p 6502
    #   MUMBLE_CONFIG_icesecretwrite=<secret>   (icesecretread may be the same)

  mumble-admin:
    image: ghcr.io/u6bkep/mumble-channel-push:master
    ports:
      - "5001:5001"
    volumes:
      - mumble-admin-data:/data
    environment:
      MUMBLE_ICE_HOST: mumble-server
      MUMBLE_ICE_PORT: "6502"
      MUMBLE_ICE_SECRET: "${MUMBLE_CONFIG_icesecretwrite}"
      CVP_ICE_HOST: mumble-admin          # how murmur reaches us for callbacks
      CVP_ICE_CALLBACK_PORT: "6503"
      CVP_PUBLIC_URL: https://mumble-admin.example.com
      CVP_AUTHENTIK_URL: https://auth.example.com
      CVP_OIDC_SLUG: mumble-admin
      CVP_OIDC_CLIENT_ID: "${OIDC_CLIENT_ID}"
      CVP_OIDC_CLIENT_SECRET: "${OIDC_CLIENT_SECRET}"
      CVP_ADMIN_GROUP: mumble-admins
      CVP_REQUIRED_GROUP: mumble-users
      CVP_MUMBLE_PUBLIC_HOST: mumble.example.com   # for mumble:// links
    depends_on:
      - mumble-server

volumes:
  mumble-admin-data:
```

Notes:

- The panel needs the **write** Ice secret; it also satisfies read operations.
- murmur opens connections back to the panel for callbacks. `CVP_ICE_HOST`
  must be a name murmur can resolve, and the callback port must be reachable
  from it. Do not publish the callback port beyond the container network: the
  identity names are random per process, but the port is still an open TCP
  listener.
- Terminate TLS at a reverse proxy, or build with `--features tls` and set
  `CVP_TLS_CERT` / `CVP_TLS_KEY`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MUMBLE_ICE_HOST` / `MUMBLE_ICE_PORT` | `localhost` / `6502` | murmur's Ice endpoint |
| `MUMBLE_ICE_SECRET` | | Ice secret (write secret) |
| `CVP_ICE_HOST` | `localhost` | host murmur uses to reach the callback adapter |
| `CVP_ICE_CALLBACK_PORT` | `0` (ephemeral) | callback listener port |
| `CVP_HTTP_HOST` / `CVP_HTTP_PORT` | `0.0.0.0` / `5000` | HTTP bind |
| `CVP_PUBLIC_URL` | `http://localhost:5000` | public origin; decides `Secure` cookies and the OIDC redirect URI |
| `CVP_MUMBLE_PUBLIC_HOST` | host of `CVP_PUBLIC_URL` | host in `mumble://` connect links |
| `CVP_DB_PATH` | `data/mumble-admin.sqlite` | sessions, API keys, audit log |
| `CVP_SESSION_DAYS` / `CVP_SESSION_MAX_DAYS` | `90` / `365` | session lifetime: a session ends after this many idle days / this many days in total. The cookie is issued for the total; browsers cap cookies at about 400 days |
| `CVP_AUTHENTIK_URL`, `CVP_OIDC_SLUG`, `CVP_OIDC_CLIENT_ID`, `CVP_OIDC_CLIENT_SECRET` | | Authentik OIDC provider (all four, or browser login is disabled) |
| `CVP_OIDC_AUDIENCE` | client id | `aud` expected on bearer JWTs |
| `CVP_ADMIN_GROUP` | | Authentik group whose members are admins (unset: nobody) |
| `CVP_REQUIRED_GROUP` | | group required to sign in at all (unset: every account is a viewer) |
| `CVP_STATIC_DIR` | embedded | serve the frontend from a directory (development) |
| `CVP_TLS_CERT` / `CVP_TLS_KEY` | | in-process TLS (needs the `tls` feature) |
| `CVP_DEV_INSECURE_ADMIN` | | `1` treats every request as an admin. Development only. |
| `MUMBLE_LOG_LEVEL` | `info` | tracing filter |

A `.env` file in the working directory is loaded; variables already in the
environment win.

## HTTP surface

- `/` the app; `/web` the legacy viewer page; `/login`, `/settings`,
  `/activity`, `/s/<sid>/...` client-side routes.
- `/auth/login`, `/auth/callback`, `/auth/logout` the OIDC flow;
  `/auth/kiosk?key=<read API key>&next=<path>` mints a viewer session.
- `/api/v1/...` JSON and SSE, documented in `docs/frontend-design.md`
  section D. Authenticate with the session cookie, or
  `Authorization: Bearer mpa_k_...` (API key), or a bearer Authentik JWT.
  Cookie-authenticated mutations must send `X-Requested-With: mpa`.
- `/servers`, `/<sid>`, `/listen/<sid>` the frozen legacy viewer API.

## Development

Build dependencies: Rust 1.85+ only. The frontend has no build step.

A throwaway Mumble server for local testing:

```sh
docker run -d --name mumble-ice-test -p 127.0.0.1:16502:6502 \
  -p 127.0.0.1:16473:64738/tcp -p 127.0.0.1:16473:64738/udp \
  -e MUMBLE_CONFIG_ice="tcp -h 0.0.0.0 -p 6502" \
  -e MUMBLE_CONFIG_icesecretread=readsecret \
  -e MUMBLE_CONFIG_icesecretwrite=writesecret \
  -e MUMBLE_SUPERUSER_PASSWORD=supertest \
  ghcr.io/mumble-voip/mumble-server:v1.5.735-3
```

Then:

```sh
scripts/dev-server.sh 5055            # backend on :5055, every request is an admin
cargo test --workspace                # unit tests
MUMBLE_ICE_TEST_ADDR=127.0.0.1:16502 cargo test -p mumble-ice --test live   # against the container
cargo run -p ice --example smoke -- 127.0.0.1 16502 readsecret writesecret 172.17.0.1
```

The frontend can also run against a mock backend with no server at all:
`python3 -m http.server 8765 --directory static` and open `/?mock=1`.

## Mumble versions

Built and tested against 1.5.735. The slice checked in is that version's; the
places where 1.6 changed behaviour (log paging semantics, listener operation
access, exception names) are handled in `crates/mumble-ice` by consulting the
daemon's reported version, but 1.6 has not been tested.
