#!/usr/bin/env bash
# docker/client-entrypoint.sh
# Starts the on-premise client inside its container.
set -euo pipefail

echo "[entrypoint] CLIENT_ID=${CLIENT_ID:-unknown}"
echo "[entrypoint] FILES_DIR=${FILES_DIR:-/data}"
echo "[entrypoint] SERVER_URL=${SERVER_URL:-ws://server:3000}"

# Ensure the watched directory exists
mkdir -p "${FILES_DIR:-/data}"

# Always sync dependencies — the volume mount may have replaced node_modules
# or package.json may have been updated since the image was built.
echo "[entrypoint] Syncing npm dependencies …"
cd /client && npm install --prefer-offline 2>&1 | tail -3

# Seed demo files — the script is idempotent and skips files that already exist.
echo "[entrypoint] Seeding demo files …"
node /seed-files.js "${FILES_DIR:-/data}" "${CLIENT_ID:-client}"

echo "[entrypoint] Starting client …"
cd /client && exec node client.js
