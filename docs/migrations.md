# Migrations

**Status: experimental.** `ontic/migrations` and the migrator in
`ontic/postgres` are tested by a seeded upgrade matrix and catalog parity
checks (a migrated database must equal a fresh install of the target), not
yet on production data. Upgrade **one version at a time** in production:
deploy each version and let it migrate before deploying the next. The direct
multi-version path exists, refuses whatever it cannot judge, and is for
development and tests.

## The pieces

| Piece | What it is |
|---|---|
| `version` | The spec's version number. Bump it for any change to what the database holds. |
| Snapshot | `v<N>.json`: layers 3–5, the timers and the parameters of version N as data, with a content hash (`ontic snapshot`). Committed; never edited after it is deployed. |
| Fingerprints | `fingerprints.json`: the current version's rule and timer code fingerprints, so `ontic lint` can tell code changed without a `revision`. |
| Migration | `migration({ from, to, ... })` from `ontic/migrations`: what to do with existing data. |
| History | `{ snapshots, migrations }`; `loadHistory(dir, migrations)` reads a snapshot directory. |
| Stamp | in `<prefix>_meta`: `spec_version`, `spec_hash`, and one `migration:<from>-><to>` record per migration applied (with the clock it ran at). |
| Schedule | `<prefix>_timers`: when each pending timer is due, so a migration can report the deadlines it moves. |

## The workflow

1. Change the spec and bump `version`.
2. `ontic snapshot` writes `v<N>.json` (it never rewrites a recorded version
   with another hash).
3. `ontic diff <N-1> <N>` classifies every change:

   | Class | Meaning | Examples |
   |---|---|---|
   | additive | nothing to do with existing rows | new optional field, new state, new entity, widened range, removed rule, timer change (deadlines are reported) |
   | needs-data | existing rows must be given or lose something | new required field, field made required, type change, enum value or state removed, field or entity removed |
   | needs-repair | existing rows may break a new or stricter rule | new or changed constraint or invariant, narrowed range, changed parameter a rule reads |
   | ambiguous | a rename, or a removal and an addition? | a field gone and a same-typed one new |

4. Write the migration:

   ```ts
   migration({
     from: 1, to: 2, description: "…",
     rename: { Loan: { due: "dueAt" } },                 // fields, by (new) entity
     renameEntities: { Patron: "Member" },               // whole entities
     mapStates: { Hold: { Expired: "Lapsed" } },         // states renamed or merged
     backfill: { Member: { tier: (m, w) => (w.where("Loan", (l) => l.member === m.id).length >= 2 ? "Plus" : "Standard") } },
     drop: { Book: ["isbn10"], Legacy: "*" },            // data loss, acknowledged
     repair: { loanLimit: "returnOldestLoan" }           // per broken row, run this action
   })
   ```

   `ontic lint` fails until every needs-data and ambiguous change is covered.
   A backfill may return `unresolved("why")` when the data does not say: the
   row is reported and the migration refused rather than guessed.

5. `ontic migrate --dry-run` plans the migration once, under the lock, then
   applies exactly that plan (structural SQL, data step, deferred constraints,
   readback) in a transaction that is always rolled back: the plan it prints
   is the one it validated. Every transactional change is undone, but
   **sequence values are not**: Postgres sequences are not transactional, so
   the ids the outbox and the row sequence (`<prefix>_row_seq`) handed out
   are consumed on the real database (gaps; nothing depends on them being
   dense). And what happens only at `COMMIT` cannot happen in a transaction
   that never commits.

   `--dry-run --disposable` applies it for real on a copy and commits (PGlite:
   a copied directory, refused while a PGlite has it open; Postgres:
   `CREATE DATABASE … TEMPLATE`, which needs no other session on the source).
   It is the strong guarantee, and leaves the real database's sequences alone.
6. Deploy. The engine migrates at startup (or run `ontic migrate`). If the
   path is invalid or the migrated data breaks any rule of the new version,
   nothing is written and the engine refuses to start, with the report.

## What a migration does

All in one transaction, under the application's lock:

1. Check the path: the stored hash is the history's, every step has its
   snapshots and passes `lintMigration`, no earlier step needs a repair; and
   no object Ontic does not own depends on a table it drops. Then bring
   storage made by the 0.1.0 preview to the current form (see
   [Postgres](postgres.md#storage-names); it needs CREATE on the database
   when it replaces a rule), in this same transaction.
2. Load the world as the stored version describes it.
3. Apply each step in memory: renames, state mappings, drops, backfills, then
   repairs (ordinary actions of the new spec, as System), then every timer
   the new version already has due. **Gate 2:** the new version's shape,
   constraints and invariants on the whole world, and every unresolved
   backfill. Any problem: stop.
4. Structural SQL before the data step: drop changed rules, rename tables and
   columns (through temporary names for chains and swaps), add columns as
   nullable, relax NOT NULL where needed.
5. The data step: changed rows of mutable tables are updated, new rows
   inserted. Append-only rows are never rewritten.
6. Structural SQL after: drop what goes, set NOT NULL, recreate CHECK,
   UNIQUE, EXCLUDE, foreign keys and triggers.
7. Queue what repairs and timers emitted, stamp the version, record the
   migration and the clock, store the new schedule, check deferred
   constraints.
8. Read the stored world back and compare it with the plan, row by row. Any
   difference rolls everything back.

A direct path over several versions is refused with "upgrade stepwise" when
an earlier step repairs, when an intermediate version has an invariant over
existing rows that the target does not declare identically, or when an
intermediate version's timers would already have fired (judged before that
version's data).

## Backfills see one fixed world

Every backfill of a step reads the same view: the world as that step found
it, renamed and mapped, before any of the step's backfills, of any entity.
A backfill never sees another backfill's result, so the order of declarations
does not matter.

## Append-only data

Append-only rows (a ledger) are never rewritten, not even by a migration.
Each stores the `spec_version` it was written under and is **upcast** when
read: the state mappings and backfills of every later step are applied in
memory. New rules on an append-only table bind only rows of the new version
(`CHECK (spec_version < N OR …)`).

An upcast backfill sees the world as it was at its step, as far as the
database can tell: the append-only rows that existed then (written under an
earlier version), each brought to that step, and the mutable rows created
before the step ran: each migration records the last value of the row
sequence before its data step, and rows numbered after it are left out.
Mutable rows carry today's values: a backfill of an append-only field must
depend only on facts that do not change afterwards.

Steps applied by the 0.1.0 preview recorded no row-sequence boundary, only
the clock they ran at; for them a mutable row is in the view when it was
created at or before that time. A row created at the very instant of such a
step (possible under the virtual clock) is then counted as existing at it.
Steps applied from 0.1.0 on use the boundary and have no such tie. A field of an append-only entity
cannot change type, and cannot be dropped once an earlier backfill may read it.

## Code changes

The spec hash covers declarations, descriptions, revisions and parameters,
not the bodies of invariants and timers (their source text differs between
toolchains). Instead put policy numbers in `parameters` and list them in
`uses`, and raise a rule's or timer's `revision` when its code changes
meaning. `ontic snapshot` records a fingerprint of each body (its parsed
structure, and transitively every function in the spec's `helpers` registry
it calls); `ontic lint` fails when a fingerprint changed while the revision
and description did not. Fingerprints compare only under the toolchain that
recorded them. A change the fingerprints cannot see (an unregistered helper,
a library, data read at run time) is the author's to mark; gate 2 checks the
data against the new rules either way.

## Adopting unstamped data

A database written before it carried an Ontic stamp is refused unless the
engine is given an `adopt` adapter that recognises it from the meta table,
and its tables enforce what a fresh install of the identified version does
(compared in a scratch schema inside the transaction: the role needs CREATE
on the database). Nothing is stamped otherwise; `forget` runs only once the
data is adopted and may not name Ontic's own keys.

```ts
const adopt: UnstampedAdapter = {
  identify: (meta) => (meta.get("schema_hash") === "abc123" ? 1 : undefined),
  forget: ["schema_hash"]
}
```
