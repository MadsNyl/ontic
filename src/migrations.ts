/**
 * `ontic/migrations` — EXPERIMENTAL. Changing a spec that already has data:
 * migration declarations, the classified diff between two snapshots, the
 * migration lint, the in-memory migration (gate 2) and the upcasting of
 * append-only rows, plus the structural SQL a step needs.
 *
 * Tested by a seeded upgrade matrix and catalog parity checks, not yet on
 * production data. Upgrade one version at a time in production. The API may
 * change in a minor release while it is experimental.
 */
export * from "./migrate.ts"
export { migrationSql, type MigrationSql } from "./sql/migration.ts"
