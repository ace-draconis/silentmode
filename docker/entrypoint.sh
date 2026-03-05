#!/usr/bin/env bash
# entrypoint.sh — starts the file-transfer server inside the container.
set -euo pipefail

echo "[entrypoint] NODE_ENV=${NODE_ENV:-development}"
echo "[entrypoint] PORT=${PORT:-3000}"
echo "[entrypoint] DOWNLOAD_DIR=${DOWNLOAD_DIR:-/downloads}"

# Clear downloads for a clean demo start.
# Use rm -rf on the *contents* only — the directory itself is a bind-mount
# and cannot be removed while Docker has it mounted.
echo "[entrypoint] Clearing downloads directory …"
mkdir -p "${DOWNLOAD_DIR:-/downloads}"
rm -rf "${DOWNLOAD_DIR:-/downloads:?}"/*
rm -rf "${DOWNLOAD_DIR:-/downloads}"/.[!.]* 2>/dev/null || true

# Re-run npm install if node_modules is missing (e.g. first run with a fresh
# volume mount that didn't include a pre-built node_modules).
if [ ! -d "/app/node_modules" ]; then
  echo "[entrypoint] node_modules not found — running npm install …"
  npm install
fi

echo "[entrypoint] Starting server …"
exec npm run dev
