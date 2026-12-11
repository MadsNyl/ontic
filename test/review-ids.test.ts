/**
 * Pre-publish review, Blocker 3: a duplicate id from `newId` must never
 * replace an existing row (in memory, in the engine, in a migration), and a
 * database without a stored id sequence continues after the ids it holds.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { buildSeed, builders, entity, execute, f, makeEngine, type Ontology, System } from "./lib.ts"
import { DbLive, installShop, N, rowsOf, shop, shopEntities } from "./support.ts"

const { action } = builders<typeof shopEntities>()
const make = action({ entity: "Thing", creates: true, by: [], description: "make a thing", input: { label: f.text() } })
const makeTwo = action({
  entity: "Thing", creates: true, by: [], description: "make two things",
  effect: ({ world }) => {
    world.create("Thing", { label: "one" })
    return world.create("Thing", { label: "two" })
  }
})
const spec: Ontology = shop(1, shopEntities, { actions: { make, makeTwo } })

describe("duplicate ids (review B3)", () => {
  it("a newId that repeats itself within an action crashes the action instead of replacing the first row", () => {
    const { store } = buildSeed(spec, spec.seeds["start"]!)
    const r = execute(spec, store, { action: "makeTwo", actor: System, now: 2_000_000 }, { newId: () => "same" })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.violations[0]!.message).toMatch(/Thing id same is already taken/)
  })

  it("a newId that returns an existing row's id is refused; the stored row is unchanged", () => {
    const { store, names } = buildSeed(spec, spec.seeds["start"]!)
    const r = execute(spec, store, { action: "make", actor: System, input: { label: "new" }, now: 2_000_000 }, { newId: () => names["thing"]! })
    expect(r.ok).toBe(false)
    expect(store.tables.get("Thing")!.get(names["thing"]!)!["label"]).toBe("first")
  })

  it("a newId that returns an empty or non-string id is refused", () => {
    const { store } = buildSeed(spec, spec.seeds["start"]!)
    expect(execute(spec, store, { action: "make", actor: System, input: { label: "x" }, now: 2_000_000 }, { newId: () => "" }).ok).toBe(false)
    expect(execute(spec, store, { action: "make", actor: System, input: { label: "x" }, now: 2_000_000 }, { newId: () => 42 as never }).ok).toBe(false)
  })

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a database without a stored sequence continues after the ids it holds (default ids)", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installShop(spec)
        // As adopted data, or data written by an older tool, may be: no `seq` in the meta table.
        yield* sql.unsafe(`DELETE FROM ${N.meta} WHERE key = 'seq'`)
        const engine = yield* makeEngine(spec, { clock: "virtual" })
        const r = yield* engine.run({ action: "make", actor: System, input: { label: "new" } })
        expect(r.outcome.ok).toBe(true)
        const things = yield* rowsOf("thing")
        expect(things.map((t) => t["label"]).sort()).toEqual(["first", "new"])
      }))
  })
})
