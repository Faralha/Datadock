#!/usr/bin/env bash
# Uji bucket publik lewat host publik (tunnel datadock-files → proxy 127.0.0.1:3024 → Garage [s3_web] 127.0.0.1:3022).
# Bucket/key uji (tst-web-*) dihapus lagi.
# Pakai: sudo bash deploy/garage/check-public-web.sh [https://files.example.com]   (atau http://127.0.0.1:3024 tanpa tunnel)
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
CONF=/etc/garage/garage.toml
WEB_URL=${1:-https://files.example.com}

[ "$(id -u)" = 0 ] || { echo "jalankan dengan sudo (admin token hanya bisa dibaca root/garage)" >&2; exit 1; }
admin=$(sed -nE '/^\[admin\]/,/^\[/ s/^api_bind_addr *= *"([^"]+)".*/\1/p' "$CONF")
# Token lewat env (bukan argumen) supaya tidak terlihat di daftar proses
export ADMIN_TOKEN
ADMIN_TOKEN=$(sed -nE 's/^admin_token *= *"([^"]+)".*/\1/p' "$CONF")
docker run --rm --network host -e ADMIN_TOKEN -e ADMIN_URL="http://$admin" -e S3_URL=http://127.0.0.1:3020 \
  -e WEB_URL="$WEB_URL" -v "$ROOT/control-plane/src:/app/control-plane/src:ro" -v "$HERE:/app/deploy/garage:ro" \
  -w /app oven/bun:1.3.14-slim bun deploy/garage/check-public-web.ts
