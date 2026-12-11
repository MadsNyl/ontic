#!/bin/sh
# Run the test suites against Postgres 16 (PGlite is the default).
#   pnpm test:postgres [vitest args]
# With ONTIC_TEST_DATABASE_URL set, against that database (its user needs CREATE DATABASE for the
# `ontic migrate --dry-run --disposable` cases); otherwise against a throwaway Postgres 16 in Docker.
# One file at a time either way: the suites share the database and reset its schema.
set -eu
if [ -n "${ONTIC_TEST_DATABASE_URL:-}" ]; then
  exec npx vitest run --no-file-parallelism "$@"
fi
name="ontic-test-pg-$$"
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=ontic -e POSTGRES_DB=ontic -p 127.0.0.1::5432 postgres:16 >/dev/null
trap 'docker stop "$name" >/dev/null' EXIT
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
until docker exec "$name" pg_isready -U postgres -d ontic >/dev/null 2>&1; do sleep 1; done
sleep 1
ONTIC_TEST_DATABASE_URL="postgres://postgres:ontic@127.0.0.1:$port/ontic" npx vitest run --no-file-parallelism "$@"
