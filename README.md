# Ontic

Ontic is a TypeScript DSL for writing an application's domain as an ontology, on [Effect](https://effect.website).
A spec climbs a ladder of layers: glossary, taxonomy, relations, constraints, invariants, behaviour and scenarios. Each layer may only use what the layers below it define.
The same spec is linted, played as acceptance scenarios, model checked, exported to SKOS, OWL, SHACL and Mermaid, and run by a pure interpreter that refuses any action breaking a rule.
An experimental Postgres engine runs the spec on a database, with the generated schema enforcing the rules a second time, and migrates stored data when the spec changes.
Fields are Effect Schemas, refusals are typed errors, and running is an Effect.

## The ladder

| Layer | Standard it mirrors | What you write | Enforced by |
|---|---|---|---|
| 1 Glossary | controlled vocabulary | terms, definitions, labels, synonyms | lint: every name above is a term |
| 2 Taxonomy | SKOS broader/narrower | `narrower: broader` | lint: every entity and role placed; `kind` values classified |
| 3 Relations | RDFS domain/range | entities, fields (`f.*`, Effect Schemas), states | shape check, Schema decode, foreign keys, CHECK |
| 4 Constraints | OWL functional, disjoint, oneOf | `unique`, `noOverlap`, `disjoint`, `ordered` | ledger before commit; deferred EXCLUDE, CHECK |
| 5 Invariants | SHACL (closed world) | rules over the whole world | ledger before commit; the model checker |
| 6 Behaviour | statecharts | roles, actions, guards, effects, timers, services | the interpreter |
| 7 Scenarios | acceptance tests | seeds and stories | the scenario runner; coverage lint |

## Install

```sh
pnpm add ontic effect@4.2.1
pnpm add @effect/sql-pglite@4.2.1 @electric-sql/pglite@0.5.17   # for ontic/postgres on PGlite
pnpm add @effect/sql-pg@4.2.1                                   # or on Postgres
```

These are the versions Ontic is tested with (`effect` is a peer dependency,
`~4.2.1`; the drivers are optional peers, loaded only when used).

Node 22.18 or later. Ontic ships compiled ESM with type declarations.

## Quickstart

A spec: tasks that someone other than their owner approves (`tasks.ts`).

```ts
import { builders, defineOntology, entity, f } from "ontic"

const entities = { Task: entity({ fields: { title: f.text(), owner: f.text() }, states: ["Draft", "Submitted", "Approved"], initial: "Draft", final: ["Approved"] }) }
const { action, guard } = builders<typeof entities>()
const term = (kind: "entity" | "state" | "role" | "action", definition: string) => ({ kind, definition })

export const tasks = defineOntology({
  name: "Tasks", namespace: "https://example.org/tasks#", version: 1,
  glossary: { Task: term("entity", "Work someone must approve."), Draft: term("state", "Being written."), Submitted: term("state", "Waiting for approval."), Approved: term("state", "Done."), Writer: term("role", "Writes tasks."), Approver: term("role", "Approves tasks."), write: term("action", "Write a task."), submit: term("action", "Ask for approval."), approve: term("action", "Approve a task.") },
  taxonomy: { Task: "Thing", Writer: "Thing", Approver: "Thing" },
  entities,
  roles: { Writer: { description: "Writes tasks" }, Approver: { description: "Approves tasks" } },
  constraints: [{ kind: "unique", name: "uniqueTitles", entity: "Task", fields: ["title"], message: "Titles are unique" }],
  invariants: [],
  actions: {
    write: action({ entity: "Task", creates: true, by: ["Writer"], description: "Write a task", input: { title: f.text(), owner: f.text() } }),
    submit: action({ entity: "Task", from: ["Draft"], to: "Submitted", by: ["Writer"], description: "Ask for approval" }),
    approve: action({ entity: "Task", from: ["Submitted"], to: "Approved", by: ["Approver"], description: "Approve", guards: [guard("notOwn", ({ actor, target }) => target.owner !== actor.id || "Nobody approves their own task")] })
  },
  timers: {}, seeds: {}, scenarios: []
})
```

Run it in memory, with no database: the interpreter is pure, `Interpreter`
is its Effect API, and a refusal is a typed error.

```ts
import { Effect } from "effect"
import { emptyStore, Interpreter, lint } from "ontic"
import { tasks } from "./tasks.ts"

console.log(lint(tasks).filter((x) => x.severity === "error")) // []

const program = Effect.gen(function*() {
  const written = yield* Interpreter.execute(tasks, emptyStore(tasks), { action: "write", actor: { role: "Writer" }, input: { title: "Ship 0.1.0", owner: "ann" } })
  const submitted = yield* Interpreter.execute(tasks, written.store, { action: "submit", actor: { role: "Writer" }, target: written.subject })
  const own = yield* Effect.flip(Interpreter.execute(tasks, submitted.store, { action: "approve", actor: { role: "Approver", id: "ann" }, target: written.subject }))
  console.log(own._tag, own._tag === "Refused" ? own.violations[0]!.message : "") // Refused Nobody approves their own task
})
await Effect.runPromise(program.pipe(Interpreter.at(Date.UTC(2027, 0, 4))))
```

Run it on a database: the engine keeps the world in Postgres (here PGlite,
in memory), with the generated schema enforcing the rules a second time.

```ts
import { Effect } from "effect"
import { makeEngine, pgliteLayer } from "ontic/postgres"
import { tasks } from "./tasks.ts"

const program = Effect.gen(function*() {
  const engine = yield* makeEngine(tasks) // creates the schema in an empty database
  const { outcome } = yield* engine.run({ action: "write", actor: { role: "Writer" }, input: { title: "Ship 0.1.0", owner: "ann" } })
  const task = outcome.ok ? outcome.subject! : ""
  yield* engine.run({ action: "submit", actor: { role: "Writer" }, target: task })
  const own = yield* engine.run({ action: "approve", actor: { role: "Approver", id: "ann" }, target: task })
  console.log(own.outcome.ok ? "approved" : own.outcome.violations[0]!.message) // Nobody approves their own task
})
await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(pgliteLayer())))
```

A full example with every layer, a v1 → v2 migration and the CLI is in [`examples/library`](https://github.com/MadsNyl/ontic/tree/v0.1.0/examples/library).

## Status

| Part | Import | Status |
|---|---|---|
| The DSL, Schemas, builders, typed refusals, the interpreter and its Effect API, lint, scenarios, model checker, test generation and selection, exports, `describe`, version snapshots and hashes | `ontic` | stable |
| Code fingerprints of rules and timers (acorn) | `ontic/fingerprints` | stable |
| Postgres DDL and the names Ontic owns in a database | `ontic/sql` | stable |
| Migrations: declarations, diff, lint, in-memory migration, upcasting, structural SQL | `ontic/migrations` | experimental |
| The engine on Effect `SqlClient`: load, run, advance in a locked transaction; startup policy; migrator and dry run | `ontic/postgres` | experimental: upgrade one version at a time in production |
| Outbox: `emit`, the outbox table, at-least-once semantics, decoding by version | `ontic`, `ontic/postgres` | stable (core) |
| The outbox delivery worker | `ontic/postgres/unstable` | not public API; may change in any release |
| CLI: `ontic lint`, `scenarios`, `explore`, `walk`, `diff`, `snapshot`, `dump`, `migrate` | `ontic` binary, `ontic/cli` | experimental |
| HTTP API generation, an agent toolkit (actions as `effect/ai` tools), UI bindings | | not yet: they live in [Rally](https://github.com/MadsNyl/rally) and are on the roadmap |

Semantic versioning applies to the stable parts. Experimental parts may change in a minor release.

## Planned for 0.2

- List and JSON fields, with length rules.
- Roles conditioned on the target row ("the author of this recipe").
- Read rules ("guests see only published recipes").
- Idempotent actions: a repeated request is a no-op instead of a refusal.
- Prefixed entity tables, so applications can share a schema without their table names colliding.
- From Rally: HTTP API generation, an agent toolkit (actions as `effect/ai` tools), UI bindings.

## Documentation

- [Concepts](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/concepts.md): the layers, one by one.
- [Adopting Ontic in an existing app](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/adopting.md): the spec's rules over your own tables, before your own writes.
- [Semantics](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/semantics.md): how an action runs, the two gates, timers, the outbox.
- [Effect integration](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/effect.md): Schemas, typed refusals, the `Interpreter` API, the engine as a service, clocks.
- [Postgres engine and CLI](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/postgres.md): startup policy, storage names, the clock contract, `ontic.config.ts`.
- [Migrations](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/migrations.md): the workflow and what a migration does (experimental).
- [Limits](https://github.com/MadsNyl/ontic/blob/v0.1.0/docs/limits.md): the whole world in memory, one lock per database, the supported toolchain.
- [Changelog](https://github.com/MadsNyl/ontic/blob/v0.1.0/CHANGELOG.md) · [Contributing](https://github.com/MadsNyl/ontic/blob/v0.1.0/CONTRIBUTING.md)

## Credits

Ontic was extracted from [Rally](https://github.com/MadsNyl/rally), an ontology-first booking platform and the large case study for this library. The ladder of layers follows Frank Coyle's AI Engineer talk [*Why Agentic Systems Need Ontologies*](https://ai.engineer/talks/Sir59K8ZDPU-ontologies-for-agentic-systems).

## License

MIT © Mads Nylund
