# Changelog

## Unreleased

- The model checker can try the actions only the system runs (internal, or with no roles), as System: `explore(..., { internal: true })`, `randomWalks(..., { internal: true })`, `ontic explore --internal`, `ontic walk --internal`, or `explore.internal` in `ontic.config.ts`. An internal action named in `actions` / `--actions` is now tried instead of being dropped without a word. Off by default, so existing reports do not change. ([#3](https://github.com/MadsNyl/ontic/issues/3))
- `ontic migrate` creates the schema on an empty database, with the checks and stamp of the engine's `startup: "apply"`, instead of failing with "nothing to migrate"; `--dry-run` checks it in a transaction that is rolled back. An application whose engine starts with `"check"` can use it as its migration step. `isFreshDatabase` (`ontic/postgres`, experimental) says whether a database holds nothing of the spec yet. ([#7](https://github.com/MadsNyl/ontic/issues/7))
- `engine.execute(req)` (`ontic/postgres`, experimental): `run`, failing with the interpreter's typed errors (`Refused`, `LedgerViolation`, `ActionCrashed`) as `Interpreter.execute` does, so a refusal is handled with `Effect.catchTag("Refused", ...)` and no wrapper. It returns `EngineExecuted` (subject, changes, ran, outbox, now, timers). ([#8](https://github.com/MadsNyl/ontic/issues/8))
- `Ontology.uncovered`: rules no scenario covers on purpose, each with the reason (a rule only setup data could break). The lint accepts them instead of warning `No scenario covers`, refuses a declaration without a reason or naming an unknown rule, and warns when a scenario covers a declared rule after all. Not part of the spec's hash. ([#9](https://github.com/MadsNyl/ontic/issues/9))
- `ExploreReport.untriedActions` lists the actions that never made a move, with the reason (`system`, or `noMove`: no actor, target or input in any state reached); the CLI prints them.

## 0.1.1

- `EngineOptions.startup: "check"` (`ontic/postgres`, experimental): an engine that runs no DDL, for an application whose database role may only read and write rows while a separate migration step owns the schema. It starts only on data stamped with the current version and refuses an empty database, older data and unstamped data, saying to run the `apply` step first. The default, `"apply"`, is unchanged.
- An action's commit no longer sends `CREATE TABLE IF NOT EXISTS` for the timer schedule when the table exists: Postgres refuses even that statement to a role without CREATE on the schema.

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
- Postgres DDL (CHECK, foreign keys, unique and no-overlap rules as exclusion constraints deferred to commit, append-only triggers, every identifier quoted, generated names checked by `sqlFindings`); a Drizzle table source generator.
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
- Backfills of one step all read one fixed pre-backfill view; historical views hold only rows that existed at their step (mutable rows by the row sequence recorded at the step).
- Fingerprints tell toolchains apart by the test runner too (the library itself is compiled).
- Text fields refuse U+0000, which Postgres `text` cannot store (the interpreter accepted what the engine could not write).
- An adapter's `forget` keys are deleted also when adopted data is migrated; `ontic migrate` on an up-to-date database exits 0.

**Pre-publish review** (fixed before release; each with a test, run on PGlite and on Postgres 16 unless listed below as Postgres-only)

- A duplicate or invalid id from `newId` is refused instead of replacing a row; the stored id sequence never falls below the ids in the database.
- Startup no longer drops pre-existing tables (with CASCADE) in an unstamped database: it refuses them unless they are exactly a fresh install, which it keeps. `reset` truncates exactly the spec's tables, without CASCADE.
- `ontic` validates every argument before it opens a database; `migrate --db` wins over the URL variable; the disposable dry run refuses an open PGlite directory and quotes, bounds and reports its Postgres copy.
- Wall-clock reads fire nothing; `nextDeadline` reads the stored schedule; the scheduler reports stuck work and backs off; idle calls write nothing.
- Rows created in one transaction are accepted in any write order (deferred unique and no-overlap rules); stuck timers are reported and do not block actions.
- Storage prefixes isolate applications: prefixed index names, a 53-bit default lock key, the lock key recorded and checked.
- Adoption checks the schema against a fresh install before stamping; `forget` cannot name Ontic's keys and runs only on adoption.
- The dry run plans once and applies that plan.
- Creation order is persisted (`created_seq`), so rows reload in the order they were created whatever their ids, and historical views use it.
- `ontic/postgres` exports a supported list; a missing driver fails with `DriverMissing`.

**From the first adoption** (an existing recipe app using the spec over its own tables)

- State diagrams draw only real transitions: same-state edits as self-edges, actions without from-states from every state they can leave, states an effect may write labelled "(may write)".
- The glossary export pluralises its headings, shows actions' roles and states, states' entities, and labels in every language.
- Coverage cannot exceed 100%: moves through `writes` are `write:` items in the universe and in replays; `coverageReport` (new) gives covered, total, missing and observed-only items.
- `ontic lint` asks for snapshots only once the spec is versioned (migrations configured or a snapshot recorded), or with `--strict` / `requireSnapshots`.
- Refusals: `violations[].layer` has the same union type as `refusal`; `refused.as(Class)` returns the refusal as a typed instance; `refused.has(Class)` and `Refused.is(Class)`; `Id.make(entity, id)` brands a plain id.
- `BuiltInRule` (new) names the interpreter's own rules; `docs/semantics.md` lists every layer and rule a violation can carry.
- `ontic.config.ts`'s `explore` takes `maxStates`, `walks` and `length`; `ontic explore --max-states`.
- `worldFromRows` (new) builds a world from an application's rows; `execute`'s `complete` option and `checkLedger` (new) check what a partly loaded world can decide and report what they skipped; a guide, `docs/adopting.md`.
- `ontic migrate` reads a PGlite directory's `postmaster.pid` before opening it, and refuses (in every mode) a directory another process has open; see the confirming review below.
- Adoption and the leftover-table check need CREATE on the database (they build a fresh install in a scratch schema); without it the error says so.

**Confirming review** (fixed before release; each with a test, run on PGlite and on Postgres 16 unless listed below as Postgres-only)

- A migration that drops an entity drops its table without CASCADE and, before anything changes, refuses while views or foreign keys Ontic does not own depend on it, naming them. No CASCADE is left in the code (the catalog check's scratch schema is rolled back in a savepoint).
- The partial ledger skips `noOverlap` unless its whole key path is loaded; a key that does not resolve never collides with another; `disjoint` reports rows it could not compare in a new `partial` list; `Interpreter.execute` returns `skipped` and `partial`.
- `ontic migrate` reads the pid in a PGlite `postmaster.pid`: a running process, PGlite's own placeholder or an unreadable file refuses every mode; only a pid of a process that is gone is warned about.
- The CLI refuses empty values and counts that are not whole numbers from 1.
- Ids holding U+0000 are refused; one id with an unsafe numeric suffix no longer resets the derived id sequence.
- Startup writes the timer schedule (as a diff): data adopted at the current version had none.
- The lock key is registered atomically under a bootstrap lock fixed by the prefix.
- Adoption compares each trigger's enabled flag and function body, and `spec_version` when present.
- `worldFromRows` and the ledger validate bookkeeping (times, state, seq); the lint reserves Ontic's columns (`reservedColumn`).
- A typed refusal's data is stored in its Schema's encoded form, so `as` and `is` agree for transforming fields.
- An effect's writes to other rows of its entity are drawn from every open state and counted as `write:` items (`Change.own` marks an action's own transition).

**Second confirming review** (fixed before release; each with a test, run on PGlite and on Postgres 16)

- A migration across versions runs in one transaction: a refused one (no path, a view depending on a table it drops) leaves the catalog, the comments and the meta table as they were (tested by comparing them before and after).
- Adoption requires each append-only trigger to fire in ordinary sessions (`tgenabled` `O`); `ENABLE REPLICA` or `ENABLE ALWAYS` is refused, like a disabled one.
- `worldFromRows` refuses a `state` that is not text on any entity, with states or without. `checkLedger`, given a store, reports an id counter (`seq`) that is not a whole number of at least 0 (`shape`, rule `seq`, `BuiltInRule.seq`); `execute` checks the store's `seq` before the action runs, so it never makes an id from such a counter (`seq: -1` is refused before any create).
- State diagrams draw a "(may write)" edge into an action's own to-state from states outside its from-states (another row of the entity can be there); only the edge the action's plain transition already draws is left out.

**Final review** (fixed before release; each with a test, run on PGlite and on Postgres 16)

- **Databases made by the unreleased pre-0.1.0 preview are not supported.** The preview was never published, and 0.1.0 has no code to upgrade its storage. A stamped database whose Ontic bookkeeping is not in 0.1.0's format (no recorded `lock_key`, no `<prefix>_row_seq`, an entity table without `created_seq`, a unique or no-overlap rule whose constraint is missing or lacks Ontic's marker) is refused at startup and by `ontic migrate` in every mode, before anything changes, with a message saying it was created by an unreleased preview: recreate it, or adopt its data with 0.1.0's adoption path. The check reads the catalog only (no scratch schema, no CREATE). Adoption refuses tables whose rule constraints lack the marker.
- `ontic migrate` is one transaction: at the current version it checks the storage and writes nothing.
- Fresh installs and migrations tell foreign keys, append-only triggers and rules apart by what they are, not by name, so a rule named e.g. `dedupeFk` gets Ontic's marker like any other.
- Versioned NOT NULL checks without Ontic's marker are never adopted by their shape: Ontic changes only the ones it marked.
- Every test removes what it creates (temp directories through `test/temp.ts`; Postgres databases and schemas in `finally`/`ensuring`); a global setup gives each run its own temp root and fails the run if anything is left in it or on the test Postgres.

**Postgres-only tests** (skipped on PGlite, which has one connection and no roles): `test/review-permissions.test.ts` (adoption without CREATE), `test/review2-lock.test.ts` (two lock keys registering at once) and the `--dry-run --disposable on Postgres` case in `test/cli-flags.test.ts` (`CREATE DATABASE … TEMPLATE`). `pnpm test:postgres` or `ONTIC_TEST_DATABASE_URL` runs them.

**Planned for 0.2**: list and JSON fields with length rules; roles conditioned on the target row; read rules; idempotent actions (a no-op instead of a refusal); prefixed entity tables.

**Breaking changes for code written against the preview tarball**

Databases the preview created are not supported (see the final review above): 0.1.0 refuses them; recreate them, or adopt their data. The API changes:

- `ontic/postgres` no longer exports internals: `setMeta`, `lock`, `writeRows`, `metaDdl`, `timersDdl`, `outboxDdl`, `outboxColumns`, `readMeta`, `inspect`, `decide`, `validatePath`, `readSchedule`, `saveSchedule`, `writeOutbox`, `snapshotProblems`, `rowWrites`, `historyFindings`, `describeError` and their types (`Inspection`, `Verdict`). Use `installWorld` (new) to install a world as an older version held it; `writeWorld` and `loadWorld` remain.
- `pgliteLayer` and `postgresLayer` have `DriverMissing` in their error type.
- `EngineShape.snapshot` returns `{ store, now, due }` and, under the wall clock, no longer fires due timers in memory (nor do `explain` and `available`). `nextDeadline` returns the earliest stored deadline, possibly in the past, instead of `now` while something is overdue.
- `scheduler(engine, options)` fails with `EngineError` for a virtual-clock engine or an invalid `maxWait` (its type is `Effect<never, EngineError>`), and takes `onTick`.
- `reset` under the wall clock keeps the clock's high-water mark; it refuses when a table outside the spec references one of its tables.
- A fresh startup refuses tables of the spec's names that are not an exact fresh install, where it used to drop them.
- `ddl`, `migrationSql` and startup refuse a spec whose SQL names collide or exceed 63 bytes (`sqlFindings` lists why); generated SQL quotes every identifier.
- `newId` must return a non-empty string no row of the entity has; otherwise the action is refused.
- The default lock key of a prefix changed (now the whole 53-bit hash); an engine configured with another key than the one a database recorded is refused.
- Adoption is refused when the adopted tables do not match a fresh install of the identified version; an adapter whose `forget` names `spec_version`, `spec_hash`, `now`, `seq`, `seed`, `lock_key` or `migration:*` is refused.
- `ontic/migrations`' `upcastWorld` takes an `existed` predicate instead of `appliedAt`.
- The CLI refuses unknown flags, missing or malformed values, extra arguments and invalid combinations (it used to ignore them); `runCli` no longer accepts `--config` (the `ontic` binary does).
- `ViolationSchema.layer` is the literal union of layers (was `string`): a payload with another layer no longer decodes. `Refused.refusal` returns the schema's type.
- `toMermaid` and `toGlossaryMarkdown` produce different text (see above); coverage items for state changes made through `writes` are `write:<action>:<entity>><state>`, no longer `move:`.
- `ontic lint` no longer fails for a missing snapshot when the spec is not versioned (use `--strict` to keep the old behaviour).
- Unique and no-overlap constraints carry a COMMENT (`<prefix>:rule`); a database whose rule constraints lack it is refused.
- A migration that drops an entity refuses while objects Ontic does not own depend on its table (it used to drop them with CASCADE).
- `ontic migrate` and `migrate --dry-run` refuse a PGlite directory that is open or whose `postmaster.pid` cannot be judged (they used to warn and go ahead).
- The CLI refuses empty flag values and counts below 1.
- Violations of typed refusals carry their data encoded (`NumberFromString` fields as strings); read it through `refused.as(Class)`.
- `checkLedger` returns `partial` as well; `upcastWorld` is unchanged. The ledger refuses rows whose `createdAt`, `stateEnteredAt` or `state` are malformed; the lint refuses fields stored in Ontic's columns (`createdSeq`, `specVersion`, ...).
- Coverage counts a change into an action's to-state on another row as a `write:` item, no longer as `move:`.
- Storage in another format than 0.1.0's is refused, not upgraded; `upgradeStorageTo` and the preview-storage upgrade are gone. `createSchema` records `lock_key`.
- Adoption refuses append-only triggers set to `ENABLE REPLICA` or `ENABLE ALWAYS`.
- `worldFromRows` throws for a non-text `state` on an entity without states (it used to keep it); `checkLedger` and `execute` refuse a store whose `seq` is not a whole number of at least 0 (new rule `seq`; `execute` before the action runs).
- `toMermaid` draws more "(may write)" edges (into an action's to-state from states outside its from-states).
