/**
 * `ontic/sql`: the Postgres schema a spec needs, as SQL text. Layer 3
 * becomes tables, columns and foreign keys; layer 4 CHECK constraints,
 * partial unique indexes, exclusion constraints and append-only triggers.
 * What SQL cannot say is reported as runtime-only (the interpreter's ledger
 * enforces it). Also: the names Ontic owns in a database, and an optional
 * Drizzle table source generator (text only; Drizzle is not a dependency).
 *
 * The structural SQL of a migration is in `ontic/migrations` (experimental).
 */
export * from "./ddl.ts"
export * from "./names.ts"
