/**
 * QA round 3 (F104, F107, F108): timers in intermediate versions, versioned
 * checks by identity, and a dry run that proves the apply. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, entity, f, migration, type Ontology, type Seed, dryRunMigration, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { DbLive, historyOf, installShop, metaOf, rowsOf, shop, shopEntities } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const log = shopEntities.Log
const states = (s: ReadonlyArray<string>) => entity({ fields: { label: f.text(), size: f.int().opt() }, states: s as Array<string>, initial: s[0]! })
const idle: Seed = { description: "", now: 1_000_000, build: (w) => ({ t: w.create("Thing", { label: "t" }).id }) }

describe("QA round 3: planning and structural SQL", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    // ---- F104 (High 1): what an intermediate version's timers would do is judged on its data.
    it.effect("F104: a row an intermediate version maps into a due timer's state needs that version: stepwise", () =>
      Effect.gen(function*() {
        const e1 = { Thing: states(["Idle", "Waiting", "Done"]), Log: log }
        const e2 = { Thing: states(["Waiting", "Done"]), Log: log }
        const b1 = builders<typeof e1>()
        const finish = b1.action({ entity: "Thing", from: ["Waiting"], to: "Done", by: [], internal: true, description: "done" })
        const due = b1.timer({ entity: "Thing", state: "Waiting", description: "Waiting things are done at once", at: (t) => t.createdAt, actions: ["finish"] })
        const s1 = shop(1, e1, { actions: { finish }, timers: { due }, seeds: { start: idle } })
        const s2 = shop(2, e2, { actions: { finish }, timers: { due }, seeds: { start: idle } })
        const s3 = shop(3, e2, { actions: { finish }, seeds: { start: idle } })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "idle is waiting", mapStates: { Thing: { Idle: "Waiting" } } }),
          migration({ from: 2, to: 3, description: "no timer" })
        ])
        yield* installShop(s1)
        expect(failure(yield* Effect.exit(start(s3, h)))).toMatch(/stepwise/)
        yield* start(s2, h)
        const engine = yield* start(s3, h)
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t.state)).toEqual(["Done"])
      }))

    it.effect("F104: a timer whose description changed in an intermediate version, with nothing due, does not force stepwise", () =>
      Effect.gen(function*() {
        const e = { Thing: states(["Waiting", "Done"]), Log: log }
        const b = builders<typeof e>()
        const finish = b.action({ entity: "Thing", from: ["Waiting"], to: "Done", by: [], internal: true, description: "done" })
        const later = (description: string) => b.timer({ entity: "Thing", state: "Waiting", description, at: (t) => t.createdAt + 365 * 86_400_000, actions: ["finish"] })
        const withNote = { Thing: entity({ fields: { label: f.text(), size: f.int().opt(), note: f.text().opt() }, states: ["Waiting", "Done"], initial: "Waiting" }), Log: log }
        const s1 = shop(1, e, { actions: { finish }, timers: { later: later("in a year") }, seeds: { start: idle } })
        const s2 = shop(2, e, { actions: { finish }, timers: { later: later("a year after it was made") }, seeds: { start: idle } })
        const s3 = shop(3, withNote, { actions: { finish }, timers: { later: later("a year after it was made") }, seeds: { start: idle } })
        yield* installShop(s1)
        yield* start(s3, historyOf([s1, s2, s3], [migration({ from: 1, to: 2, description: "words" }), migration({ from: 2, to: 3, description: "notes" })]))
        expect((yield* metaOf).get("spec_version")).toBe("3")
      }))

    // ---- F107 (Medium 4): versioned NOT NULL checks are found by what they check, not by name.
    it.effect("F107: an append-only field renamed while it becomes optional drops its versioned check", () =>
      Effect.gen(function*() {
        const extra = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), extra: f.text() }, states: ["A", "B"], initial: "A" })
        const note = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), note: f.text().opt() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Log: extra })
        const s3 = shop(3, { ...shopEntities, Log: note })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "extras", backfill: { Log: { extra: () => "x" } } }),
          migration({ from: 2, to: 3, description: "extras are notes, optional", rename: { Log: { extra: "note" } } })
        ])
        yield* installShop(s1)
        yield* start(s2, h)
        yield* start(s3, h)
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`INSERT INTO log (id, created_at, state, state_entered_at, thing, code) VALUES ('log-new', now(), 'A', now(), 'thing-1', 1)`)
        expect((yield* rowsOf("log")).length).toBe(2)
      }))

    // ---- F108 (Medium 5)
    it.effect("F108a: a swap next to a column named like the temporary one applies", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: entity({ fields: { label: f.text(), size: f.text().opt(), rallyRenamingLabel: f.text().opt() } }), Log: log })
        const s2 = shop(2, { Thing: entity({ fields: { label: f.text().opt(), size: f.text(), rallyRenamingLabel: f.text().opt() } }), Log: log })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "swap", rename: { Thing: { label: "size", size: "label" } } })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t["size"])).toEqual(["first"])
      }))

    it.effect("F108b: a check whose text is unchanged follows the columns it is about, not their old positions", () =>
      Effect.gen(function*() {
        const times = entity({ fields: { label: f.text(), startsAt: f.time(), endsAt: f.time() } })
        const constraints = [{ kind: "ordered" as const, name: "startsFirst", entity: "Thing", before: "startsAt", after: "endsAt", message: "starts first" }]
        const seed: Seed = { description: "", now: 1_000_000, build: (w) => ({ t: w.create("Thing", { label: "t", startsAt: 1, endsAt: 2 }).id }) }
        const s1 = shop(1, { Thing: times, Log: log }, { constraints, seeds: { start: seed } })
        const s2 = shop(2, { Thing: times, Log: log }, { constraints, seeds: { start: seed } })
        yield* installShop(s1)
        // The names swap and the values swap back: the data stays the same, the columns trade places.
        yield* start(s2, historyOf([s1, s2], [migration({
          from: 1, to: 2, description: "columns trade places",
          rename: { Thing: { startsAt: "endsAt", endsAt: "startsAt" } },
          backfill: { Thing: { startsAt: (t) => t["endsAt"], endsAt: (t) => t["startsAt"] } }
        })]))
        expect((yield* metaOf).get("spec_version")).toBe("2")
      }))

    it.effect("F108c: a new optional column with a default leaves existing rows without a value", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt().default("red") } }) })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "colours" })]))
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => "colour" in t)).toEqual([false])
      }))

    it.effect("F108d: an intermediate version's required field left empty refuses the direct upgrade", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), x: f.int() } }) })
        const s3 = shop(3)
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s3, historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "x", backfill: { Thing: { x: () => null } } }),
          migration({ from: 2, to: 3, description: "no x", drop: { Thing: ["x"] } })
        ])))
        expect(failure(exit)).toMatch(/Thing\.x|has no x/)
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    it.effect("F108e: the dry run runs the SQL, the data step and the readback, and rolls them back", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2)
        yield* installShop(s1)
        const sql = yield* SqlClient.SqlClient
        // A rule the database has and the spec does not: only running the SQL finds it.
        yield* sql.unsafe(`ALTER TABLE thing ADD CONSTRAINT kept_small CHECK (size < 45)`)
        const h = historyOf([s1, s2], [migration({ from: 1, to: 2, description: "bigger", backfill: { Thing: { size: () => 50 } } })])
        const result = yield* dryRunMigration(s2, h)
        expect(result.applied).toBe(false)
        expect(result.error).toMatch(/kept_small/)
        expect((yield* metaOf).get("spec_version")).toBe("1")
        expect((yield* rowsOf("thing")).map((t) => t["size"])).toEqual([42])
        const ok = yield* dryRunMigration(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "same" })]))
        expect(ok.applied).toBe(true)
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))
  })
})
