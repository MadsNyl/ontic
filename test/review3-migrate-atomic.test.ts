/**
 * Second confirming review, item 2: a cross-version migration upgrades preview
 * storage inside its own transaction, so a refused migration leaves the
 * database exactly as it was. The standalone storage upgrade (`ontic migrate`
 * runs it first) acts only on a database already at the current version.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { applyMigration, entity, f, migration, type Ontology, previewRuleStatements, schemaOf, snapshot, upgradeStorageTo } from "./lib.ts"
import { catalogOf, DbLive, historyOf, installShop, N, shop, shopEntities } from "./support.ts"

const entities = { ...shopEntities, Old: entity({ fields: { note: f.text().opt() } }) }
const rules: Ontology["constraints"] = [{ kind: "unique", name: "labels", entity: "Thing", fields: ["label"], message: "" }]
const v1: Ontology = shop(1, entities, { constraints: rules })
const v2: Ontology = shop(2, shopEntities, { constraints: rules })
const drop = migration({ from: 1, to: 2, description: "no more old", drop: { Old: "*" } })

/** Shop v1 with storage as the preview left it: the rule as a plain unique index, no created_seq, no lock key. */
const previewV1 = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* installShop(v1)
  for (const c of schemaOf(v1).constraints.filter((x) => x.index)) yield* sql.unsafe(`ALTER TABLE "${c.table}" DROP CONSTRAINT "${c.name}"`)
  for (const p of previewRuleStatements(snapshot(v1))) yield* sql.unsafe(p.create)
  for (const t of schemaOf(v1).tables) yield* sql.unsafe(`ALTER TABLE "${t.name}" DROP COLUMN created_seq`)
  yield* sql.unsafe(`DELETE FROM ${N.meta} WHERE key = 'lock_key'`)
})
/** Everything a storage upgrade could change: the catalog, comments on constraints and indexes, the meta table. */
const state = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const comments = yield* sql.unsafe<{ c: string }>(`SELECT d.description AS c FROM pg_description d JOIN pg_class c ON c.oid = d.objoid ORDER BY 1`).unprepared
  const constraintComments = yield* sql.unsafe<{ c: string }>(`SELECT k.conname || '=' || obj_description(k.oid, 'pg_constraint') AS c FROM pg_constraint k WHERE obj_description(k.oid, 'pg_constraint') IS NOT NULL ORDER BY 1`).unprepared
  const meta = yield* sql.unsafe<{ key: string; value: string }>(`SELECT key, value FROM ${N.meta} ORDER BY key`).unprepared
  const sequences = yield* sql.unsafe<{ s: string }>(`SELECT relname AS s FROM pg_class WHERE relkind = 'S' ORDER BY 1`).unprepared
  return { catalog: yield* catalogOf, comments, constraintComments, meta, sequences }
})
/** What `ontic migrate` runs: the standalone storage upgrade, then the migration. */
const cliMigrate = (history: ReturnType<typeof historyOf>) =>
  Effect.gen(function*() {
    yield* Effect.exit(upgradeStorageTo(v2, history))
    return yield* Effect.exit(applyMigration(v2, history))
  })

describe("a refused migration changes nothing (review 3, item 2)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("when there is no path", () =>
      Effect.gen(function*() {
        yield* previewV1
        const before = yield* state
        const r = yield* cliMigrate(historyOf([v1, v2], []))
        expect(Exit.isFailure(r)).toBe(true)
        expect(yield* state).toEqual(before)
      }))

    it.effect("when a view depends on a table it drops", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* previewV1
        yield* sql.unsafe(`CREATE VIEW old_notes AS SELECT note FROM old`)
        const before = yield* state
        const r = yield* cliMigrate(historyOf([v1, v2], [drop]))
        expect(Exit.isFailure(r) ? String(r.cause) : "succeeded").toMatch(/old_notes/)
        expect(yield* state).toEqual(before)
      }))

    it.effect("and a migration that goes through upgrades the storage in the same transaction", () =>
      Effect.gen(function*() {
        yield* previewV1
        const r = yield* cliMigrate(historyOf([v1, v2], [drop]))
        expect(Exit.isSuccess(r)).toBe(true)
        const after = yield* state
        expect(after.meta.find((m) => m.key === "spec_version")?.value).toBe("2")
        expect(after.constraintComments.map((c) => c.c)).toContain(`ontic_labels=${N.ruleMark}`)
      }))
  })
})
