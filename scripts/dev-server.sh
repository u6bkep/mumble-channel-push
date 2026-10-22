#!/usr/bin/env bash
# Run mumble-admin against the local throwaway Mumble test server, with every
# request treated as an admin (CVP_DEV_INSECURE_ADMIN). Usage:
#   scripts/dev-server.sh [http-port] [extra env...]
# The test server: docker container "mumble-ice-test" (see memory notes), Ice at
# 127.0.0.1:16502, write secret "writesecret", callbacks reach us at 172.17.0.1.
set -euo pipefail
PORT="${1:-5055}"
cd "$(dirname "$0")/.."
cargo build -q
export MUMBLE_ICE_HOST=127.0.0.1 MUMBLE_ICE_PORT=16502 MUMBLE_ICE_SECRET=writesecret
export CVP_ICE_HOST=172.17.0.1 CVP_HTTP_HOST=127.0.0.1 CVP_HTTP_PORT="$PORT" CVP_DEV_INSECURE_ADMIN=1
export CVP_DB_PATH="${CVP_DB_PATH:-/tmp/mumble-admin-dev-$PORT.sqlite}"
export CVP_STATIC_DIR="${CVP_STATIC_DIR:-static}" CVP_PUBLIC_URL="http://localhost:$PORT"
export MUMBLE_LOG_LEVEL="${MUMBLE_LOG_LEVEL:-info,mumble_admin=debug}"
# Don't let the project's .env (real OIDC creds) slow startup with discovery:
# dotenvy never overrides variables that are already set, and empty means unset.
export CVP_AUTHENTIK_URL="" CVP_OIDC_SLUG="" CVP_OIDC_CLIENT_ID="" CVP_OIDC_CLIENT_SECRET=""
exec ./target/debug/mumble-admin
