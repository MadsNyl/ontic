/**
 * Confirming review, item 7: ids never hold U+0000 (Postgres text cannot
 * store it), and one id with an unsafe numeric suffix does not make the
 * stored id sequence forget every other id.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { buildSeed, builders, execute, f, Id, makeEngine, type Ontology, System, worldFromRows } from "./lib.ts"
import { DbLive, installShop, N, shop, shopEntities } from "./support.ts"

const { action } = builders<typeof shopEntities>()
const spec: Ontology = shop(1, shopEntities, { actions: { make: action({ entity: "Thing", creates: true, by: [], description: "", input: { label: f.text() } }) } })

describe("ids (review 2, item 7)", () => {
  it("an id holding U+0000 is refused, by newId, worldFromRows and Id.make", () => {
    const { store } = buildSeed(spec, spec.seeds["start"]!)
    const r = execute(spec, store, { action: "make", actor: System, input: { label: "x" }, now: 2_000_000 }, { newId: () => "thing\u0000-9" })
    expect(r.ok).toBe(false)
    expect(() => worldFromRows(spec, { Thing: [{ id: "a\u0000b", createdAt: 0, label: "x" }] })).toThrow(/U\+0000/)
    expect(() => Id.make("Thing", "a\u0000b")).toThrow(/U\+0000/)
  })

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("one id with an unsafe numeric suffix leaves the others counted", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installShop(spec)
        yield* sql.unsafe(`DELETE FROM ${N.meta} WHERE key = 'seq'`)
        yield* sql.unsafe(`INSERT INTO thing (id, created_at, state, state_entered_at, label) VALUES ('thing-99999999999999999999', now(), '', now(), 'huge'), ('thing-7', now(), '', now(), 'seven')`)
        const engine = yield* makeEngine(spec, { clock: "virtual" })
        expect((yield* engine.snapshot).store.seq).toBe(7)
        const made = yield* engine.run({ action: "make", actor: System, input: { label: "new" } })
        expect(made.outcome.ok && made.outcome.subject).toBe("thing-8")
      }))
  })
})
