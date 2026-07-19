# syntax=docker/dockerfile:1.7

# ---------- builder ----------
# 1.85 is too old for the auth deps' transitive requirements (time 1.88, icu 1.86);
# bookworm still ships ZeroC Ice 3.7.8 on newer rust tags.
FROM rust:1.90-bookworm AS builder

# Debian bookworm ships ZeroC Ice 3.7.8.
#   zeroc-ice-compilers       -> slice2cpp
#   libzeroc-ice-dev          -> Ice headers + libIce++11.so for linking
#   clang / libclang-dev      -> required by bindgen
RUN apt-get update && apt-get install -y --no-install-recommends \
        zeroc-ice-compilers \
        libzeroc-ice-dev \
        clang \
        libclang-dev \
        pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build

COPY Cargo.toml Cargo.lock ./
COPY build.rs ./
COPY ffi/ ffi/
COPY src/ src/
COPY slices/ slices/

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/build/target \
    cargo build --release --locked && \
    cp target/release/mumble-channel-push /usr/local/bin/mumble-channel-push

# ---------- runtime ----------
FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
        libzeroc-ice3.7 \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /usr/local/bin/mumble-channel-push /usr/local/bin/mumble-channel-push
COPY static/ /app/static/

ENV MUMBLE_ICE_HOST=mumble-server \
    MUMBLE_ICE_PORT=6502 \
    MUMBLE_ICE_SECRET="" \
    CVP_ICE_HOST=channel-push \
    CVP_HTTP_HOST=0.0.0.0 \
    CVP_HTTP_PORT=5001 \
    CVP_STATIC_DIR=/app/static \
    MUMBLE_LOG_LEVEL=info

EXPOSE 5001

ENTRYPOINT ["/usr/local/bin/mumble-channel-push"]
