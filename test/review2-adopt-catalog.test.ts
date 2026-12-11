/**
 * Confirming review, item 10: adoption compares more of what the database
 * enforces with a fresh install: whether each trigger is enabled, the body
 * of the function it runs, and the spec_version column of append-only tables
 * when it is there (data from before rows were stamped may lack it).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { makeEngine } from "./lib.ts"
import { appSchemaAdapter, DbLive, installV1, library, libraryHistory, metaOf, N } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const adopt = Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", adopt: appSchemaAdapter }))

describe("what adoption compares (review 2, item 10)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a disabled append-only trigger is not adopted", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        yield* sql.unsafe(`ALTER TABLE fine DISABLE TRIGGER fine_append_only`)
        expect(failure(yield* adopt)).toMatch(/fine_append_only/)
        expect((yield* metaOf).get("spec_version")).toBeUndefined()
      }))

    it.effect("an append-only trigger set to fire only on replicas, or always, is not adopted (review 3, item 3)", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        for (const mode of ["REPLICA", "ALWAYS"]) {
          yield* installV1(undefined, { unstamped: true })
          yield* sql.unsafe(`ALTER TABLE fine ENABLE ${mode} TRIGGER fine_append_only`)
          expect(failure(yield* adopt)).toMatch(/fine_append_only/)
          expect((yield* metaOf).get("spec_version")).toBeUndefined()
        }
      }))

    it.effect("a trigger function whose body no longer refuses is not adopted", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        yield* sql.unsafe(`CREATE OR REPLACE FUNCTION ${N.appendOnlyFunction}() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql`)
        expect(failure(yield* adopt)).toMatch(/append_only/)
      }))

    it.effect("a spec_version column with another default is not adopted; a missing one is", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        yield* sql.unsafe(`ALTER TABLE fine ALTER COLUMN spec_version SET DEFAULT 99`)
        expect(failure(yield* adopt)).toMatch(/spec_version/)
        yield* installV1(undefined, { unstamped: true, withoutVersionColumn: true })
        expect(failure(yield* adopt)).toBe("succeeded")
      }))
  })
})
