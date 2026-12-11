/**
 * QA round 5: migrations (F127 versioned checks owned explicitly, …).
 * Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { entity, f, migration, type Ontology, applyMigration, dryRunMigration, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { DbLive, expectCatalogParity, historyOf, installShop, metaOf, shop, shopEntities } from "./support.ts"

const start = (o: Ontology, h: ReturnType<typeof historyOf>) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const insertsWithout = (table: string, column: string) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const exit = yield* Effect.exit(sql.unsafe(`INSERT INTO ${table} (id, created_at, state, state_entered_at, thing, code) VALUES ('${table}-new', now(), 'A', now(), 'thing-1', 1)`))
    return Exit.isSuccess(exit) ? "inserted" : `refused: ${String(exit.cause).slice(0, 200)} (${column})`
  })

const thing = shopEntities.Thing
const logWith = (extra: "required" | "optional") =>
  entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), extra: extra === "required" ? f.text() : f.text().opt() }, states: ["A", "B"], initial: "A" })

describe("QA round 5: versioned NOT NULL checks are the engine's by explicit ownership (F127)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    const s1 = shop(1)
    const s2 = shop(2, { Thing: thing, Log: logWith("required") })
    const m12 = migration({ from: 1, to: 2, description: "extras", backfill: { Log: { extra: () => "x" } } })

    it.effect("a renamed append-only table's check is found and dropped when the column becomes optional", () =>
      Effect.gen(function*() {
        const s3 = shop(3, { Thing: thing, Journal: logWith("optional") })
        const h = historyOf([s1, s2, s3], [m12, migration({ from: 2, to: 3, description: "the log is a journal; extras optional", renameEntities: { Log: "Journal" } })])
        yield* installShop(s1)
        yield* start(s2, h)
        yield* start(s3, h)
        expect(yield* insertsWithout("journal", "extra")).toBe("inserted")
        const { migrated, fresh } = yield* expectCatalogParity(s3)
        expect(migrated).toEqual(fresh)
      }))

    it.effect("an application's check named like an engine check is never dropped by name", () =>
      Effect.gen(function*() {
        // v1 → v2 makes `code` optional; the application had its own rule under the engine's naming pattern.
        const optionalCode = entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int().opt() }, states: ["A", "B"], initial: "A" })
        const v2 = shop(2, { Thing: thing, Log: optionalCode })
        yield* installShop(s1)
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`ALTER TABLE log ADD CONSTRAINT log_code_v2_not_null CHECK (code IS NULL OR code > -1000)`)
        yield* start(v2, historyOf([s1, v2], [migration({ from: 1, to: 2, description: "codes optional" })]))
        const kept = yield* sql.unsafe<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conname = 'log_code_v2_not_null'`).unprepared
        expect(kept.map((r) => r.conname)).toEqual(["log_code_v2_not_null"])
      }))

    it.effect("checks of a same-named table in another schema are not looked at", () =>
      Effect.gen(function*() {
        const s3 = shop(3, { Thing: thing, Log: logWith("optional") })
        const h = historyOf([s1, s2, s3], [m12, migration({ from: 2, to: 3, description: "extras optional" })])
        yield* installShop(s1)
        yield* start(s2, h)
        const sql = yield* SqlClient.SqlClient
        // Another schema's `log`, with what looks like an engine check on `extra` (optional in v3)…
        yield* sql.unsafe(`DROP SCHEMA IF EXISTS other CASCADE`)
        yield* sql.unsafe(`CREATE SCHEMA other`)
        yield* sql.unsafe(`CREATE TABLE other.log (spec_version integer, extra text, CONSTRAINT log_audit_v2_not_null CHECK (spec_version < 2 OR extra IS NOT NULL))`)
        // …and our `log` has the application's own rule under that name.
        yield* sql.unsafe(`ALTER TABLE log ADD CONSTRAINT log_audit_v2_not_null CHECK (code >= 0)`)
        yield* start(s3, h)
        const ours = yield* sql.unsafe<{ def: string }>(`SELECT pg_get_constraintdef(k.oid) AS def FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND k.conname = 'log_audit_v2_not_null'`).unprepared
        expect(ours.map((r) => r.def)).toEqual(["CHECK ((code >= 0))"])
        expect(yield* insertsWithout("log", "extra")).toBe("inserted")
      }).pipe(Effect.ensuring(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`DROP SCHEMA IF EXISTS other CASCADE`)).pipe(Effect.ignore))))

    // Final review: checks without Ontic's marker are never adopted by their shape (that served only the preview).
    it.effect("a versioned check without Ontic's marker is not Ontic's: a later migration leaves it as it is", () =>
      Effect.gen(function*() {
        const s3 = shop(3, { Thing: thing, Log: logWith("optional") })
        const h = historyOf([s1, s2, s3], [m12, migration({ from: 2, to: 3, description: "extras optional" })])
        yield* installShop(s1)
        yield* start(s2, h)
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`COMMENT ON CONSTRAINT log_extra_v2_not_null ON log IS NULL`)
        yield* start(s3, h)
        expect(yield* insertsWithout("log", "extra")).toMatch(/^refused/)
        const kept = yield* sql.unsafe<{ conname: string }>(`SELECT conname FROM pg_constraint WHERE conname = 'log_extra_v2_not_null'`).unprepared
        expect(kept.map((k) => k.conname)).toEqual(["log_extra_v2_not_null"])
      }))
  })
})

describe("QA round 5: an intermediate version's invariants (F128)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    const seed = { description: "", now: 1_000_000, build: (w: any) => ({ t: w.create("Thing", { label: "no size" }).id }) }
    const sized = { name: "sized", description: "every thing has a size", over: "Thing", holds: (t: { size?: number }) => t.size !== undefined || "no size" }
    const s1 = shop(1, shopEntities, { seeds: { start: seed } })
    const s3 = shop(3, shopEntities, { seeds: { start: seed } })
    const m = [migration({ from: 1, to: 2, description: "things are sized" }), migration({ from: 2, to: 3, description: "or not" })]

    it.effect("a direct upgrade does not skip an invariant only the intermediate version has", () =>
      Effect.gen(function*() {
        const s2 = shop(2, shopEntities, { seeds: { start: seed }, invariants: [sized] })
        const h = historyOf([s1, s2, s3], m)
        yield* installShop(s1)
        const direct = yield* Effect.exit(start(s3, h))
        expect(Exit.isFailure(direct) ? String(direct.cause) : "migrated").toMatch(/stepwise/)
        const stepwise = yield* Effect.exit(start(s2, h))
        expect(Exit.isFailure(stepwise) ? String(stepwise.cause) : "migrated").toMatch(/breaks 1 rule\(s\) of v2: no size/)
      }))

    it.effect("an intermediate invariant the target declares identically is checked with the target's code", () =>
      Effect.gen(function*() {
        const s2 = shop(2, shopEntities, { seeds: { start: seed }, invariants: [sized] })
        const s3b = shop(3, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt() } }) }, { seeds: { start: seed }, invariants: [sized] })
        yield* installShop(s1)
        const direct = yield* Effect.exit(start(s3b, historyOf([s1, s2, s3b], m)))
        expect(Exit.isFailure(direct) ? String(direct.cause) : "migrated").toMatch(/v2 does not allow: invariant sized/)
      }))
  })
})

describe("QA round 5: one backfill semantics, planning and upcasting (F130)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    const log = (fields: Record<string, ReturnType<typeof f.int> | ReturnType<ReturnType<typeof f.int>["opt"]>>) => entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), ...fields }, states: ["A", "B"], initial: "A" })

    it.effect("a step's backfills all see the row as the step found it, not each other's results", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: log({ a: f.int().opt(), b: f.int().opt() }) })
        const m = migration({ from: 1, to: 2, description: "a and b", backfill: { Log: { a: () => 1, b: (l) => ((l["a"] as number | undefined) ?? 0) + 10 } } })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [m]))
        const [row] = [...(yield* engine.snapshot).store.tables.get("Log")!.values()]
        expect([row!["a"], row!["b"]]).toEqual([1, 10])
      }))

    for (const path of ["direct", "stepwise"] as const) {
      it.effect(`a backfill following a reference to another append-only row sees that row's earlier backfills (${path})`, () =>
        Effect.gen(function*() {
          // Note is declared (and read) before Log: what it sees of Log must not depend on that order.
          const note = (extra: Record<string, ReturnType<ReturnType<typeof f.text>["opt"]>>) => entity({ appendOnly: true, fields: { log: f.ref("Log"), ...extra }, states: ["A", "B"], initial: "A" })
          const seed = { description: "", now: 1_000_000, build: (w: any) => {
            const t = w.create("Thing", { label: "t" }).id
            const l = w.create("Log", { thing: t, code: 7 }).id
            return { t, l, n: w.create("Note", { log: l }).id }
          } }
          const s1 = shop(1, { Note: note({}), Thing: shopEntities.Thing, Log: log({}) }, { seeds: { start: seed } })
          const s2 = shop(2, { Note: note({}), Thing: shopEntities.Thing, Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), tag: f.text().opt() }, states: ["A", "B"], initial: "A" }) }, { seeds: { start: seed } })
          const s3 = shop(3, { Note: note({ logTag: f.text().opt() }), Thing: shopEntities.Thing, Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int(), tag: f.text().opt() }, states: ["A", "B"], initial: "A" }) }, { seeds: { start: seed } })
          const h = historyOf([s1, s2, s3], [
            migration({ from: 1, to: 2, description: "tags", backfill: { Log: { tag: () => "T" } } }),
            migration({ from: 2, to: 3, description: "notes know their log's tag", backfill: { Note: { logTag: (n, w) => w.follow("Note", n, ["log", "tag"]) } } })
          ])
          yield* installShop(s1)
          if (path === "stepwise") yield* start(s2, h)
          const engine = yield* start(s3, h)
          const [n] = [...(yield* engine.snapshot).store.tables.get("Note")!.values()]
          expect(n!["logTag"]).toBe("T")
        }))
    }
  })
})

describe("QA round 5: the dry run and the apply own their transaction (F131)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    for (const which of ["dry run", "apply"] as const) {
      it.effect(`a ${which} inside a caller's transaction is refused, and the caller's constraint mode is left alone`, () =>
        Effect.gen(function*() {
          const s1 = shop(1)
          const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt() } }) })
          const h = historyOf([s1, s2], [migration({ from: 1, to: 2, description: "colours" })])
          yield* installShop(s1)
          const sql = yield* SqlClient.SqlClient
          const outcome = yield* sql.withTransaction(Effect.gen(function*() {
            // The caller's own write, to be checked at the caller's commit (a deferred foreign key)…
            yield* sql.unsafe(`INSERT INTO log (id, created_at, state, state_entered_at, thing, code) VALUES ('log-x', now(), 'A', now(), 'thing-later', 1)`)
            const result = which === "dry run" ? yield* dryRunMigration(s2, h) : yield* Effect.exit(applyMigration(s2, h)).pipe(Effect.map((e) => ({ applied: Exit.isSuccess(e), error: Exit.isFailure(e) ? String(e.cause) : undefined })))
            // …made good before the commit.
            yield* sql.unsafe(`INSERT INTO thing (id, created_at, state, state_entered_at, label) VALUES ('thing-later', now(), '', now(), 'later')`)
            return result
          }))
          expect(outcome.applied).toBe(false)
          expect(outcome.error).toMatch(/its own transaction/)
          expect((yield* metaOf).get("spec_version")).toBe("1")
        }))
    }
  })
})
