# syntax=docker/dockerfile:1.7

# ---------- builder ----------
# Pure Rust: the Ice protocol is implemented natively (crates/ice), so no
# ZeroC toolchain or libIce is needed. The frontend under static/ is embedded
# into the binary at build time (rust-embed).
FROM rust:1.90-bookworm AS builder

WORKDIR /build

COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY src/ src/
COPY static/ static/
COPY slices/ slices/

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target \
    cargo build --release --locked && \
    cp target/release/mumble-admin /usr/local/bin/mumble-admin

# ---------- runtime ----------
FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data

WORKDIR /app
COPY --from=builder /usr/local/bin/mumble-admin /usr/local/bin/mumble-admin

# Sessions, API keys and the audit log live in SQLite under /data; mount a
# volume there.
VOLUME ["/data"]

ENV MUMBLE_ICE_HOST=mumble-server \
    MUMBLE_ICE_PORT=6502 \
    MUMBLE_ICE_SECRET="" \
    CVP_ICE_HOST=mumble-admin \
    CVP_ICE_CALLBACK_PORT=6503 \
    CVP_HTTP_HOST=0.0.0.0 \
    CVP_HTTP_PORT=5001 \
    CVP_DB_PATH=/data/mumble-admin.sqlite \
    MUMBLE_LOG_LEVEL=info

# 5001: HTTP. 6503: Ice callbacks from the Mumble server (fixed so that
# container networking is predictable).
EXPOSE 5001 6503

ENTRYPOINT ["/usr/local/bin/mumble-admin"]
