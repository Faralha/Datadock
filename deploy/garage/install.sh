#!/usr/bin/env bash
# Pasang atau upgrade Garage (object storage DataDock) bare-metal di server, sebagai service systemd.
# Jalankan dengan sudo dari direktori repo: sudo bash deploy/garage/install.sh
# Idempoten: secret dan bagian config yang sudah ada tidak diubah; binary diganti hanya bila versinya berbeda.
# Satu pengecualian: bila config lama belum punya [s3_web] (bucket publik), bagian itu ditambahkan dari template
# (salinan lama disimpan sebagai garage.toml.pre-s3web-<waktu>) dan Garage di-restart: S3 putus beberapa detik.
#
# Juga memasang proxy host publik (public-proxy/, nginx di container, 127.0.0.1:3024) sebagai garage-public-proxy.service.
#
# Binary diambil dari image resmi dxflrs/garage (dipin dengan digest) lewat docker cp, lalu dicek sha256-nya:
# build yang sama dengan yang diuji di spike, tanpa bergantung pada server unduhan garagehq.
#
# Env opsional:
#   CAPACITY    kapasitas node untuk layout pertama (default 50G; samakan dengan ukuran disk data)
#   ADMIN_BIND  alamat admin API (default: IP docker0, yang dipakai host.docker.internal di container)
set -euo pipefail

GARAGE_VERSION=v2.5.0
GARAGE_IMAGE=dxflrs/garage@sha256:677e5b758e4425a325b811c425c026bf35a4bf42f7ddbaa773de3f4fd779a5a5
GARAGE_SHA256=2ff667286217cd73ebcb1c03af993822365000441dfe31a80cb64c5189a9dea8
NGINX_IMAGE=nginx:1.31.8-alpine@sha256:785835ea65db4bba6f021acc0f3be91b0fef76a53fe41f8588c6698d2aed0606
CAPACITY=${CAPACITY:-50G}
HERE=$(cd "$(dirname "$0")" && pwd)
BIN=/usr/local/bin/garage
CONF=/etc/garage/garage.toml
DATA=/var/lib/garage

[ "$(id -u)" = 0 ] || { echo "jalankan dengan sudo" >&2; exit 1; }
ADMIN_BIND=${ADMIN_BIND:-$(ip -4 -o addr show docker0 | awk '{print $4}' | cut -d/ -f1)}
[ -n "$ADMIN_BIND" ] || { echo "IP docker0 tidak ditemukan; isi ADMIN_BIND" >&2; exit 1; }
for p in 3020 3021 3022 3023; do
  if ss -lntH "sport = :$p" | grep -q . && ! systemctl is-active -q garage; then
    echo "port $p sudah dipakai proses lain" >&2; exit 1
  fi
done
if ss -lntH "sport = :3024" | grep -q . && ! systemctl is-active -q garage-public-proxy; then
  echo "port 3024 sudah dipakai proses lain" >&2; exit 1
fi

echo "==> binary $GARAGE_VERSION"
if [ -x "$BIN" ] && "$BIN" --version 2>/dev/null | grep -q "garage $GARAGE_VERSION "; then
  echo "    sudah terpasang"
  UPGRADED=0
else
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  docker pull -q "$GARAGE_IMAGE" >/dev/null
  cid=$(docker create "$GARAGE_IMAGE")
  docker cp "$cid:/garage" "$tmp/garage" >/dev/null
  docker rm "$cid" >/dev/null
  echo "$GARAGE_SHA256  $tmp/garage" | sha256sum -c --quiet
  install -m 0755 -o root -g root "$tmp/garage" "$BIN.new"
  [ -x "$BIN" ] && cp -p "$BIN" "$BIN.prev"
  mv "$BIN.new" "$BIN"
  "$BIN" --version | head -1
  UPGRADED=1
fi

echo "==> user, direktori"
id garage >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin garage
install -d -m 0750 -o garage -g garage "$DATA" "$DATA/meta" "$DATA/data"
install -d -m 0750 -o root -g garage /etc/garage
# Data di disk root (NVMe) berarti ikut penuh bersama sistem; disarankan LV sendiri, lihat DEPLOYMENT.md
[ "$(findmnt -n -o TARGET --target "$DATA")" = / ] && echo "    PERINGATAN: $DATA ada di filesystem root, bukan LV sendiri"

echo "==> config"
if [ -f "$CONF" ]; then
  echo "    $CONF sudah ada, secret tidak diubah"
  if ! grep -q '^\[s3_web\]' "$CONF"; then
    cp -p "$CONF" "$CONF.pre-s3web-$(date +%Y%m%d%H%M%S)"
    { echo; sed -n '/^\[s3_web\]/,/^index *=/p' "$HERE/garage.toml.template"; } >> "$CONF"
    echo "    [s3_web] ditambahkan (127.0.0.1:3022); Garage di-restart di bawah"
    UPGRADED=1
  fi
else
  umask 077
  sed -e "s|@RPC_SECRET@|$(openssl rand -hex 32 | tr -d '\r\n')|" \
      -e "s|@ADMIN_TOKEN@|$(openssl rand -base64 32 | tr -d '\r\n')|" \
      -e "s|@METRICS_TOKEN@|$(openssl rand -base64 32 | tr -d '\r\n')|" \
      -e "s|@ADMIN_BIND@|$ADMIN_BIND|" "$HERE/garage.toml.template" > "$CONF"
  chown root:garage "$CONF"; chmod 0640 "$CONF"
  echo "    dibuat (secret tidak dicetak)"
fi

echo "==> systemd"
install -m 0644 "$HERE/garage.service" /etc/systemd/system/garage.service
systemctl daemon-reload
systemctl enable -q garage
if [ "$UPGRADED" = 1 ] && systemctl is-active -q garage; then systemctl restart garage; else systemctl start garage; fi
for _ in $(seq 30); do "$BIN" -c "$CONF" status >/dev/null 2>&1 && break; sleep 1; done

echo "==> layout"
if "$BIN" -c "$CONF" status 2>/dev/null | grep -q "NO ROLE ASSIGNED"; then
  node=$("$BIN" -c "$CONF" node id -q 2>/dev/null | cut -d@ -f1)
  "$BIN" -c "$CONF" layout assign -z dc1 -c "$CAPACITY" "$node" >/dev/null
  "$BIN" -c "$CONF" layout apply --version 1 | tail -1
else
  echo "    layout sudah ada"
fi
"$BIN" -c "$CONF" status | sed -n '1,4p'

echo "==> proxy publik (127.0.0.1:3024)"
docker pull -q "$NGINX_IMAGE" >/dev/null
install -m 0644 -o root -g root "$HERE/public-proxy/default.conf" /etc/garage/public-proxy.conf.new
docker run --rm --network none -v /etc/garage/public-proxy.conf.new:/etc/nginx/conf.d/default.conf:ro "$NGINX_IMAGE" nginx -t -q
changed=0
cmp -s /etc/garage/public-proxy.conf.new /etc/garage/public-proxy.conf || changed=1
mv /etc/garage/public-proxy.conf.new /etc/garage/public-proxy.conf
sed "s|@NGINX_IMAGE@|$NGINX_IMAGE|" "$HERE/public-proxy/garage-public-proxy.service" > /etc/systemd/system/garage-public-proxy.service.new
cmp -s /etc/systemd/system/garage-public-proxy.service.new /etc/systemd/system/garage-public-proxy.service || changed=1
mv /etc/systemd/system/garage-public-proxy.service.new /etc/systemd/system/garage-public-proxy.service
systemctl daemon-reload
systemctl enable -q garage-public-proxy
if [ "$changed" = 1 ] && systemctl is-active -q garage-public-proxy; then systemctl restart garage-public-proxy; else systemctl start garage-public-proxy; fi
for _ in $(seq 15); do ss -lntH "sport = :3024" | grep -q . && break; sleep 1; done
echo "    $(systemctl is-active garage-public-proxy)"

echo
echo "Host publik: arahkan ingress tunnel datadock-files (files.example.com) ke http://127.0.0.1:3024, lihat DEPLOYMENT.md."
echo "Selesai. Admin API: http://$ADMIN_BIND:3023, S3: :3020. Admin token ada di $CONF (baca dengan sudo; jangan ditempel di chat/log)."
echo "Cek isolasi/quota: sudo bash $HERE/check.sh <path control-plane>"
