#!/usr/bin/env bash
# PlotFarms-Restaurent Phase 0 — run RLS isolation tests.
#
# DISPOSABLE DATABASE ONLY. The test seeds/deletes fixed-UUID tenants and
# must never point at production or a shared dev database with real data.
#
# Usage (pick one disposable target):
#   # Option 1: local Supabase stack (from repo root, after `supabase init`)
#   supabase start
#   DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:54322/postgres' \
#     supabase/tests/run_rls_tests.sh
#
#   # Option 2: throwaway docker Postgres
#   docker run --rm -d --name pf-rls-test -e POSTGRES_PASSWORD=test-only \
#     -p 54329:5432 postgres:16
#   DATABASE_URL='postgresql://postgres:test-only@127.0.0.1:54329/postgres' \
#     supabase/tests/run_rls_tests.sh
#   docker stop pf-rls-test
#
# The placeholder credentials above are local-test examples only — never put
# a real DATABASE_URL (hosted Supabase / production) in this script or repo.
set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: set DATABASE_URL to a DISPOSABLE local Postgres/Supabase DB." >&2
  echo "See the header of this script for supabase start / docker examples." >&2
  exit 2
fi

case "$DATABASE_URL" in
  *supabase.co*|*pooler.supabase.com*)
    echo "ERROR: DATABASE_URL looks like hosted Supabase. Refusing: tests are disposable-DB only." >&2
    exit 2
    ;;
esac

if ! command -v psql >/dev/null 2>&1; then
  echo "ERROR: psql not found. Install PostgreSQL client tools, or run via:" >&2
  echo "  docker run --rm -i postgres:16 psql \"\$DATABASE_URL\" -v ON_ERROR_STOP=1" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TESTS="$SCRIPT_DIR/rls_isolation_test.sql"

for MIGRATION in "$SCRIPT_DIR"/../migrations/*.sql; do
  echo "Applying migration: $(basename "$MIGRATION")"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$MIGRATION"
done

echo "Running RLS isolation tests: $TESTS"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$TESTS"

echo "RLS isolation tests: OK"
