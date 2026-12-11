# Changelog

## 0.1.0

First release, extracted from [Rally](https://github.com/MadsNyl/rally) (branch `effect-native-dsl`, through its QA round 6).

**Stable** (`ontic`, `ontic/fingerprints`, `ontic/sql`)

- The layered DSL: glossary, taxonomy, relations (fields as Effect Schemas), constraints, invariants, behaviour (roles, actions, guards, effects, cascades, timers, services, parameters, helpers), seeds and scenarios.
- Typed refusals as Schema tagged errors.
- The pure interpreter (`execute`, `advance`, `explain`, `available`) and its Effect API (`Interpreter.execute`, `advance`, `deliver`, `at`).
- The ladder lint, the scenario runner, the bounded model checker and random walks, Schema-derived input sampling.
- Test generation, selection and mutation analysis.
- Exports: SKOS/OWL (Turtle), SHACL, glossary Markdown, Mermaid state diagrams, RDF instance data; `describe` as JSON.
- Spec snapshots, the order-independent content hash, the snapshot file format as a Schema; code fingerprints of rules and timers.
- Postgres DDL (CHECK, foreign keys, partial UNIQUE, EXCLUDE USING gist, append-only triggers); a Drizzle table source generator.
- The outbox: `emit` encodes with the writer's service Schema; delivery decodes with the Schema of the version that wrote each message.

**Experimental** (`ontic/migrations`, `ontic/postgres`, the `ontic` CLI)

- Migration declarations, the classified spec diff, the migration lint, in-memory migration with gate 2, upcasting of append-only rows, structural migration SQL.
- The engine on Effect `SqlClient` (no Drizzle), with a wall or virtual clock, opt-in seeding, gated reset, injectable ids, configurable storage names and lock key, and an adapter for adopting unstamped data.
- The migrator: startup policy, plan, dry run, apply with readback.
- The `ontic` CLI configured by `ontic.config.ts`.

**Not public** (`ontic/postgres/unstable`): the outbox delivery worker.

**Changed from Rally**

- Bookkeeping names come from a storage prefix (default `ontic`) instead of `rally_*`; the lock key is configurable.
- A new database is seeded only when asked; `reset` needs `allowReset`; the default clock is the wall clock.
- The legacy `schema_hash` stamp is no longer recognised by the core (use an `UnstampedAdapter`); `legacySchemaHash` left the snapshot type (files that carry it still load).
- Migration APIs moved out of the root export to `ontic/migrations`.
- Term labels take any language tag; UI surfaces are free-form strings; the lint no longer warns about actions without a UI label.
- Backfills of one step all read one fixed pre-backfill view; historical views hold only rows that existed at their step (mutable rows by the recorded step clock).
- Fingerprints tell toolchains apart by the test runner too (the library itself is compiled).
- Text fields refuse U+0000, which Postgres `text` cannot store (the interpreter accepted what the engine could not write).
- An adapter's `forget` keys are deleted also when adopted data is migrated; `ontic migrate` on an up-to-date database exits 0.
