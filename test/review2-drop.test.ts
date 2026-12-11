/**
 * Confirming review, Blocker 1: a migration that drops an entity never takes
 * an application's objects with it. Before anything changes, objects Ontic
 * does not own that depend on the table (views, foreign keys from other
 * tables) refuse the migration, listing them; the table is dropped without
 * CASCADE.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { entity, f, makeEngine, migration, migrationSql, type Ontology, snapshot } from "./lib.ts"
import { DbLive, historyOf, installShop, metaOf, shop, shopEntities } from "./support.ts"

const v1: Ontology = shop(1, { ...shopEntities, Old: entity({ fields: { note: f.text().opt() } }) })
const v2: Ontology = shop(2, shopEntities)
const h = historyOf([v1, v2], [migration({ from: 1, to: 2, description: "no more old", drop: { Old: "*" } })])
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const exists = (name: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = current_schema() AND c.relname = $1`, [name]).unprepared).pipe(Effect.map((r) => r[0]!.n > 0))

describe("dropping an entity (review 2, B1)", () => {
  it("the structural SQL drops the table without CASCADE", () => {
    const sql = migrationSql(snapshot(v1), snapshot(v2), h.migrations[0]!)
    expect(sql.after).toContain(`DROP TABLE IF EXISTS "old";`)
    expect([...sql.before, ...sql.after].join("\n")).not.toMatch(/CASCADE/)
  })

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a view on the table refuses the migration, naming it; nothing changes", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installShop(v1)
        yield* sql.unsafe(`CREATE VIEW old_notes AS SELECT id, note FROM old`)
        const started = yield* Effect.exit(makeEngine(v2, { clock: "virtual", history: h }))
        expect(failure(started)).toMatch(/old_notes/)
        expect(yield* exists("old_notes")).toBe(true)
        expect(yield* exists("old")).toBe(true)
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    it.effect("a foreign key from another application's table refuses it too", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installShop(v1)
        yield* sql.unsafe(`CREATE TABLE audit_trail (id text PRIMARY KEY, old text REFERENCES old(id))`)
        expect(failure(yield* Effect.exit(makeEngine(v2, { clock: "virtual", history: h })))).toMatch(/audit_trail/)
        expect(yield* exists("old")).toBe(true)
      }))

    it.effect("without such objects the table is dropped", () =>
      Effect.gen(function*() {
        yield* installShop(v1)
        expect(failure(yield* Effect.exit(makeEngine(v2, { clock: "virtual", history: h })))).toBe("succeeded")
        expect(yield* exists("old")).toBe(false)
      }))
  })
})
