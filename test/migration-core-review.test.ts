/**
 * QA round 2 (F95–F98): the migration core on synthetic specs, both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { type AnyRow, builders, entity, f, migration, type Ontology, type Seed, unresolved, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { DbLive, historyOf, installShop, rowsOf, shop } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const log = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int() }, states: ["A", "B"], initial: "A" })
const thing = entity({ fields: { label: f.text(), size: f.int().opt() }, states: ["Waiting", "Done"], initial: "Waiting" })
const twoThings: Seed = {
  description: "Two things waiting",
  now: 1_000_000,
  build: (w) => ({ a: w.create("Thing", { label: "a" }).id, b: w.create("Thing", { label: "b" }).id })
}
const entities = { Thing: thing, Log: log }
const { action, timer, invariant } = builders<typeof entities>()
const finish = action({ entity: "Thing", from: ["Waiting"], to: "Done", by: [], internal: true, description: "Done waiting" })
const finishTimer = timer({ entity: "Thing", state: "Waiting", description: "Things are done when created", at: (t) => t.createdAt, actions: ["finish"] })
const allDone = invariant({ name: "nothingWaits", description: "No thing is left waiting", over: "Thing", whenStates: ["Waiting"], holds: (t) => `Thing ${t.id} waits` })

describe("migration core review regressions", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    // ---- F95 (High 3): every step counts, not only the last.
    it.effect("F95: an unresolved backfill in an intermediate step refuses the direct upgrade", () =>
      Effect.gen(function*() {
        const s1 = shop(1, entities)
        const s2 = shop(2, { ...entities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), note: f.text().opt() }, states: ["Waiting", "Done"], initial: "Waiting" }) })
        const s3 = shop(3, entities)
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s3, historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "notes", backfill: { Thing: { note: () => unresolved("nobody knows the note") } } }),
          migration({ from: 2, to: 3, description: "no notes", drop: { Thing: ["note"] } })
        ])))
        expect(failure(exit)).toMatch(/nobody knows the note/)
      }))

    it.effect("F95: a timer an intermediate version adds needs that version: the direct upgrade is refused, stepwise works", () =>
      Effect.gen(function*() {
        const s1 = shop(1, entities, { actions: { finish } })
        const s2 = shop(2, entities, { actions: { finish }, timers: { finishTimer } })
        const s3 = shop(3, entities, { actions: { finish } })
        const m12 = migration({ from: 1, to: 2, description: "things finish" })
        const m23 = migration({ from: 2, to: 3, description: "no more timer" })
        yield* installShop(s1)
        const direct = yield* Effect.exit(start(s3, historyOf([s1, s2, s3], [m12, m23])))
        expect(failure(direct)).toMatch(/stepwise/)
        yield* start(s2, historyOf([s1, s2], [m12]))
        const engine = yield* start(s3, historyOf([s1, s2, s3], [m12, m23]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t.state)).toEqual(["Done"])
      }))

    // ---- F96 (Medium 4): append-only backfills keep their sources; backfills can follow references.
    it.effect("F96: dropping an append-only field an earlier backfill may read is refused before any SQL", () =>
      Effect.gen(function*() {
        const withCopy = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), copy: f.int() }, states: ["A", "B"], initial: "A" })
        const copyOnly = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), copy: f.int() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1, entities)
        const s2 = shop(2, { ...entities, Log: withCopy })
        const s3 = shop(3, { ...entities, Log: copyOnly })
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s3, historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "copies", backfill: { Log: { copy: (l) => l["code"] } } }),
          migration({ from: 2, to: 3, description: "no codes", drop: { Log: ["code"] } })
        ])))
        expect(failure(exit)).toMatch(/Log\.code/)
        expect((yield* rowsOf("log")).map((r) => r["code"])).toEqual([7])
      }))

    it.effect("F96: a backfill can follow a reference (the migration's view knows the fields)", () =>
      Effect.gen(function*() {
        const labelled = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), label: f.text() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1, entities)
        const s2 = shop(2, { ...entities, Log: labelled })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [
          migration({ from: 1, to: 2, description: "labels", backfill: { Log: { label: (l, w) => w.follow("Log", l, ["thing", "label"]) } } })
        ]))
        expect([...(yield* engine.snapshot).store.tables.get("Log")!.values()].map((l) => l["label"])).toEqual(["first"])
      }))

    // ---- F97 (Medium 6): timers due at migration do not block each other.
    it.effect("F97: timers due under the new version all fire, though each alone leaves the rule broken", () =>
      Effect.gen(function*() {
        const s1 = shop(1, entities, { actions: { finish }, seeds: { start: twoThings } })
        const s2 = shop(2, entities, { actions: { finish }, timers: { finishTimer }, invariants: [allDone], seeds: { start: twoThings } })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "things finish", repair: {} })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t: AnyRow) => t.state)).toEqual(["Done", "Done"])
      }))

    // ---- F98 (Medium 7): an absent value is absent, in the plan and in storage.
    it.effect("F98: an optional field backfilled with null migrates (no readback mismatch)", () =>
      Effect.gen(function*() {
        const s1 = shop(1, entities)
        const s2 = shop(2, { ...entities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), note: f.text().opt() }, states: ["Waiting", "Done"], initial: "Waiting" }) })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "notes", backfill: { Thing: { note: () => null } } })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => "note" in t)).toEqual([false])
      }))
  })
})
