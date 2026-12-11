/**
 * Confirming review, item 9: the first engine to register its lock key wins,
 * atomically. Registration takes a bootstrap lock fixed per storage prefix,
 * inserts the key only if none is there, and reads it back: an engine with
 * another key, racing it, waits and is then refused. Postgres only (two
 * connections).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Exit, Fiber } from "effect"
import { SqlClient } from "effect/sql"
import { makeEngine, names, postgresLayer } from "./lib.ts"
import { DATABASE_URL, DbLive, library, libraryHistory, resetSchema } from "./support.ts"

describe.skipIf(!DATABASE_URL)("registering the lock key (review 2, item 9)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a second key waits for the first registration and is refused, not written over it", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        const n = names({ prefix: "lib", lockKey: 1 })
        yield* sql.unsafe(`CREATE TABLE ${n.meta} (key text PRIMARY KEY, value text NOT NULL)`)
        // Another process is registering key 1: it holds the bootstrap lock, its insert not yet committed.
        const other = yield* Effect.forkChild(sql.withTransaction(Effect.gen(function*() {
          yield* sql.unsafe(`SELECT pg_advisory_xact_lock(${n.bootstrapLockKey})`).unprepared
          yield* sql.unsafe(`INSERT INTO ${n.meta} (key, value) VALUES ('lock_key', '1')`).unprepared
          yield* Effect.sleep("1500 millis")
        })))
        yield* Effect.sleep("300 millis")
        const started = yield* Effect.exit(
          makeEngine(library, { history: libraryHistory, clock: "virtual", storage: { prefix: "lib", lockKey: 2 } }).pipe(Effect.scoped, Effect.provide(postgresLayer(DATABASE_URL!)))
        )
        yield* Fiber.join(other)
        expect(Exit.isFailure(started) ? String(started.cause) : "succeeded").toMatch(/lock key 1/)
        const stored = yield* sql.unsafe<{ value: string }>(`SELECT value FROM ${n.meta} WHERE key = 'lock_key'`).unprepared
        expect(stored.map((r) => r.value)).toEqual(["1"])
      }).pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())))
  })
})
