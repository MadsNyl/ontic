# Effect integration

The rule: **declarations stay inspectable data; Effect runs them.** The model
checker and the test generator replay hundreds of thousands of actions, and
the exporters read rules as data, so the core stays pure and synchronous.
Effect carries the values and everything at the edges. Ontic needs `effect`
4.2.x as a peer dependency.

## Fields are Schemas

`f.int({ min: 1, max: 60 })` is `Schema.Int` with range checks; `f.time()` and
`f.money()` are branded `Time` and `Money`; `f.ref("Copy")` decodes to
`Id<"Copy">`. What a field means is an annotation, read back by `fieldInfo`.
`rowSchema(name, entity)` and `inputSchema(action)` assemble the Schemas of a
row and of an action's input, for forms, APIs and agents.

## Typed refusals

```ts
export const LoanLimitReached = refusal("LoanLimitReached", { member: f.ref("Member").schema, limit: Schema.Int }, ({ limit }) => `The member already has ${limit} loans`)

guard("underLimit", ({ world, input }) => count(world, input.member) < 3 || new LoanLimitReached({ member: input.member, limit: 3 }), { usesInput: true, fails: [LoanLimitReached] })
```

A refusal is a Schema tagged error with its facts and a message. A violation
carries its `tag` and `data`; `refusalsOf(action)` lists the refusals an
action can fail with, so an API can declare them as typed errors. A guard that
returns a refusal it does not declare in `fails` is reported as a spec hole.

## The Interpreter API

```ts
import { Interpreter } from "ontic"

const result = yield* Interpreter.execute(spec, store, { action: "checkOut", actor, input })
// fails with Refused | LedgerViolation | ActionCrashed
```

- `Interpreter.execute(spec, store, request)` takes its time from `Clock`, so
  `TestClock` drives it in tests; `Interpreter.at(now)` pins the clock.
- `Interpreter.advance(spec, store, from)` fires timers up to `Clock` now.
- `Interpreter.deliver(spec, messages, handlers, serviceHistory)` decodes each
  message with its writer version's Schema and runs the handler Effect.

Nothing is committed by these: you keep or drop the returned store. Through
Effect each request costs about a fifth more than the pure `execute`, so
the checker uses the pure core and Effect stays at the boundary.

## The engine as a service

`ontic/postgres` is built on Effect's `SqlClient` and nothing else:

```ts
import { Engine, engineLayer, pgliteLayer, postgresLayer, withStorage } from "ontic/postgres"

const EngineLive = engineLayer(spec, { history, clock: "wall" }).pipe(Layer.provide(postgresLayer(url)))

const program = Effect.gen(function*() {
  const engine = yield* Engine
  const { outcome } = yield* engine.run({ action: "checkOut", actor: { role: "Librarian" }, input })
})
```

- `pgliteLayer({ dataDir })` and `postgresLayer(url)` load their drivers
  (`@effect/sql-pglite`, `@effect/sql-pg`, optional peer dependencies) only
  when built; a missing one fails the layer with `DriverMissing`, which names
  the packages to install. Any Postgres `SqlClient` layer works; PGlite needs the
  `btree_gist` extension (the exclusion constraints use it).
- Engine errors are one tagged error, `EngineError`; migration refusals are
  `MigrationError` with the plan's report.
- The engine's transactions are `SqlClient` transactions: an action run
  inside a caller's transaction commits or rolls back with it.
- `Storage` is a `Context.Reference` naming the tables and the lock (default
  prefix `ontic`); provide it with `withStorage({ prefix, lockKey })` or
  `storageLayer(...)`, or pass `storage` to the engine.

## Clocks

With `clock: "wall"` (the default) the engine's time is Effect's `Clock`,
never earlier than what it has stored. In tests, provide a `Clock` whose time
you set and whose `sleep` is the live one (`Clock.Clock.defaultValue().sleep`):
`TestClock` also freezes the timers a Postgres driver relies on, so it works
on PGlite but hangs on Postgres.
With `clock: "virtual"` the time is stored in the database and moves only
with `engine.advance`: for demos, time travel and tests that replay a story.
The timer contract of each is in [Postgres](postgres.md#clocks-and-timers).

## Delivery

`emit` and the outbox are core. The worker that delivers committed messages
(claims with leases, backoff, dead letters, `flush`, `replay`) is in
`ontic/postgres/unstable` and is not public API in 0.1.0:

```ts
import { deliveringEngineLayer, Delivery } from "ontic/postgres/unstable"
const Live = deliveringEngineLayer(spec, { deliver: (m) => notify(m) })
```

It runs in one fiber per engine, outside every transaction and the lock, and
is woken through `SqlClient.afterCommit` once the outermost transaction
commits.
