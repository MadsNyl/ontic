/**
 * Pre-publish review, Medium 12 and High 10: the order rows were created in
 * is persisted, independent of their ids, so a reloaded world iterates as
 * the interpreter did; and a historical view used to upcast an append-only
 * row holds exactly the mutable rows that existed when its step ran, even
 * when a row is created at the same instant right after the migration.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { builders, entity, f, makeEngine, migration, type Ontology, snapshot, System } from "./lib.ts"
import { DbLive, expectCatalogParity, installShop, installV1, library, libraryHistory, resetSchema, shop, shopEntities } from "./support.ts"

describe("creation order (review M12)", () => {
  const entities = { Item: entity({ fields: { label: f.text() } }) }
  const { action } = builders<typeof entities>()
  const spec: Ontology = {
    name: "Items", namespace: "urn:items:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [], seeds: {},
    actions: { add: action({ entity: "Item", creates: true, by: [], description: "", input: { label: f.text() } }) }
  }
  // Ids that sort against creation order, all made at the same instant (virtual clock).
  let next = 1000
  const newId = () => `item-${String.fromCharCode(122 - (1000 - next--) % 26)}`

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a reloaded world lists rows in the order they were created, whatever their ids", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const engine = yield* makeEngine(spec, { clock: "virtual", newId })
        for (const label of ["first", "second", "third", "fourth"]) yield* engine.run({ action: "add", actor: System, input: { label } })
        const { store } = yield* engine.snapshot
        expect([...store.tables.get("Item")!.values()].map((r) => r["label"])).toEqual(["first", "second", "third", "fourth"])
      }))
  })
})

describe("historical views by creation sequence (review H10)", () => {
  const { action } = builders<typeof shopEntities>()
  const make = action({ entity: "Thing", creates: true, by: [], description: "", input: { label: f.text() } })
  const v1 = shop(1, shopEntities, { actions: { make } })
  const counted = { ...shopEntities, Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), things: f.int() }, states: ["A", "B"], initial: "A" }) }
  const v2 = shop(2, counted, { actions: { make } })
  // A historical backfill that reads mutable rows: how many things there were when v2 arrived.
  const v1to2 = migration({ from: 1, to: 2, description: "logs count things", backfill: { Log: { things: (_row, w) => w.all("Thing").length } } })
  const history = { snapshots: [snapshot(v1), snapshot(v2)], migrations: [v1to2] }

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a thing made at the migration's instant, after it, is not in the view the old log is upcast with", () =>
      Effect.gen(function*() {
        yield* installShop(v1)
        const engine = yield* makeEngine(v2, { clock: "virtual", history })
        // The virtual clock has not moved: the new thing is created at the very instant the migration ran.
        expect((yield* engine.run({ action: "make", actor: System, input: { label: "later" } })).outcome.ok).toBe(true)
        const { store } = yield* engine.snapshot
        const logs = [...store.tables.get("Log")!.values()]
        expect(logs.map((l) => l["things"])).toEqual([1])
      }))
  })
})

describe("tables made before rows were sequenced (review M12)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("get the column at startup, keep their rows first, and match a fresh install", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1()
        for (const table of ["member", "book", "copy", "loan", "hold", "fine"]) yield* sql.unsafe(`ALTER TABLE "${table}" DROP COLUMN created_seq`)
        const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual" })
        const { migrated, fresh } = yield* expectCatalogParity(library)
        expect(migrated).toEqual(fresh)
        const before = [...(yield* engine.snapshot).store.tables.get("Member")!.keys()]
        expect((yield* engine.run({ action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "dee@example.com" } })).outcome.ok).toBe(true)
        expect([...(yield* engine.snapshot).store.tables.get("Member")!.keys()].slice(0, before.length)).toEqual(before)
      }))
  })
})
