# mumble-channel-push

A real-time channel viewer for [Mumble](https://www.mumble.info/) servers (Murmur, v1.5+).
It connects to the server over ZeroC Ice, registers as a `ServerCallback`
listener, and pushes channel/user tree updates to browsers over Server-Sent
Events. A small bundled web UI renders the live tree.

## How this differs from a normal Channel Viewer Protocol server

The classic [Channel Viewer Protocol (CVP)](https://wiki.mumble.info/wiki/Channel_Viewer_Protocol)
is a poll-based JSON endpoint: clients periodically `GET /<sid>` and the server
re-reads the full channel tree from Murmur each time. For an idle server you
either accept stale data (long poll interval) or pay constant Ice and http round trips
(short poll interval).

`mumble-channel-push` keeps the same JSON shape on `GET /<sid>` for
compatibility, but adds two things:

- **Push instead of poll.** The process subscribes to Murmur via
  `ServerCallback` and maintains an in-memory mirror of every channel and
  connected user. Mutations on the server are applied to that mirror
  immediately.
- **`GET /listen/<sid>` SSE stream.** Browsers open one long-lived connection
  and receive a fresh tree every time anything changes. No polling, no
  refresh-interval tradeoff. The bundled `server_viewer.html` uses this by
  default.

The polled `GET /<sid>` endpoint still works and honors `If-None-Match` /
`ETag`, so existing CVP consumers don't need to change.

Channel/user ordering matches what the Mumble desktop client shows
(by `position`, then case-insensitive name, then id).

## Endpoints

| Method | Path             | Purpose                                             |
| ------ | ---------------- | --------------------------------------------------- |
| GET    | `/servers`       | List of booted virtual server ids                   |
| GET    | `/<sid>`         | Full channel tree as JSON (ETag / 304 supported)    |
| GET    | `/listen/<sid>`  | SSE stream — initial tree, then a tree per change   |
| GET    | `/` or `/web`    | Bundled `server_viewer.html`                        |
| GET    | `/favicon.ico`, `/icons/<file>` | Static assets                        |

## Configuration

All configuration is via environment variables:

| Variable             | Default        | Notes                                                  |
| -------------------- | -------------- | ------------------------------------------------------ |
| `MUMBLE_ICE_HOST`    | `localhost`    | Host where Murmur's Ice endpoint is listening          |
| `MUMBLE_ICE_PORT`    | `6502`         | Murmur Ice port                                        |
| `MUMBLE_ICE_SECRET`  | *(empty)*      | Must match `icesecretread` on the server               |
| `CVP_ICE_HOST`       | `localhost`    | Hostname this process advertises for Ice callbacks — other containers must be able to resolve and reach it |
| `CVP_HTTP_HOST`      | `0.0.0.0`      | HTTP bind address                                      |
| `CVP_HTTP_PORT`      | `5000`         | HTTP bind port                                         |
| `CVP_STATIC_DIR`     | `static`       | Where to find `server_viewer.html`, `favicon.ico`, `icons/` |
| `MUMBLE_LOG_LEVEL`   | `info`         | `tracing` env filter (`trace`/`debug`/`info`/`warn`/`error`) |

## Running with Docker (recommended)

A prebuilt image is published at `ghcr.io/u6bkep/mumble-channel-push:master`.
Drop it into your `docker-compose.yml` next to the Mumble server. The relevant
fragment, taken from a working deployment:

```yaml
services:
  mumble-server:
    image: ghcr.io/mumble-voip/mumble-server:v1.5.735-3
    # ... ports, volumes, env_file with icesecretread set ...

  channel-push:
    image: ghcr.io/u6bkep/mumble-channel-push:master
    ports:
      - "5001:5001"
    environment:
      MUMBLE_ICE_HOST: "mumble-server"
      MUMBLE_ICE_PORT: "6502"
      MUMBLE_ICE_SECRET: "${MUMBLE_CONFIG_icesecretread}"
      CVP_ICE_HOST: "channel-push"     # the service name other containers use
      CVP_HTTP_HOST: "0.0.0.0"
      CVP_HTTP_PORT: "5001"
      MUMBLE_LOG_LEVEL: "warn"
    depends_on:
      - mumble-server
```

A few things to get right on the Mumble side:

- Murmur must have Ice enabled. With the official `mumble-voip/mumble-server`
  image that means `MUMBLE_CONFIG_ice=tcp -h 0.0.0.0 -p 6502` in your env
  file (the channel-push container needs to reach `6502` on the server).
- `MUMBLE_CONFIG_icesecretread` (or `icesecret`) must be set on the server and
  passed in as `MUMBLE_ICE_SECRET` here.
- `CVP_ICE_HOST` is the address **Murmur** will use to deliver callbacks back
  to this process. Use the container/service name (`channel-push` in the
  example) so Murmur can reach it inside the Docker network.

For a full working example — Mumble server, channel-push, a PHP admin UI, and
a link bot — see [`gecko-mumble/docker-compose.yml`](../gecko-mumble/docker-compose.yml).

## Building from source

Build deps (Debian/Ubuntu names):

- Rust 1.85+
- `zeroc-ice-compilers` (provides `slice2cpp`)
- `libzeroc-ice-dev` (Ice C++ headers, `libIce++11`)
- `clang` + `libclang-dev` (for `bindgen`)
- `pkg-config`

```sh
cargo build --release
MUMBLE_ICE_HOST=localhost \
MUMBLE_ICE_SECRET=... \
CVP_HTTP_PORT=5001 \
./target/release/mumble-channel-push
```

Then open <http://localhost:5001/>.

To build the Docker image locally:

```sh
docker build -t mumble-channel-push .
```

## Project layout

```
build.rs        cargo build script — runs slice2cpp and bindgen
ffi/            C++ shim that wraps the generated Ice proxies
slices/         MumbleServer_v1_5_735.ice (server's Slice definition)
src/ice.rs     safe Rust wrapper over the FFI; ServerCallback dispatch
src/tracker.rs in-memory channel/user state, SSE broadcast
src/web.rs     axum routes
src/main.rs    wiring: connect, bootstrap a Tracker per booted server, serve
static/        bundled web UI (server_viewer.html, icons)
```

Icons taken from the Mumble desktop client.