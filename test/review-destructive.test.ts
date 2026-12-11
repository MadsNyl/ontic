/**
 * Pre-publish review, Blocker 2: startup and reset never reach objects
 * Ontic does not own. An unstamped database with tables of the spec's names
 * is refused unless those tables are exactly a fresh install (then they are
 * kept, not dropped); reset empties exactly the spec's tables, without
 * CASCADE, so Postgres refuses when something outside references them.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { ddl, makeEngine } from "./lib.ts"
import { DbLive, library, libraryHistory, N, resetSchema } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const exists = (relation: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = current_schema() AND c.relname = $1`, [relation]).unprepared).pipe(
    Effect.map((rows) => rows[0]!.n > 0)
  )

describe("destructive paths (review B2)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("an unstamped empty table of the spec's name, with a view on it, is refused, not dropped with CASCADE", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        yield* sql.unsafe(`CREATE TABLE member (id text PRIMARY KEY, nickname text)`)
        yield* sql.unsafe(`CREATE VIEW member_names AS SELECT nickname FROM member`)
        const started = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual" }))
        expect(failure(started)).toMatch(/member.*not .*Ontic|no version stamp|not a fresh install/i)
        expect(yield* exists("member_names")).toBe(true)
        expect(yield* exists("member")).toBe(true)
      }))

    it.effect("an unstamped empty fresh install of the spec is kept and stamped (objects on it survive)", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        for (const statement of ddl(library).statements) yield* sql.unsafe(statement)
        yield* sql.unsafe(`CREATE VIEW member_names AS SELECT name FROM member`)
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual" })
        expect(yield* exists("member_names")).toBe(true)
        const stamp = yield* sql.unsafe<{ value: string }>(`SELECT value FROM ${N.meta} WHERE key = 'spec_version'`).unprepared
        expect(stamp[0]?.value).toBe("2")
      }))

    it.effect("reset does not empty a table outside the spec that references one of its tables; it is refused", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual", seed: "small", allowReset: true })
        const member = (yield* sql.unsafe<{ id: string }>(`SELECT id FROM member ORDER BY id LIMIT 1`).unprepared)[0]!.id
        yield* sql.unsafe(`CREATE TABLE loyalty_card (id text PRIMARY KEY, member text NOT NULL REFERENCES member(id))`)
        yield* sql.unsafe(`INSERT INTO loyalty_card VALUES ('card-1', $1)`, [member])
        const reset = yield* Effect.exit(engine.reset("small"))
        expect(failure(reset)).toMatch(/loyalty_card|foreign key|referenc/i)
        expect((yield* sql.unsafe<{ id: string }>(`SELECT id FROM loyalty_card`).unprepared).map((r) => r.id)).toEqual(["card-1"])
      }))

    it.effect("reset still empties and reseeds the spec's own tables", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        const engine = yield* makeEngine(library, { history: libraryHistory, clock: "virtual", seed: "small", allowReset: true })
        yield* sql.unsafe(`INSERT INTO book (id, created_at, state, state_entered_at, title, author) VALUES ('extra', now(), '', now(), 'Extra', 'Someone')`)
        yield* engine.reset("tiny")
        const books = yield* sql.unsafe<{ title: string }>(`SELECT title FROM book`).unprepared
        expect(books.map((b) => b.title)).toEqual(["Dune"])
      }))
  })
})
