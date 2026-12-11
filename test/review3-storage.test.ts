/**
 * Second confirming review, item 1: the storage upgrade modifies or drops an
 * object only when its whole definition (pg_get_indexdef, and for a
 * constraint its type, pg_get_constraintdef, deferrable and initially
 * deferred) is exactly what Ontic generates for the rule (the preview's
 * generator for legacy objects, the current one for current objects), or
 * when it carries Ontic's marker. Anything else with a conflicting name
 * refuses the upgrade, naming it, and is kept.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { ddl, entity, f, makeEngine, names, type Ontology, schemaOf, snapshot } from "./lib.ts"
import { DbLive, expectCatalogParity, N, resetSchema } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const spec: Ontology = {
  name: "Coll", namespace: "urn:coll:", version: 1, glossary: {}, taxonomy: {}, roles: {}, invariants: [], actions: {}, timers: {}, scenarios: [], seeds: {},
  entities: { Thing: entity({ fields: { a: f.text().opt(), b: f.text() }, states: ["On", "Off"], initial: "On" }) },
  constraints: [{ kind: "unique", name: "foo", entity: "Thing", fields: ["a"], whenStates: ["On"], message: "" }]
}
const rule = schemaOf(spec, names()).constraints.find((c) => c.index)!
const objects = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql.unsafe<{ name: string }>(`SELECT i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid WHERE t.relname = 'thing' AND NOT x.indisprimary ORDER BY 1`).unprepared
).pipe(Effect.map((r) => r.map((x) => x.name)))
/** Fresh tables without the rule's constraint, then `statements`, stamped at v1. */
const install = (...statements: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* resetSchema
    for (const s of ddl(spec).statements) yield* sql.unsafe(s)
    yield* sql.unsafe(`ALTER TABLE thing DROP CONSTRAINT "${rule.name}"`)
    for (const s of statements) yield* sql.unsafe(s)
    for (const [k, v] of [["spec_version", "1"], ["spec_hash", snapshot(spec).hash], ["now", "0"], ["seq", "0"]]) yield* sql.unsafe(`INSERT INTO ${N.meta} VALUES ($1, $2)`, [k!, v!])
  })

describe("the storage upgrade only touches what Ontic generated (review 3, item 1)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("the preview's index for the rule is replaced", () =>
      Effect.gen(function*() {
        yield* install(`CREATE UNIQUE INDEX foo ON thing ("a") WHERE state IN ('On')`)
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toBe("succeeded")
        const { migrated, fresh } = yield* expectCatalogParity(spec)
        expect(migrated).toEqual(fresh)
      }))

    it.effect("an index with the legacy name and columns but NULLS NOT DISTINCT is kept, and the upgrade refuses naming it", () =>
      Effect.gen(function*() {
        yield* install(`CREATE UNIQUE INDEX foo ON thing ("a") NULLS NOT DISTINCT WHERE state IN ('On')`)
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toMatch(/\bfoo\b.*not Ontic's/)
        expect(yield* objects).toEqual(["foo"])
      }))

    it.effect("an index with the legacy name and another definition is kept, and the upgrade refuses", () =>
      Effect.gen(function*() {
        yield* install(`CREATE INDEX foo ON thing (b)`)
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toMatch(/\bfoo\b.*not Ontic's/)
        expect(yield* objects).toEqual(["foo"])
      }))

    it.effect("an unmarked constraint with the current name but another type or deferral is kept, and the upgrade refuses", () =>
      Effect.gen(function*() {
        yield* install(`ALTER TABLE thing ADD CONSTRAINT ontic_foo UNIQUE (a) DEFERRABLE INITIALLY IMMEDIATE`)
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toMatch(/ontic_foo.*not Ontic's/)
        expect(yield* objects).toEqual(["ontic_foo"])
        yield* install(rule.create.replace(" INITIALLY DEFERRED", " INITIALLY IMMEDIATE"))
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toMatch(/ontic_foo.*not Ontic's/)
      }))

    it.effect("an unmarked constraint exactly as Ontic generates it is marked, after checking it against fresh DDL", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* install(rule.create)
        expect(failure(yield* Effect.exit(makeEngine(spec, { clock: "virtual" })))).toBe("succeeded")
        const mark = yield* sql.unsafe<{ c: string | null }>(`SELECT obj_description(k.oid, 'pg_constraint') AS c FROM pg_constraint k WHERE k.conname = 'ontic_foo'`).unprepared
        expect(mark[0]?.c).toBe(names().ruleMark)
      }))
  })
})
