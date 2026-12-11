/**
 * QA round 5 (F126): a migrated database has the catalog a fresh install of
 * the target version has (constraints bound to the right tables, by object
 * identity, not only by name and text). Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { entity, f, makeEngine, migration, type Ontology, type Seed } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { DbLive, expectCatalogParity, historyOf, installShop, installV1, library, libraryHistory, metaOf, shop, v1World } from "./support.ts"

const parity = (o: Ontology) =>
  Effect.gen(function*() {
    const { migrated, fresh } = yield* expectCatalogParity(o)
    expect(migrated).toEqual(fresh)
  })

describe("QA round 5: catalog parity with a fresh install (F126)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("library v1 → v2", () =>
      Effect.gen(function*() {
        yield* installV1(v1World())
        yield* makeEngine(library, { clock: "virtual", history: libraryHistory })
        expect((yield* metaOf).get("spec_version")).toBe("2")
        yield* parity(library)
      }))

    const seed: Seed = {
      description: "",
      now: 1_000_000,
      build: (w) => {
        const a = w.create("A", { x: 1 }).id
        w.create("B", { y: "one" })
        return { a, c: w.create("C", { a }).id }
      }
    }
    const v1 = shop(1, { A: entity({ fields: { x: f.int({ min: 0 }) } }), B: entity({ fields: { y: f.text() } }), C: entity({ fields: { a: f.ref("A") } }) }, { seeds: { start: seed } })

    it.effect("A ↔ B: a third table's reference follows the rows it points at", () =>
      Effect.gen(function*() {
        // C pointed at the A rows; after the swap those rows are B's, so v2 says C → B.
        const v2 = shop(2, { A: entity({ fields: { y: f.text() } }), B: entity({ fields: { x: f.int({ min: 0 }) } }), C: entity({ fields: { a: f.ref("B") } }) }, { seeds: { start: seed } })
        yield* installShop(v1)
        yield* makeEngine(v2, { clock: "virtual", seed: "start", history: historyOf([v1, v2], [migration({ from: 1, to: 2, description: "swap", renameEntities: { A: "B", B: "A" } })]) })
        yield* parity(v2)
      }))

    it.effect("A ↔ B: a reference that keeps its target's name points at the new table of that name", () =>
      Effect.gen(function*() {
        // C keeps saying → A: after the swap that is the other table, so its values are mapped to it.
        const v2 = shop(2, { A: entity({ fields: { y: f.text() } }), B: entity({ fields: { x: f.int({ min: 0 }) } }), C: entity({ fields: { a: f.ref("A") } }) }, { seeds: { start: seed } })
        const m = migration({ from: 1, to: 2, description: "swap; C follows the name", renameEntities: { A: "B", B: "A" }, backfill: { C: { a: (_c, w) => (w.all("A") as ReadonlyArray<{ id: string }>)[0]!.id } } })
        yield* installShop(v1)
        const engine = yield* makeEngine(v2, { clock: "virtual", seed: "start", history: historyOf([v1, v2], [m]) })
        yield* parity(v2)
        const { store } = yield* engine.snapshot
        const c = [...store.tables.get("C")!.values()][0]!
        expect(store.tables.get("A")!.has(c["a"] as string)).toBe(true)
      }))

    it.effect("A renamed to B, then a new A: the primary key took its table's new name, so the new table can be made", () =>
      Effect.gen(function*() {
        const one: Seed = { description: "", now: 1_000_000, build: (w) => ({ a: w.create("A", { x: 1 }).id }) }
        const s1 = shop(1, { A: entity({ fields: { x: f.int() } }) }, { seeds: { start: one } })
        const s2 = shop(2, { B: entity({ fields: { x: f.int() } }) }, { seeds: { start: one } })
        const s3 = shop(3, { B: entity({ fields: { x: f.int() } }), A: entity({ fields: { z: f.text().opt() } }) }, { seeds: { start: one } })
        const h = historyOf([s1, s2, s3], [migration({ from: 1, to: 2, description: "A is B", renameEntities: { A: "B" } }), migration({ from: 2, to: 3, description: "a new A" })])
        yield* installShop(s1)
        yield* makeEngine(s2, { clock: "virtual", seed: "start", history: h })
        yield* parity(s2)
        yield* makeEngine(s3, { clock: "virtual", seed: "start", history: h })
        yield* parity(s3)
      }))
  })
})
