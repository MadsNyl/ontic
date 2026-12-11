/**
 * Decision after the review: adopting unstamped data, and keeping leftover
 * tables, compare them with a fresh install made in a scratch schema inside
 * the transaction. That needs CREATE on the database; without it the error
 * says so. Postgres only (PGlite has no permissions).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { makeEngine, postgresLayer } from "./lib.ts"
import { appSchemaAdapter, DATABASE_URL, DbLive, installV1, library, libraryHistory } from "./support.ts"

const role = `ontic_limited_${process.pid}`
const limitedUrl = () => {
  const url = new URL(DATABASE_URL!)
  url.username = role
  url.password = "limited"
  return url.toString()
}

describe.skipIf(!DATABASE_URL)("permissions for the catalog check (Postgres)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("adoption without CREATE on the database fails saying what permission it needs", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        const database = (yield* sql.unsafe<{ d: string }>(`SELECT current_database() AS d`).unprepared)[0]!.d
        yield* sql.unsafe(`DROP ROLE IF EXISTS ${role}`).unprepared
        yield* sql.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'limited'`).unprepared
        yield* sql.unsafe(`REVOKE CREATE ON DATABASE "${database}" FROM PUBLIC`).unprepared
        yield* sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`).unprepared
        yield* sql.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`).unprepared
        yield* sql.unsafe(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`).unprepared
        const started = yield* Effect.exit(
          makeEngine(library, { history: libraryHistory, clock: "virtual", adopt: appSchemaAdapter }).pipe(Effect.scoped, Effect.provide(postgresLayer(limitedUrl())))
        )
        yield* sql.unsafe(`DROP OWNED BY ${role}`).unprepared
        yield* sql.unsafe(`DROP ROLE ${role}`).unprepared
        yield* sql.unsafe(`GRANT CREATE ON DATABASE "${database}" TO PUBLIC`).unprepared
        expect(Exit.isFailure(started) ? String(started.cause) : "succeeded").toMatch(/needs permission to create a scratch schema.*GRANT CREATE ON DATABASE/)
      }))
  })
})
