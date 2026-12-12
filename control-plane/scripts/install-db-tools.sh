#!/bin/sh
# Tool klien database untuk backup, versinya disamakan dengan server: pg_dump 18, mariadb-dump 12.2, mongodump.
# Dipakai stage `tools` di Dockerfile dan job test CI (image oven/bun:<versi>-slim, Debian). Versi lewat env:
# PG_MAJOR, MARIADB_SERIES, MONGO_TOOLS_VERSION.
set -eux
PG_MAJOR=${PG_MAJOR:-18}
MARIADB_SERIES=${MARIADB_SERIES:-12.2}
MONGO_TOOLS_VERSION=${MONGO_TOOLS_VERSION:-100.14.0}

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl
. /etc/os-release
install -d /usr/share/keyrings
curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/keyrings/pgdg.asc
echo "deb [signed-by=/usr/share/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list
curl -fsSL https://supplychain.mariadb.com/mariadb-keyring-2019.gpg -o /usr/share/keyrings/mariadb.gpg
echo "deb [signed-by=/usr/share/keyrings/mariadb.gpg] https://dlm.mariadb.com/repo/mariadb-server/${MARIADB_SERIES}/repo/debian ${VERSION_CODENAME} main" > /etc/apt/sources.list.d/mariadb.list
apt-get update
apt-get install -y --no-install-recommends "postgresql-client-${PG_MAJOR}" mariadb-client
curl -fsSL "https://fastdl.mongodb.org/tools/db/mongodb-database-tools-debian12-x86_64-${MONGO_TOOLS_VERSION}.deb" -o /tmp/mongo-tools.deb
apt-get install -y --no-install-recommends /tmp/mongo-tools.deb
rm -f /tmp/mongo-tools.deb
apt-get purge -y --auto-remove curl
rm -rf /var/lib/apt/lists/*
pg_dump --version; mariadb-dump --version; mongodump --version | head -1
