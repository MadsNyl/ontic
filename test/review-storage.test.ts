/**
 * Pre-publish review, High 7: two applications share a schema when their
 * storage prefixes differ. Schema-wide names (the indexes behind unique and
 * no-overlap rules) carry the prefix; the default lock key uses the whole
 * hash; a database remembers its lock key and refuses an engine or a
 * migration configured with another; databases made with unprefixed names
 * are brought to the prefixed ones.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { applyMigration, entity, f, lockKeyOf, makeEngine, names, type Ontology, schemaOf, snake } from "./lib.ts"
import { DbLive, expectCatalogParity, installV1, library, libraryHistory, resetSchema, v1 } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const app = (table: string): Ontology => ({
  name: `App ${table}`, namespace: `urn:${table}:`, version: 1, glossary: {}, taxonomy: {}, roles: {},
  entities: { [table]: entity({ fields: { label: f.text() }, states: ["On", "Off"], initial: "On" }) },
  constraints: [{ kind: "unique", name: "uniqueLabel", entity: table, fields: ["label"], whenStates: ["On"], message: "labels are unique" }],
  invariants: [], actions: {}, timers: {}, scenarios: [], seeds: {}
})

describe("storage prefix isolation (review H7)", () => {
  it("the default lock key uses the whole content hash, not 28 bits", () => {
    const keys = Array.from({ length: 64 }, (_, i) => lockKeyOf(`app${i}`))
    expect(keys.every(Number.isSafeInteger)).toBe(true)
    expect(Math.max(...keys)).toBeGreaterThan(2 ** 40)
  })

  it("index-backed rule names carry the prefix", () => {
    const s = schemaOf(app("Widget"), names({ prefix: "shop" }))
    expect(s.constraints.filter((c) => c.index).map((c) => c.name)).toEqual(["shop_unique_label"])
  })

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("two applications with different prefixes and a rule of the same name share one schema", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* makeEngine(app("Widget"), { storage: { prefix: "widgets" }, clock: "virtual" })
        const second = yield* Effect.exit(makeEngine(app("Gadget"), { storage: { prefix: "gadgets" }, clock: "virtual" }))
        expect(failure(second)).toBe("succeeded")
      }))

    it.effect("a database refuses an engine whose lock key differs from the one it was created with", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual", storage: { prefix: "lib", lockKey: 1 } })
        const other = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", storage: { prefix: "lib", lockKey: 2 } }))
        expect(failure(other)).toMatch(/lock key/)
        const again = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", storage: { prefix: "lib", lockKey: 1 } }))
        expect(failure(again)).toBe("succeeded")
      }))

    it.effect("a migration configured with another lock key is refused", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* installV1()
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`INSERT INTO ontic_meta (key, value) VALUES ('lock_key', '7')`)
        const applied = yield* Effect.exit(applyMigration(library, libraryHistory))
        expect(failure(applied)).toMatch(/lock key/)
      }))

    it.effect("a database made with unprefixed index names is brought to the prefixed ones (catalog parity)", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1()
        // As the 0.1.0 previews made them: named by the rule alone, unique rules as unique indexes,
        // no-overlap rules as exclusion constraints checked immediately.
        for (const rule of v1.constraints) {
          if (rule.kind !== "unique" && rule.kind !== "noOverlap") continue
          const c = schemaOf(v1).constraints.find((x) => x.name === names().indexName(snake(rule.name)))!
          const legacy = snake(rule.name)
          yield* sql.unsafe(`ALTER TABLE "${c.table}" DROP CONSTRAINT "${c.name}"`)
          if (rule.kind === "unique") {
            const where = rule.whenStates ? ` WHERE state IN (${rule.whenStates.map((x) => `'${x}'`).join(", ")})` : ""
            yield* sql.unsafe(`CREATE UNIQUE INDEX ${legacy} ON ${c.table} (${rule.fields.map((f) => `"${f}"`).join(", ")})${where}`)
          } else yield* sql.unsafe(c.create.replace(`"${c.name}"`, legacy).replace(" DEFERRABLE INITIALLY DEFERRED", ""))
        }
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual" })
        const { migrated, fresh } = yield* expectCatalogParity(library)
        expect(migrated).toEqual(fresh)
      }))
  })
})
