/**
 * Confirming review, item 8: data adopted at the current version gets its
 * timer schedule (it used to keep an empty timers table, so nextDeadline and
 * the scheduler saw nothing pending).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { dueTimers, makeEngine, runScenario, snapshot, writeWorld, ddl } from "./lib.ts"
import { appSchemaAdapter, DbLive, library, libraryHistory, N, resetSchema } from "./support.ts"

describe("the schedule of adopted data (review 2, item 8)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("is filled when unstamped data is adopted at the current version", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        // A v2 world with a running loan (a pending deadline), stored by the application's own tool.
        const played = runScenario(library, library.scenarios.find((s) => s.name === "Borrow and return")!)
        const world = { ...played, store: runScenario(library, { ...library.scenarios[0]!, steps: library.scenarios[0]!.steps.slice(0, 1) }).store }
        yield* resetSchema
        for (const statement of ddl(library).statements) yield* sql.unsafe(statement)
        yield* sql.withTransaction(writeWorld(snapshot(library), undefined, world.store))
        yield* sql.unsafe(`INSERT INTO ${N.meta} (key, value) VALUES ('app_schema', 'library-2'), ('now', $1)`, [String(world.now)])
        const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual", adopt: appSchemaAdapter })
        const expected = dueTimers(library, world.store, Number.MAX_SAFE_INTEGER).map((d) => `${d.timer}:${d.id}:${d.at}`).sort()
        expect(expected.length).toBeGreaterThan(0)
        const stored = (yield* sql.unsafe<{ v: string }>(`SELECT timer || ':' || row_id || ':' || due_at AS v FROM ${N.timers}`).unprepared).map((r) => r.v).sort()
        expect(stored).toEqual(expected)
        expect(yield* engine.nextDeadline).toBe(Math.min(...dueTimers(library, world.store, Number.MAX_SAFE_INTEGER).map((d) => d.at)))
      }))
  })
})
