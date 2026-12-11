/**
 * QA round 6: migrations (F138 one pre-backfill view per step and historical
 * cohorts, …). Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, entity, f, migration, type Ontology, type Seed, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { DbLive, expectCatalogParity, historyOf, installShop, installV1, library, libraryHistory, metaOf, shop, shopEntities, v1World } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const rowsOfEntity = (engine: Effect.Success<ReturnType<typeof makeEngine>>, e: string) => Effect.map(engine.snapshot, ({ store }) => [...store.tables.get(e)!.values()])

describe("QA round 6: one view per step, and the rows that existed then (F138)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    const appendOnly = (fields: Record<string, any>) => entity({ appendOnly: true, fields, states: ["A", "B"], initial: "A" })
    const seed: Seed = {
      description: "",
      now: 1_000_000,
      build: (w) => {
        const t = w.create("Thing", { label: "t" }).id
        const l = w.create("Log", { thing: t, code: 7 }).id
        return { t, l, n: w.create("Note", { log: l }).id }
      }
    }

    it.effect("a backfill reading a field another entity's backfill fills in the same step sees it unfilled", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: shopEntities.Thing, Log: appendOnly({ thing: f.ref("Thing"), code: f.int() }), Note: appendOnly({ log: f.ref("Log") }) }, { seeds: { start: seed } })
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: appendOnly({ thing: f.ref("Thing"), code: f.int(), tag: f.text().opt() }), Note: appendOnly({ log: f.ref("Log"), logTag: f.text().opt() }) }, { seeds: { start: seed } })
        const m = migration({ from: 1, to: 2, description: "tags, and notes copy them", backfill: { Log: { tag: () => "T" }, Note: { logTag: (n, w) => w.follow("Note", n, ["log", "tag"]) ?? "none yet" } } })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [m]))
        expect((yield* rowsOfEntity(engine, "Log")).map((l) => l["tag"])).toEqual(["T"])
        expect((yield* rowsOfEntity(engine, "Note")).map((n) => n["logTag"])).toEqual(["none yet"])
      }))

    it.effect("a historical backfill sees the append-only rows that existed at its step, not rows written since", () =>
      Effect.gen(function*() {
        const s1 = shop(1, { Thing: shopEntities.Thing, Log: appendOnly({ thing: f.ref("Thing"), code: f.int() }), Note: appendOnly({ log: f.ref("Log") }) }, { seeds: { start: seed } })
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: appendOnly({ thing: f.ref("Thing"), code: f.int(), logs: f.int().opt() }), Note: appendOnly({ log: f.ref("Log") }) }, { seeds: { start: seed } })
        const m = migration({ from: 1, to: 2, description: "how many logs there were", backfill: { Log: { logs: (_l, w) => w.all("Log").length } } })
        yield* installShop(s1)
        const h = historyOf([s1, s2], [m])
        expect((yield* rowsOfEntity(yield* start(s2, h), "Log")).map((l) => l["logs"])).toEqual([1])
        // A v2 row written later: the v1 row's backfill still saw one log.
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`INSERT INTO log (id, created_at, state, state_entered_at, thing, code, logs, spec_version) VALUES ('log-9', now(), 'A', now(), 'thing-1', 1, 5, 2)`)
        const again = yield* rowsOfEntity(yield* start(s2, h), "Log")
        expect(again.map((l) => [l.id, l["logs"]]).sort()).toEqual([["log-2", 1], ["log-9", 5]])
      }))
  })
})

describe("QA round 6: only uncommented checks are adopted as the engine's (F140)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("an application's commented check of exactly the engine's shape keeps its comment and stays", () =>
      Effect.gen(function*() {
        const log = (note: "required" | "optional") =>
          entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), note: note === "required" ? f.text() : f.text().opt() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1, { Thing: shopEntities.Thing, Log: log("optional") })
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: log("optional") }, { parameters: { p: 1 } })
        yield* installShop(s1)
        const sql = yield* SqlClient.SqlClient
        // The application's own rule, named and shaped like an engine check, and commented as its own.
        yield* sql.unsafe(`ALTER TABLE log ADD CONSTRAINT log_note_v3_not_null CHECK (spec_version < 3 OR note IS NOT NULL)`)
        yield* sql.unsafe(`COMMENT ON CONSTRAINT log_note_v3_not_null ON log IS 'audit: notes from v3 on'`)
        yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "a parameter" })]))
        const kept = yield* sql.unsafe<{ conname: string; mark: string }>(`SELECT conname, obj_description(oid, 'pg_constraint') AS mark FROM pg_constraint WHERE conname = 'log_note_v3_not_null'`).unprepared
        expect(kept.map((r) => [r.conname, r.mark])).toEqual([["log_note_v3_not_null", "audit: notes from v3 on"]])
      }))
  })
})

describe("QA round 6: a due intermediate timer comes before an intermediate rule's verdict (F141)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("v2 breaks an invariant that a due v2 timer would restore: direct says stepwise, and stepwise succeeds", () =>
      Effect.gen(function*() {
        const e = { Thing: entity({ fields: { label: f.text(), size: f.int().opt() }, states: ["Open", "Closed"], initial: "Open" }), Log: shopEntities.Log }
        const { action, timer } = builders<typeof e>()
        const seed: Seed = { description: "", now: 1_000_000, build: (w) => ({ t: w.create("Thing", { label: "no size" }).id }) }
        const sized = { name: "sizedWhenOpen", description: "open things have a size", over: "Thing", whenStates: ["Open"], holds: (t: { size?: number }) => t.size !== undefined || "open without a size" }
        const close = { close: action({ entity: "Thing", from: ["Open"], to: "Closed", by: [], internal: true, description: "" }) }
        const s1 = shop(1, e, { seeds: { start: seed } })
        const s2 = shop(2, e, { seeds: { start: seed }, invariants: [sized], actions: close, timers: { closeAtOnce: timer({ entity: "Thing", state: "Open", description: "closes", at: (t) => t.createdAt, actions: ["close"] }) } })
        const s3 = shop(3, e, { seeds: { start: seed }, invariants: [sized], actions: close })
        const h = historyOf([s1, s2, s3], [migration({ from: 1, to: 2, description: "sized, closing" }), migration({ from: 2, to: 3, description: "no timer" })])
        yield* installShop(s1)
        const direct = yield* Effect.exit(start(s3, h))
        expect(Exit.isFailure(direct) ? String(direct.cause) : "migrated").toMatch(/stepwise/)
        yield* start(s2, h)
        const engine = yield* start(s3, h)
        expect((yield* rowsOfEntity(engine, "Thing")).map((t) => t.state)).toEqual(["Closed"])
      }))
  })
})

describe("QA round 6: the startup migration owns its transaction too (F143)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("an engine started inside a caller's transaction does not migrate there", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt() } }) })
        const h = historyOf([s1, s2], [migration({ from: 1, to: 2, description: "colours" })])
        yield* installShop(s1)
        const sql = yield* SqlClient.SqlClient
        const inside = yield* Effect.exit(sql.withTransaction(start(s2, h)))
        expect(Exit.isFailure(inside) ? String(inside.cause) : "started").toMatch(/its own transaction/)
        expect((yield* metaOf).get("spec_version")).toBe("1")
        yield* start(s2, h)
        expect((yield* metaOf).get("spec_version")).toBe("2")
      }))
  })
})

describe("QA round 6: the library's real v1 → v2 on its v1 world", () => {
  it.layer(DbLive, { timeout: 300_000 })((it) => {
    // Rally ran this on every committed v1 fixture; the library has one, plus the same world a day
    // past its loans' due dates (the migration then fires timers and writes new append-only fines).
    for (const [name, late] of [["v1-world", false], ["v1-world, loans overdue", true]] as const) {
      it.effect(`${name}: migrates, keeps every row, has a fresh install's catalog and binding checks`, () =>
        Effect.gen(function*() {
          const world = v1World()
          yield* installV1(world, late ? { now: world.now + 20 * 86_400_000 } : {})
          const engine = yield* makeEngine(library, { clock: "virtual", history: libraryHistory })
          expect((yield* metaOf).get("spec_version")).toBe("2")
          const { store } = yield* engine.snapshot
          for (const [entity, rows] of Object.entries(world.tables)) {
            const now = store.tables.get(entity)
            expect([...(now?.keys() ?? [])].sort(), `${name}: ${entity}`).toEqual(expect.arrayContaining(rows.map((r) => r.id).sort()))
          }
          if (late) expect(store.tables.get("Fine")!.size).toBeGreaterThan(world.tables["Fine"]!.length)
          const { migrated, fresh } = yield* expectCatalogParity(library)
          expect(migrated).toEqual(fresh)
        }))
    }
  })
})
