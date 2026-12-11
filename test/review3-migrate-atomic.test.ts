/**
 * Second confirming review, item 2 (and the final review): a cross-version
 * migration runs in one transaction, so a refused migration (no path, a
 * dependent view) leaves the database exactly as it was; at the current
 * version `ontic migrate` writes nothing.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { applyMigration, entity, f, migration, type Ontology } from "./lib.ts"
import { DbLive, dbState, historyOf, installShop, shop, shopEntities } from "./support.ts"

const entities = { ...shopEntities, Old: entity({ fields: { note: f.text().opt() } }) }
const rules: Ontology["constraints"] = [{ kind: "unique", name: "labels", entity: "Thing", fields: ["label"], message: "" }]
const v1: Ontology = shop(1, entities, { constraints: rules })
const v2: Ontology = shop(2, shopEntities, { constraints: rules })
const drop = migration({ from: 1, to: 2, description: "no more old", drop: { Old: "*" } })

describe("a refused migration changes nothing (review 3, item 2)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("when there is no path", () =>
      Effect.gen(function*() {
        yield* installShop(v1)
        const before = yield* dbState
        expect(Exit.isFailure(yield* Effect.exit(applyMigration(v2, historyOf([v1, v2], []))))).toBe(true)
        expect(yield* dbState).toEqual(before)
      }))

    it.effect("when a view depends on a table it drops", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installShop(v1)
        yield* sql.unsafe(`CREATE VIEW old_notes AS SELECT note FROM old`)
        const before = yield* dbState
        const r = yield* Effect.exit(applyMigration(v2, historyOf([v1, v2], [drop])))
        expect(Exit.isFailure(r) ? String(r.cause) : "succeeded").toMatch(/old_notes/)
        expect(yield* dbState).toEqual(before)
      }))

    it.effect("and the same migration goes through once the view is gone", () =>
      Effect.gen(function*() {
        yield* installShop(v1)
        expect(Exit.isSuccess(yield* Effect.exit(applyMigration(v2, historyOf([v1, v2], [drop]))))).toBe(true)
        expect((yield* dbState).meta.find((m) => m.key === "spec_version")?.value).toBe("2")
      }))
  })
})
