#!/usr/bin/env bash
# Uji URL presigned lewat host publik (Cloudflare tunnel datadock-files → Garage :3020). Bucket/key uji dihapus lagi.
# Pakai: sudo bash deploy/garage/check-public.sh [https://files.example.com]
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
CONF=/etc/garage/garage.toml
PUBLIC_URL=${1:-https://files.example.com}

[ "$(id -u)" = 0 ] || { echo "jalankan dengan sudo (admin token hanya bisa dibaca root/garage)" >&2; exit 1; }
admin=$(sed -nE '/^\[admin\]/,$ s/^api_bind_addr *= *"([^"]+)".*/\1/p' "$CONF")
# Token lewat env (bukan argumen) supaya tidak terlihat di daftar proses
export ADMIN_TOKEN
ADMIN_TOKEN=$(sed -nE 's/^admin_token *= *"([^"]+)".*/\1/p' "$CONF")
docker run --rm --network host -e ADMIN_TOKEN -e ADMIN_URL="http://$admin" -e S3_URL=http://127.0.0.1:3020 \
  -e PUBLIC_URL="$PUBLIC_URL" -v "$ROOT/control-plane/src:/app/control-plane/src:ro" -v "$HERE:/app/deploy/garage:ro" \
  -w /app oven/bun:1.3.14-slim bun deploy/garage/check-public.ts
