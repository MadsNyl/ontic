/**
 * QA round 4 (F113, F114, F118–F120): parameters of borrowed timer code,
 * reused field names in history, deferred checks in the dry run, only
 * engine-owned checks reconciled, entity swaps. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, dryRunMigration, entity, f, hours, makeEngine, migration, type Ontology, outboxColumns, outboxDdl, type Seed } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { DbLive, expectCatalogParity, historyOf, installShop, installV1, library, libraryHistory, metaOf, N, rowsOf, shop, shopEntities, v1World } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
// Every migrated database has the catalog a fresh install of its version has (QA5 F126).
const parity = (o: Ontology) => Effect.map(expectCatalogParity(o), ({ migrated, fresh }) => expect(migrated).toEqual(fresh))
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const log = shopEntities.Log
const waiting: Seed = { description: "", now: 1_000_000, build: (w) => ({ t: w.create("Thing", { label: "t" }).id }) }

describe("QA round 4: migrations", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("F113: a timer whose parameter differs between the intermediate and the target version is not judged with the target's code", () =>
      Effect.gen(function*() {
        const e = { Thing: entity({ fields: { label: f.text() }, states: ["Waiting", "Fast", "Slow"], initial: "Waiting" }), Log: log }
        const b = builders<typeof e>()
        const actions = {
          toFast: b.action({ entity: "Thing", from: ["Waiting"], to: "Fast", by: [], internal: true, description: "fast" }),
          toSlow: b.action({ entity: "Thing", from: ["Waiting"], to: "Slow", by: [], internal: true, description: "slow" })
        }
        const timers = (delay: number) => ({
          fastT: b.timer({ entity: "Thing", state: "Waiting", description: "fast after the delay", priority: -1, uses: ["delay"], at: (t) => t.createdAt + delay, actions: ["toFast"] }),
          slowT: b.timer({ entity: "Thing", state: "Waiting", description: "slow after the delay", uses: ["delay"], at: (t) => t.createdAt + delay, actions: ["toSlow"] })
        })
        const s1 = shop(1, e, { actions, seeds: { start: waiting }, parameters: { delay: 0 } })
        const s2 = shop(2, e, { actions, timers: timers(0), seeds: { start: waiting }, parameters: { delay: 0 } })
        const s3 = shop(3, e, { actions, timers: timers(365 * 86_400_000), seeds: { start: waiting }, parameters: { delay: 365 * 86_400_000 } })
        const h = historyOf([s1, s2, s3], [migration({ from: 1, to: 2, description: "timers" }), migration({ from: 2, to: 3, description: "a longer delay" })])
        yield* installShop(s1)
        expect(failure(yield* Effect.exit(start(s3, h)))).toMatch(/stepwise/)
        yield* start(s2, h)
        const engine = yield* start(s3, h)
        expect([...(yield* engine.snapshot).store.tables.get("Thing")!.values()].map((t) => t.state)).toEqual(["Fast"])
        yield* parity(s3)
      }))

    it.effect("F114: a new field reusing a renamed field's old name does not change history", () =>
      Effect.gen(function*() {
        const logCopy = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), copy: f.int().opt() }, states: ["A", "B"], initial: "A" })
        const s1 = shop(1)
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: logCopy })
        const s3 = shop(3, { Thing: entity({ fields: { label: f.text(), weight: f.int().opt(), size: f.text().opt() } }), Log: logCopy })
        const h = historyOf([s1, s2, s3], [
          migration({ from: 1, to: 2, description: "copies", backfill: { Log: { copy: (l, w) => w.follow("Log", l, ["thing", "size"]) } } }),
          migration({ from: 2, to: 3, description: "size is weight; a new size", rename: { Thing: { size: "weight" } } })
        ])
        for (const stepwise of [false, true]) {
          yield* installShop(s1)
          if (stepwise) yield* start(s2, h)
          yield* start(s3, h)
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe(`UPDATE thing SET size = 'XL'`)
          const engine = yield* start(s3, h)
          expect([...(yield* engine.snapshot).store.tables.get("Log")!.values()].map((l) => l["copy"])).toEqual([42])
          yield* parity(s3)
        }
      }))

    it.effect("F118: the dry run reports a deferred constraint that would fail the commit", () =>
      Effect.gen(function*() {
        // An hour past two loans' due date: the migration fires loanDue, and markOverdue's notices go to the outbox.
        const world = v1World()
        const due = world.tables["Loan"]!.find((l) => l.id === world.ids["loan3"])!["due"] as number
        yield* installV1(world, { now: due + hours(1) })
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(outboxDdl(N))
        for (const statement of outboxColumns(N)) yield* sql.unsafe(statement)
        yield* sql.unsafe(`CREATE FUNCTION outbox_closed() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'outbox closed'; END $$ LANGUAGE plpgsql`)
        yield* sql.unsafe(`CREATE CONSTRAINT TRIGGER outbox_closed AFTER INSERT ON ${N.outbox} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION outbox_closed()`)
        const result = yield* dryRunMigration(library, libraryHistory)
        expect(result.applied).toBe(false)
        expect(result.error).toMatch(/outbox closed/)
        expect(failure(yield* Effect.exit(makeEngine(library, { clock: "virtual", history: libraryHistory })))).toMatch(/outbox closed/)
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    it.effect("F119: an application's own check is never taken for a versioned NOT NULL check", () =>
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
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`ALTER TABLE log ADD CONSTRAINT audit_not_null CHECK (extra IS NOT NULL OR code >= 0)`)
        yield* start(s3, h)
        const kept = yield* sql.unsafe<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conname = 'audit_not_null'`).unprepared
        expect(kept.map((r) => r.conname)).toEqual(["audit_not_null"])
        yield* sql.unsafe(`INSERT INTO log (id, created_at, state, state_entered_at, thing, code) VALUES ('log-new', now(), 'A', now(), 'thing-1', 1)`)
        expect((yield* rowsOf("log")).length).toBe(2)
      }))

    it.effect("F120: two entities that swap names migrate", () =>
      Effect.gen(function*() {
        const ab = { A: entity({ fields: { x: f.int() } }), B: entity({ fields: { y: f.text() } }) }
        const ba = { A: entity({ fields: { y: f.text() } }), B: entity({ fields: { x: f.int() } }) }
        const seed: Seed = { description: "", now: 1_000_000, build: (w) => ({ a: w.create("A", { x: 1 }).id, b: w.create("B", { y: "one" }).id }) }
        const s1 = shop(1, ab, { seeds: { start: seed } })
        const s2 = shop(2, ba, { seeds: { start: seed } })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "swap", renameEntities: { A: "B", B: "A" } })]))
        const { store } = yield* engine.snapshot
        expect([...store.tables.get("B")!.values()].map((r) => r["x"])).toEqual([1])
        expect([...store.tables.get("A")!.values()].map((r) => r["y"])).toEqual(["one"])
        yield* parity(s2)
      }))
  })
})
