/**
 * QA round 2 (F99): structural SQL that must work for every valid target, both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { entity, f, migration, type Ontology, type Seed, makeEngine, planMigration } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { DbLive, historyOf, installShop, rowsOf, shop } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const log = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int() }, states: ["A", "B"], initial: "A" })
const sized: Seed = {
  description: "Two things, sizes 1 and 2",
  now: 1_000_000,
  build: (w) => ({ a: w.create("Thing", { label: "a", size: 1 }).id, b: w.create("Thing", { label: "b", size: 2 }).id })
}
const things = (rows: ReadonlyArray<Record<string, unknown>>, key: string) => rows.map((r) => r[key])

describe("structural SQL review regressions", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("F99a: a required int with a default becomes a bool with a default", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: entity({ fields: { label: f.text(), flag: f.int().default(42) } }), Log: log })
        const s2 = shop(2, { Thing: entity({ fields: { label: f.text(), flag: f.bool().default(true) } }), Log: log })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "flags", backfill: { Thing: { flag: (t) => t["flag"] === 42 } } })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t["flag"])).toEqual([true])
      }))

    it.effect("F99b: two rows swap values under an unchanged unique index", () =>
      Effect.gen(function*() {
        const constraints = [{ kind: "unique" as const, name: "oneSize", entity: "Thing", fields: ["size"], message: "sizes are unique" }]
        const s1 = shop(1, undefined, { constraints, seeds: { start: sized } })
        const s2 = shop(2, undefined, { constraints, seeds: { start: sized } })
        yield* installShop(s1)
        yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "swap", backfill: { Thing: { size: (t) => (t["size"] === 1 ? 2 : 1) } } })]))
        expect(things(yield* rowsOf("thing"), "size")).toEqual([2, 1])
      }))

    it.effect("F99c: an append-only field added as required and later made optional accepts new rows without it", () =>
      Effect.gen(function*() {
        const logWith = (extra: ReturnType<typeof f.text>) => entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), extra }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1)
        const s2 = shop(2, { Thing: shop(1).entities["Thing"]!, Log: logWith(f.text()) })
        const s3 = shop(3, { Thing: shop(1).entities["Thing"]!, Log: logWith(f.text().opt() as never) })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "extras", backfill: { Log: { extra: () => "x" } } }),
          migration({ from: 2, to: 3, description: "extras optional" })
        ])
        yield* installShop(s1)
        yield* start(s2, h)
        const engine = yield* start(s3, h)
        // A v3 row without the now optional field: written as the engine writes it.
        const store = (yield* engine.snapshot).store
        const thingId = [...store.tables.get("Thing")!.keys()][0]!
        const client = yield* SqlClient.SqlClient
        yield* client.unsafe(`INSERT INTO log (id, created_at, state, state_entered_at, thing, code) VALUES ('log-new', now(), 'A', now(), $1, 1)`, [thingId])
        expect((yield* rowsOf("log")).length).toBe(2)
      }))

    it.effect("F99d: a rename chain (size → label, label → caption) applies", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: entity({ fields: { label: f.text(), size: f.text().opt() } }), Log: log })
        const s2 = shop(2, { Thing: entity({ fields: { caption: f.text(), label: f.text().opt() } }), Log: log })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "names move", rename: { Thing: { size: "label", label: "caption" } } })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t["caption"])).toEqual(["first"])
      }))
  })
})

describe("dry-run counts (F103)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("the dry run counts the rows the data step will write: none for a rename, all for a converted column", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: entity({ fields: { label: f.text(), size: f.int().opt() } }), Log: log })
        const renamed = shop(2, { Thing: entity({ fields: { title: f.text(), size: f.int().opt() } }), Log: log })
        const converted = shop(2, { Thing: entity({ fields: { label: f.text(), size: f.time().opt() } }), Log: log })
        yield* installShop(s1)
        const a = yield* planMigration(renamed, historyOf([s1, renamed], [migration({ from: 1, to: 2, description: "titles", rename: { Thing: { label: "title" } } })]))
        expect(a.report.rewritten["Thing"] ?? 0).toBe(0)
        const b = yield* planMigration(converted, historyOf([s1, converted], [migration({ from: 1, to: 2, description: "times", backfill: { Thing: { size: (t) => t["size"] } } })]))
        expect(b.report.rewritten["Thing"]).toBe(1)
      }))
  })
})
