#!/usr/bin/env bash
# Replays every migration on an empty Postgres database, then runs the tests.
# Usage: supabase/tests/run.sh "-h localhost -p 5432 -U postgres"   (creates and drops gocart_test)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
conn="${1:-}"
db=gocart_test
psql $conn -d postgres -q -c "DROP DATABASE IF EXISTS $db" -c "CREATE DATABASE $db"
trap 'psql $conn -d postgres -q -c "DROP DATABASE IF EXISTS $db"' EXIT
run() { psql $conn -d $db -q -v ON_ERROR_STOP=1 "$@"; }
export PGOPTIONS='--client-min-messages=error'
run -f "$here/stub.sql"
for f in "$here"/../migrations/*.sql; do
  # pg_cron and pg_net are stubbed
  sed -E 's/^(create extension.*(pg_cron|pg_net).*)$/-- \1/I' "$f" | run -f - >/dev/null || { echo "FAILED: $f"; exit 1; }
done
echo "migrations ok"
run -f "$here/security.sql"
