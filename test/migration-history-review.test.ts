/**
 * QA round 3 (F106): stored append-only rows are upcast through historical
 * backfills, which must see the world under their own version's names.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { entity, f, migration, type Ontology, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { DbLive, historyOf, installShop, shop, shopEntities } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const logs = (engine: { readonly snapshot: Effect.Effect<{ readonly store: { readonly tables: ReadonlyMap<string, ReadonlyMap<string, Record<string, unknown>>> } }, unknown> }) =>
  Effect.map(engine.snapshot, ({ store }) => [...store.tables.get("Log")!.values()])

describe("historical append-only backfills (F106)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a v2 backfill that follows Thing.size still works after v3 renames size to weight", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), sizeCopy: f.int().opt() }, states: ["A", "B"], initial: "A" }) })
        const s3 = shop(3, { Thing: entity({ fields: { label: f.text(), weight: f.int().opt() } }), Log: s2.entities["Log"]! })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "copies", backfill: { Log: { sizeCopy: (l, w) => w.follow("Log", l, ["thing", "size"]) } } }),
          migration({ from: 2, to: 3, description: "weights", rename: { Thing: { size: "weight" } } })
        ])
        for (const stepwise of [false, true]) {
          yield* installShop(s1)
          if (stepwise) yield* start(s2, h)
          const engine = yield* start(s3, h)
          expect((yield* logs(engine)).map((l) => l["sizeCopy"])).toEqual([42])
        }
      }))

    it.effect("two backfilled append-only fields swapped by a later rename keep their values", () =>
      Effect.gen(function*() {
        const withAB = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), a: f.int(), b: f.int() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Log: withAB })
        const s3 = shop(3, { ...shopEntities, Log: withAB })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "a and b", backfill: { Log: { a: (l) => l["code"], b: (l) => (l["code"] as number) * 10 } } }),
          migration({ from: 2, to: 3, description: "swap", rename: { Log: { a: "b", b: "a" } } })
        ])
        for (const stepwise of [false, true]) {
          yield* installShop(s1)
          if (stepwise) yield* start(s2, h)
          const engine = yield* start(s3, h)
          expect((yield* logs(engine)).map((l) => [l["a"], l["b"]])).toEqual([[70, 7]])
        }
      }))
  })
})
