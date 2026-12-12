#!/usr/bin/env bash
# Cek Garage terpasang dengan benar: bind port, lalu uji driver s3 DataDock terhadap Garage asli
# (test/garage.test.ts: isolasi antar bucket, quota keras, read_only/blocked, rotasi, backup, hapus).
# Bucket dan key uji bernama tst-* dan dihapus lagi oleh test.
# Pakai: sudo bash deploy/garage/check.sh [path control-plane, default ../../control-plane]
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
CP=$(cd "${1:-$HERE/../../control-plane}" && pwd)
CONF=/etc/garage/garage.toml
BUN_IMAGE=oven/bun:1.3.14-slim

[ "$(id -u)" = 0 ] || { echo "jalankan dengan sudo (admin token hanya bisa dibaca root/garage)" >&2; exit 1; }
admin=$(sed -nE '/^\[admin\]/,$ s/^api_bind_addr *= *"([^"]+)".*/\1/p' "$CONF")
listen() { ss -lntH "sport = :$1" | awk '{print $4}' | sort -u | tr '\n' ' ' | sed 's/ $//'; }
fail=0
result() { if [ "$2" = 0 ]; then echo "LOLOS  $1"; else echo "GAGAL  $1"; fail=1; fi; }

systemctl is-active -q garage; result "service garage aktif" $?
[ "$(listen 3021)" = 127.0.0.1:3021 ]; result "RPC 3021 hanya loopback ($(listen 3021))" $?
[ "$(listen 3023)" = "$admin" ]; result "admin API hanya di $admin ($(listen 3023))" $?
[ -n "$(listen 3020)" ]; result "S3 3020 terbuka ($(listen 3020))" $?
[ "$(listen 3022)" = 127.0.0.1:3022 ]; result "website (bucket publik) 3022 hanya loopback ($(listen 3022))" $?
systemctl is-active -q garage-public-proxy; result "service garage-public-proxy aktif" $?
[ "$(listen 3024)" = 127.0.0.1:3024 ]; result "proxy publik 3024 hanya loopback ($(listen 3024))" $?
garage -c "$CONF" status >/dev/null; result "garage status" $?

# Token lewat env (bukan argumen) supaya tidak terlihat di daftar proses
export GARAGE_TEST_ADMIN_TOKEN
GARAGE_TEST_ADMIN_TOKEN=$(sed -nE 's/^admin_token *= *"([^"]+)".*/\1/p' "$CONF")
docker run --rm --network host -e GARAGE_TEST_ADMIN_TOKEN \
  -e GARAGE_TEST_ADMIN_URL="http://$admin" -e GARAGE_TEST_S3_URL=http://127.0.0.1:3020 \
  -v "$CP/src:/app/src:ro" -v "$CP/test:/app/test:ro" -w /app "$BUN_IMAGE" \
  bun test --timeout 60000 test/garage.test.ts
result "uji driver s3 (isolasi, quota, rotasi, backup, hapus)" $?

[ "$fail" = 0 ] && echo "SEMUA LOLOS" || { echo "ADA YANG GAGAL"; exit 1; }
