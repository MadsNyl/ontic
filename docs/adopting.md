# Adopting Ontic in an existing application

You do not have to hand your database to the Ontic engine to use a spec.
An application with its own tables, its own writes and its own HTTP API can
let the spec decide what is allowed: build a world from the rows an action
touches, ask the interpreter, and write only when it agrees. This is how the
first application that adopted Ontic (a recipe app, built on Effect with its
own repositories) uses it; the engine (`ontic/postgres`) can come later, or
never.

## 1. Write the spec over your existing model

Entities are your tables, fields your columns (`f.ref` for foreign keys),
states the lifecycle column you already have. Guards are the checks your
handlers make today; refusals (`refusal(...)`) the errors they return.
`ontic lint` and `ontic scenarios` work from the first day; `ontic lint` asks
for snapshots only once you configure migrations (or pass `--strict`).

## 2. Build a world from your rows

Load what the action reads (its target, the rows its input names, what its
guards and the rules that matter look at) and turn it into a world:

```ts
import { worldFromRows } from "ontic"

const store = worldFromRows(spec, {
  Recipe: [recipeRow],                 // { id, createdAt, state, stateEnteredAt?, ...fields }
  Member: [authorRow, editorRow]
}, { seq: lastIssuedId })
```

Times may be `Date`s or epoch milliseconds; `null` columns are absent;
`stateEnteredAt` defaults to `createdAt`. Every entity of the spec gets a
table, empty when you load none of it. The id counter is set above every
numeric id suffix (and `seq`), so ids the interpreter makes never repeat
one; pass your own `newId` when your ids are UUIDs.

## 3. Ask before you write

```ts
import { execute, explain } from "ontic"

const why = explain(spec, store, { action: "publish", actor, target: recipe.id, now })
if (!why.allowed) return yield* Effect.fail(toHttpError(why.violations))

const outcome = execute(spec, store, { action: "publish", actor, target: recipe.id, now }, { complete: ["Member"] })
if (!outcome.ok) return yield* Effect.fail(toHttpError(outcome.violations))
yield* repository.save(outcome.changes)   // your own write, from the change log
```

`explain` (and `precheck`) runs the role, state, input and guard checks:
the first gate, which only needs the rows the action reads. `execute`
also runs the effect and the ledger (layers 3–5), and returns the changes to
write. Through Effect, `Interpreter.execute` fails with `Refused`,
`LedgerViolation` or `ActionCrashed`.

## 4. Map refusals to your API's errors

A refused action carries violations with `layer`, `rule` and, for a typed
refusal, `tag` and `data`. Match the interpreter's own rules with
`BuiltInRule` (`BuiltInRule.by`, `BuiltInRule.state(entity, state)`, …; the
full list is in [Semantics](semantics.md#rule-names)) and typed refusals by
class:

```ts
if (Refused.is(StaleRevision)(error)) {
  const stale = Option.getOrThrow(error.as(StaleRevision))   // typed fields, message
  return new HttpConflict({ revision: stale.current })
}
const first = error.refusal ?? error.violations[0]           // one type for both
```

Build refusals with branded ids through `Id.make("Recipe", row.id)`.

## 5. Rules on a partly loaded world

The ledger normally judges the whole world. A world built from a few rows
is not the whole world: a reference to a row you did not load looks like a
dangling reference, a unique rule cannot see the rows you left out, and an
invariant over all members sees only the members you loaded.

Say which entities are completely loaded with `complete`. The ledger then
checks what that world can decide and reports the rest:

| Rule | Checked when |
|---|---|
| a row's own fields (kinds, ranges, enum values, states), `ordered` | always |
| a reference's target exists | the target entity is complete |
| `unique` | its entity is complete |
| `noOverlap` | its entity, and every entity its key passes through, are complete |
| `disjoint` | always: a violation it proves is reported; a row whose comparison an unloaded row prevents is reported as partially checked |
| an invariant | its `over` entity is complete; whatever else it reads must be loaded too |

A key that does not resolve (a missing reference, an empty field) never
makes two rows collide, in a partial world or a whole one.

`execute(..., { complete })` returns, on a successful outcome, the rules it
skipped (`outcome.skipped`) and the rules it could check only in part
(`outcome.partial`); `Interpreter.execute` returns both too, and
`checkLedger(spec, store, { complete })` checks a world without running an
action:

```ts
const { violations, skipped, partial } = checkLedger(spec, store, { complete: ["Member"] })
// skipped: [{ rule: "uniqueTitles", reason: "Recipe is not completely loaded" }, ...]
// partial: [{ rule: "guestIsNotOwner", reason: "Booking b1: Person p9 is not loaded" }]
```

`complete` is a promise about your world. An invariant over an entity is
checked for every loaded row of it, so for a rule about one row (a member's
loan limit) it is enough that each loaded row comes with everything the
rule reads for it (all of that member's loans). A `unique` or `noOverlap`
rule over a "complete" entity compares every loaded row with every other:
only name an entity complete when you loaded all of it, or when the rule
compares only within what you loaded.

What is skipped stays your database's job: the unique indexes and foreign
keys you already have, or the rules `ddl(spec)` would generate (`ontic/sql`).

## 6. Later: the engine

When you want Ontic to hold the data too, `ontic/postgres` runs the same
spec on Postgres: a world per transaction, the generated schema as a second
gate, timers, an outbox and migrations. A database that already holds your
data can be adopted with an `UnstampedAdapter` once its tables match a fresh
install of a version (see [Postgres](postgres.md) and
[Migrations](migrations.md)).
