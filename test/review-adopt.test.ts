/**
 * Pre-publish review, High 8: adopting unstamped data stamps a version only
 * when the database enforces what a fresh install of that version would
 * (rules, append-only triggers, defaults); an adapter cannot forget Ontic's
 * own meta keys, and forgets only when it actually adopted.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { makeEngine, type UnstampedAdapter } from "./lib.ts"
import { appSchemaAdapter, DbLive, installV1, library, libraryHistory, metaOf } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const start = (adopt: UnstampedAdapter = appSchemaAdapter) => Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", adopt }))

describe("adoption (review H8)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("adopted data still enforcing v1's rules is stamped (and migrated)", () =>
      Effect.gen(function*() {
        yield* installV1(undefined, { unstamped: true, withoutVersionColumn: true })
        expect(failure(yield* start())).toBe("succeeded")
        expect((yield* metaOf).get("spec_version")).toBe("2")
      }))

    it.effect("unstamped tables missing a rule a fresh install has are not adopted", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        yield* sql.unsafe(`ALTER TABLE hold DROP CONSTRAINT hold_state_one_of`)
        expect(failure(yield* start())).toMatch(/hold_state_one_of/)
        const meta = yield* metaOf
        expect(meta.get("spec_version")).toBeUndefined()
        expect(meta.get("app_schema")).toBe("library-1")
      }))

    it.effect("unstamped append-only tables without their trigger are not adopted", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        yield* sql.unsafe(`DROP TRIGGER fine_append_only ON fine`)
        expect(failure(yield* start())).toMatch(/fine_append_only/)
        expect((yield* metaOf).get("spec_version")).toBeUndefined()
      }))

    it.effect("an adapter that would forget Ontic's own keys is refused", () =>
      Effect.gen(function*() {
        yield* installV1(undefined, { unstamped: true })
        expect(failure(yield* start({ ...appSchemaAdapter, forget: ["app_schema", "seq"] }))).toMatch(/seq.*Ontic|reserved/i)
        expect(failure(yield* start({ ...appSchemaAdapter, forget: ["migration:1->2"] }))).toMatch(/reserved/i)
      }))

    it.effect("forget runs only when the adapter adopted: stamped data keeps the application's key", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1()
        // The application keeps its own key next to Ontic's stamp; nothing is adopted here.
        yield* sql.unsafe(`INSERT INTO ontic_meta (key, value) VALUES ('app_schema', 'library-1')`)
        expect(failure(yield* start())).toBe("succeeded")
        const meta = yield* metaOf
        expect(meta.get("spec_version")).toBe("2")
        expect(meta.get("app_schema")).toBe("library-1")
      }))
  })
})
