# Limits

## The whole world in memory

The engine loads every row of every entity for every action, runs the
interpreter, and writes the changes back. A migration does the same once per
step and keeps each step's before and after for the readback. Memory and the
time the lock is held grow with the whole database, not with what changes.
That suits an application the size of a club, a team or a department
(thousands to tens of thousands of rows); it is not a design for millions.
Scaling would need loading per aggregate, set-based SQL for structural steps
and backfills that do not need the world, and locks per aggregate. None of
that exists yet.

## One lock per database

Every engine transaction and every migration takes one advisory lock per
application (per storage prefix). Throughput is one action at a time per
application, whatever the number of processes.

## Permissions

The engine needs to create and alter the spec's tables (it creates the
schema of an empty database and runs migrations). Two checks also need
**CREATE on the database**: adopting unstamped data, and keeping tables
found in an unstamped database. Both compare the tables with a fresh install
made in a scratch schema that is created and rolled back inside the
transaction. Without the permission they fail with an error that says so
(`CatalogPermission`); grant it, or run that one startup as a role that has
it. The check that a stamped database is in 0.1.0's format reads the
catalog only and needs no extra permission.

## Other limits

- Rows are never deleted by a migration, except by dropping a whole entity.
- Repairs and gate 2 use the executable spec, which exists only for the
  running version: a chain is crossed in one go only when its earlier steps
  need no repair; otherwise upgrade stepwise.
- An upcast backfill sees today's values of mutable rows.
- Databases created by the unreleased pre-0.1.0 preview are refused, not
  upgraded: recreate them, or adopt their data.
- A migration that drops an entity drops its table without CASCADE and refuses
  while objects Ontic does not own (views, foreign keys of other tables)
  depend on it: drop or change them first.
- The content hash does not cover the bodies of rules and timers; code
  fingerprints and revisions do, within what fingerprints can see (see
  [Migrations](migrations.md#code-changes)).
- A field with `.default(value)` is optional when an action creates a row
  from its input, but still required in the typed `world.create` (pass it).
- The model checker searches what it is given: finite input domains, seeds'
  candidate inputs, and samples of open domains only when asked (`--samples`).
  It prunes nothing unless the spec declares a bound (`explore.selfInputs`).
  Actions only the system runs (internal, or with no roles) are tried, as
  System, only with `--internal` (`explore.internal`) or when named in
  `--actions`; the report lists the actions it never tried, and why.

## Supported toolchain

| | Version | Notes |
|---|---|---|
| Effect | 4.2.x (built and tested with 4.2.1) | peer dependency; `SqlClient.afterCommit` and nested transactions as savepoints are relied on |
| Node | 22.18 or later (tested on 26) | the CLI loads `ontic.config.ts` through Node's type stripping |
| TypeScript | 7 (built with `@effect/tsgo` 0.76) | the published package is compiled JavaScript with declarations |
| PGlite | 0.5.17 (`@electric-sql/pglite`, with `@effect/sql-pglite` 4.2.1) | 0.6 breaks the `btree_gist` extension |
| Postgres | 16 (`@effect/sql-pg` 4.2.1) | needs `btree_gist` |
| acorn | 8.19 | fingerprints only |
