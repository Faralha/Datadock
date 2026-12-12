#!/bin/sh
# Job mci:test (component platform MCI): typecheck + test terhadap engine asli. Engine PostgreSQL/MariaDB/MongoDB
# berjalan sebagai service GitLab CI (lihat .gitlab-ci.yml); tool dump dipasang dulu karena test backup memakainya.
# Dijalankan dari root repo di image oven/bun:<versi>-slim.
set -eu
ROOT=$(pwd)
sh control-plane/scripts/install-db-tools.sh >/dev/null
cd control-plane
bun install --frozen-lockfile
bun run typecheck
mkdir -p "$ROOT/reports"
bun test --timeout 60000 --reporter=junit --reporter-outfile="$ROOT/reports/junit.xml" test/
