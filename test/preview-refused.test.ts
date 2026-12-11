/**
 * Final review: 0.1.0 does not upgrade storage made by the unreleased
 * pre-0.1.0 preview. A stamped database whose Ontic bookkeeping is in any
 * other format than 0.1.0's (an entity table without created_seq, no row
 * sequence, no recorded lock_key, a rule constraint missing or without
 * Ontic's marker) is refused at startup and by `ontic migrate`, in every
 * mode, before anything changes. Adoption refuses such tables too.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { vi } from "vitest"
import { loadConfig } from "../src/cli/config.ts"
import { runCli } from "../src/cli/main.ts"
import { applyMigration, dryRunMigration, makeEngine, pgliteLayer, schemaOf } from "./lib.ts"
import { appSchemaAdapter, DbLive, dbState, installV1, library, libraryHistory, metaOf, N, resetSchema, v1 } from "./support.ts"
import { tempDir } from "./temp.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const PREVIEW = /created by an unreleased Ontic preview[\s\S]*recreate it or adopt its data with 0\.1\.0's adoption path/

const state = dbState
const rules = schemaOf(library, N).constraints.filter((c) => c.index)
const tables = (spec: Parameters<typeof schemaOf>[0]) => schemaOf(spec, N).tables.map((t) => t.name)

/** What a preview database lacks, one at a time and all together. */
const variants = {
  "an entity table without created_seq": (sql: SqlClient.SqlClient, spec = library as Parameters<typeof schemaOf>[0]) =>
    sql.unsafe(`ALTER TABLE "${tables(spec)[0]}" DROP COLUMN created_seq`).unprepared,
  "no recorded lock_key": (sql: SqlClient.SqlClient) => sql.unsafe(`DELETE FROM ${N.meta} WHERE key = 'lock_key'`).unprepared,
  "a rule constraint without Ontic's marker": (sql: SqlClient.SqlClient) =>
    sql.unsafe(`COMMENT ON CONSTRAINT "${rules[0]!.name}" ON "${rules[0]!.table}" IS NULL`).unprepared,
  "the preview's whole form": (sql: SqlClient.SqlClient) =>
    Effect.gen(function*() {
      // Rules as plain unique indexes named by the rule alone, no created_seq, no row sequence, no lock key.
      for (const c of rules) yield* sql.unsafe(`ALTER TABLE "${c.table}" DROP CONSTRAINT "${c.name}"`).unprepared
      yield* sql.unsafe(`CREATE UNIQUE INDEX barcode_is_unique ON copy (barcode)`).unprepared
      for (const t of tables(library)) yield* sql.unsafe(`ALTER TABLE "${t}" DROP COLUMN created_seq`).unprepared
      yield* sql.unsafe(`DROP SEQUENCE ${N.rowSequence}`).unprepared
      yield* sql.unsafe(`DELETE FROM ${N.meta} WHERE key = 'lock_key'`).unprepared
    })
}

/** A current library database (v2, seeded), then made to look like the preview's. */
const currentThen = (variant: keyof typeof variants) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* resetSchema
    yield* makeEngine(library, { history: libraryHistory, clock: "virtual", seed: "small" }).pipe(Effect.scoped)
    yield* variants[variant](sql)
  })

const start = Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual" }).pipe(Effect.scoped))

describe("storage in the preview's format is refused, and left as it was", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    for (const variant of Object.keys(variants) as Array<keyof typeof variants>) {
      it.effect(`at the current version: ${variant} (startup, apply, dry run)`, () =>
        Effect.gen(function*() {
          yield* currentThen(variant)
          const before = yield* state
          expect(failure(yield* start)).toMatch(PREVIEW)
          expect(yield* state).toEqual(before)
          expect(failure(yield* Effect.exit(applyMigration(library, libraryHistory)))).toMatch(PREVIEW)
          expect(yield* state).toEqual(before)
          const dry = yield* dryRunMigration(library, libraryHistory)
          expect(dry.applied).toBe(false)
          expect(dry.error).toMatch(PREVIEW)
          expect(yield* state).toEqual(before)
        }))
    }

    it.effect("at an older version: a v1 database without created_seq is refused, not migrated", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1()
        yield* variants["an entity table without created_seq"](sql, v1)
        const before = yield* state
        expect(failure(yield* start)).toMatch(PREVIEW)
        expect(yield* state).toEqual(before)
        expect(failure(yield* Effect.exit(applyMigration(library, libraryHistory)))).toMatch(PREVIEW)
        expect(yield* state).toEqual(before)
        expect((yield* dryRunMigration(library, libraryHistory)).error).toMatch(PREVIEW)
        expect(yield* state).toEqual(before)
      }))

    it.effect("a v1 database in 0.1.0's format migrates (the check is no obstacle)", () =>
      Effect.gen(function*() {
        yield* installV1()
        expect(failure(yield* start)).toBe("succeeded")
        expect((yield* metaOf).get("spec_version")).toBe("2")
      }))

    it.effect("adoption refuses tables whose rule constraints lack Ontic's marker, and stamps nothing", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* installV1(undefined, { unstamped: true })
        const rule = schemaOf(v1, N).constraints.find((c) => c.index)!
        yield* sql.unsafe(`COMMENT ON CONSTRAINT "${rule.name}" ON "${rule.table}" IS NULL`).unprepared
        const before = yield* state
        const r = yield* Effect.exit(makeEngine(library, { history: libraryHistory, clock: "virtual", adopt: appSchemaAdapter }).pipe(Effect.scoped))
        expect(failure(r)).toMatch(new RegExp(`Refusing to adopt[\\s\\S]*${rule.name}[\\s\\S]*marker`))
        expect(yield* state).toEqual(before)
      }))
  })
})

describe("ontic migrate on preview storage, and at the current version", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const ontic = async (argv: ReadonlyArray<string>) => {
    const config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
    const lines: Array<string> = []
    const log = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
    const err = vi.spyOn(console, "error").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
    try {
      return { ok: await runCli(argv, { ...config, storage: {} }), out: lines.join("\n") }
    } finally {
      log.mockRestore()
      err.mockRestore()
    }
  }
  const inDir = <A, E>(dir: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.runPromise(effect.pipe(Effect.provide(pgliteLayer({ dataDir: dir }))) as Effect.Effect<A>)
  const database = async (variant?: keyof typeof variants) => {
    const dir = join(tempDir("ontic-format-"), "data")
    await inDir(dir, Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* makeEngine(library, { history: libraryHistory, clock: "virtual", seed: "small" }).pipe(Effect.scoped)
      if (variant) yield* variants[variant](sql)
    }))
    return dir
  }

  for (const mode of [[], ["--dry-run"], ["--dry-run", "--disposable"]]) {
    it(`migrate ${mode.join(" ")} refuses preview storage and changes nothing`, async () => {
      const dir = await database("the preview's whole form")
      const before = await inDir(dir, state)
      const r = await ontic(["migrate", ...mode, "--db", dir])
      expect(r.ok).toBe(false)
      expect(r.out).toMatch(PREVIEW)
      expect(await inDir(dir, state)).toEqual(before)
    }, 120_000)
  }

  it("migrate at the current version, on 0.1.0's storage, says so and writes nothing", async () => {
    const dir = await database()
    const before = await inDir(dir, state)
    const r = await ontic(["migrate", "--db", dir])
    expect(r.ok).toBe(true)
    expect(r.out).toMatch(/already at v2/)
    expect(r.out).not.toMatch(/[Ss]torage upgraded/)
    expect(await inDir(dir, state)).toEqual(before)
  }, 120_000)

})
