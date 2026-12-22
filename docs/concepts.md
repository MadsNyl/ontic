# Concepts

An Ontic spec is one value, built with `defineOntology`, written in layers.
Each layer may only use what the layers below define; `lint(spec)` checks it.
The example in [`examples/library`](../examples/library) has one file per layer.

## 1. Glossary

Every word the system uses, defined once: entities, roles, states, actions,
attributes and plain concepts.

```ts
Member: { kind: "entity", definition: "A person registered to borrow.", labels: { en: "Member", da: "Låner" }, synonyms: ["patron"] }
```

`labels` are keyed by language tag (`en` is the preferred SKOS label).
`synonyms` are what people actually say; an agent or a search can map them.
`vocab` names a term in a standard vocabulary (`schema:Book`).

The lint fails when an entity, role, state or action above is not a term, or
is a term of another kind.

## 2. Taxonomy

`narrower: broader` pairs (SKOS `broader`), ending in `Thing`. Every entity
and role must be placed. When an entity has an enum field named `kind`, each
value must be a term narrower than the entity (`Print` or `PrintCopy` under
`Copy`).

## 3. Relations

Entities, their fields and their lifecycles.

```ts
Loan: entity({
  fields: { copy: f.ref("Copy"), member: f.ref("Member"), start: f.time(), dueAt: f.time(), returnedAt: f.time().opt() },
  states: ["Open", "Overdue", "Returned"], initial: "Open", final: ["Returned"]
})
```

Every field is an Effect Schema: `f.text()`, `f.int({ min, max })`,
`f.money()`, `f.time()` (epoch ms), `f.bool()`, `f.ref("Entity")`,
`f.enum([...])`, with `.opt()`, `.describe(doc)`, `.default(value)` and
`.tryWith(examples)`. Rows read from the world are branded (`Time`, `Money`,
`Id<"Copy">`); writes take the plain encoded values and the ledger checks them.
Every row also has `id`, `createdAt`, `state` and `stateEnteredAt`.

`appendOnly: true` makes an entity a ledger: rows are never changed. `title`
names the field shown as a row's name.

## 4. Constraints

Declarative rules over one entity, enforced by the interpreter's ledger and,
where SQL can say them, by the database:

| Kind | Meaning | In Postgres |
|---|---|---|
| `unique` | these fields are unique (optionally among rows in `whenStates`) | exclusion constraint with `=`, deferred to commit |
| `noOverlap` | rows sharing `key` do not overlap in time | `EXCLUDE USING gist` (single-field key), deferred to commit |
| `disjoint` | two reference paths never reach the same row | runtime only |
| `ordered` | `before < after` | CHECK |

## 5. Invariants

Rules over the whole world, as code: `holds(row, world)` returns `true` or a
sentence saying what is wrong. They are checked on every commit, by the model
checker, and on every migration (gate 2).

List the policy parameters a rule reads in `uses`, and raise its `revision`
when its code changes meaning (the code is not in the spec's hash; its
fingerprint is, see [Migrations](migrations.md)).

## 6. Behaviour

- **Roles** say who acts; a role with an `identity` entity is a row (a
  `Patron` is a `Member`). `System` runs timers and cascades.
- **Actions** act on one entity: `creates`, or `from` states `to` a state;
  `by` the roles allowed; `input` fields; `guards`; an `effect`.
- **Guards** return `true`, a sentence, or a typed refusal declared in
  `fails` (see [Effect integration](effect.md)).
- **Effects** change the world only through `world.create`, `world.update`,
  `world.run` (a cascade: another action, guards included) and `world.emit`
  (a message to a service). State changes on other rows must be declared in
  `writes`; emits in `emits`.
- **Timers** fire an action on a row that stays in a state until a time:
  `at(row, world)`. Ties are broken by `priority`, then name, then row id.
- **Services** declare the Schema of their messages; **parameters** are named
  policy values, part of the hash; **helpers** register the functions rules
  and timers call, so their code is fingerprinted too.

`builders<typeof entities>()` gives typed `action`, `guard`, `invariant` and
`timer` builders: guards, effects and rules see real row types.

## 7. Scenarios

Seeds build a starting world; scenarios are stories played step by step
against the interpreter, with time passing (`after`) and expected refusals
(`expect: { rejectedBy: "guardName" }`). `covers` lists the rules a scenario
exercises; the lint warns about constraints and invariants no scenario covers.
A rule no action can break (only setup data could) goes in the spec's
`uncovered`, with the reason (`uncovered: { uniqueKeys: "set up from
configuration" }`); the lint then accepts it, and warns again if a scenario
covers it after all.

## What reads a spec

| Function | Does |
|---|---|
| `lint(spec)` | the ladder lint |
| `runScenario(spec, scenario)` | play one story |
| `explore(spec, seed, { depth })`, `randomWalks(...)` | bounded model checker and seeded walks; counterexamples are shortest traces |
| `execute`, `advance`, `explain`, `available` | the pure interpreter |
| `Interpreter.execute`, `Interpreter.advance`, `Interpreter.deliver` | the same as Effects |
| `worldFromRows`, `checkLedger` | a world from an application's own rows, and the rules a partly loaded world can decide ([adopting](adopting.md)) |
| `guidedPool`, `select`, `mutants`, `mutationMatrix`, `coverageReport` | test generation, selection and mutation analysis from a coverage model |
| `toTurtle`, `toShacl`, `toGlossaryMarkdown`, `toMermaid`, `worldToTurtle` | SKOS/OWL, SHACL, a glossary for people and coding agents, state diagrams, RDF instance data |
| `describe(spec)` | the spec as JSON for UIs and agents |
| `snapshot(spec)`, `specHash(spec)` | the database-relevant parts as data, and their hash |
| `ddl(spec)` (`ontic/sql`) | the Postgres schema |
