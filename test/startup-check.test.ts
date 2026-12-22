/**
 * `startup: "check"`: an engine that may not change the schema, as an
 * application whose database identity can only read and write rows while a
 * separate migration step owns the tables. It runs no DDL, and starts only
 * on a database already stamped with the current version.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { makeEngine, postgresLayer } from "./lib.ts"
import { CleanDb, DATABASE_URL, DbLive, installV1, library, libraryHistory, N, resetSchema } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")

const tablesNow = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql.unsafe<{ table_name: string }>(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name`).unprepared
).pipe(Effect.map((rows) => rows.map((r) => r.table_name)))

const desk = { role: "Librarian" }

describe("startup: check", () => {
  it.layer(CleanDb, { timeout: 180_000 })((it) => {
    it.effect("refuses an empty database, says to run the migration step, and creates nothing", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const started = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", startup: "check" }).pipe(Effect.scoped))
        expect(failure(started)).toMatch(/Refusing to start: the database has no .* schema yet.*startup "apply"/)
        expect(yield* tablesNow).toEqual([])
      }))

    it.effect("refuses data of an older version, says it needs migrating, and changes nothing", () =>
      Effect.gen(function*() {
        yield* installV1()
        const before = yield* tablesNow
        const started = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", startup: "check" }).pipe(Effect.scoped))
        expect(failure(started)).toMatch(/Refusing to start: the data is v1 and needs migrating to v2.*startup "apply"/)
        expect(yield* tablesNow).toEqual(before)
        const sql = yield* SqlClient.SqlClient
        const version = yield* sql.unsafe<{ value: string }>(`SELECT value FROM ${N.meta} WHERE key = 'spec_version'`).unprepared
        expect(version[0]?.value).toBe("1")
      }))

    it.effect("starts on a database the apply step brought to the current version, and runs actions", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual" }).pipe(Effect.scoped)
        const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual", startup: "check" })
        const done = yield* engine.run({ action: "registerMember", actor: desk, input: { name: "Dee", email: "dee@example.com" } })
        expect(done.outcome.ok).toBe(true)
      }).pipe(Effect.scoped))
  })
})

const role = `ontic_rows_only_${process.pid}`
const rowsOnlyUrl = () => {
  const url = new URL(DATABASE_URL!)
  url.username = role
  url.password = "rows"
  return url.toString()
}

describe.skipIf(!DATABASE_URL)("startup: check as a role that can only read and write rows (Postgres)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("starts and runs actions where apply would fail for want of CREATE and ownership", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual" }).pipe(Effect.scoped)
        yield* sql.unsafe(`DROP ROLE IF EXISTS ${role}`).unprepared
        yield* sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'rows'`).unprepared
        yield* sql.unsafe(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`).unprepared
        yield* sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`).unprepared
        yield* sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`).unprepared
        yield* sql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`).unprepared
        const asRole = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => effect.pipe(Effect.provide(postgresLayer(rowsOnlyUrl())))
        const applied = yield* Effect.exit(asRole(makeEngine(library, { history: libraryHistory, clock: "virtual" }).pipe(Effect.scoped)))
        const checked = yield* Effect.exit(asRole(Effect.scoped(Effect.gen(function*() {
          const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual", startup: "check" })
          return yield* engine.run({ action: "registerMember", actor: desk, input: { name: "Dee", email: "dee@example.com" } })
        }))))
        yield* sql.unsafe(`DROP OWNED BY ${role}`).unprepared
        yield* sql.unsafe(`DROP ROLE ${role}`).unprepared
        expect(failure(applied)).toMatch(/permission denied|must be owner/)
        expect(failure(checked)).toBe("succeeded")
        expect(Exit.isSuccess(checked) && checked.value.outcome.ok).toBe(true)
      }))
  })
})
