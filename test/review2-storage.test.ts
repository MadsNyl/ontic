/**
 * Confirming review, Blocker 2 and High 3: storage made by the preview
 * tarball is upgraded by what each object is (its definition, and Ontic's
 * marker on the objects it makes), planned in full before anything changes,
 * and checked against a fresh install afterwards; never by name alone. The
 * upgrade also runs when `ontic migrate` finds the database at the current
 * version. The preview database is a fixture made with the preview's own code.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { vi } from "vitest"
import { loadConfig } from "../src/cli/config.ts"
import { runCli } from "../src/cli/main.ts"
import { ddl, entity, f, makeEngine, names, type Ontology, pgliteLayer, snapshot } from "./lib.ts"
import { DbLive, expectCatalogParity, installPreview, library, libraryHistory, metaOf, N, previewStatements, resetSchema } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const indexes = (table: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ name: string }>(`SELECT i.relname AS name FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid WHERE t.relname = $1 AND NOT x.indisprimary ORDER BY 1`, [table]).unprepared).pipe(Effect.map((r) => r.map((x) => x.name)))

describe("the preview database (review 2, B2 and H3)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("engine startup at the same version brings it to a fresh install's catalog, with lock_key, created_seq and the schedule", () =>
      Effect.gen(function*() {
        yield* installPreview
        const sql = yield* SqlClient.SqlClient
        const before = (yield* sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${N.timers}`).unprepared)[0]!.n
        yield* makeEngine(library, { history: libraryHistory, clock: "virtual" })
        const { migrated, fresh } = yield* expectCatalogParity(library)
        expect(migrated).toEqual(fresh)
        expect((yield* metaOf).get("lock_key")).toBe(String(N.lockKey))
        expect((yield* sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${N.timers}`).unprepared)[0]!.n).toBe(before)
      }))
  })
})

describe("legacy objects are recognised by what they are (review 2, B2)", () => {
  const spec = (constraints: Ontology["constraints"]): Ontology => ({
    name: "Coll", namespace: "urn:coll:", version: 1, glossary: {}, taxonomy: {}, roles: {}, invariants: [], actions: {}, timers: {}, scenarios: [], seeds: {},
    entities: { Thing: entity({ fields: { a: f.text(), b: f.text() } }) }, constraints
  })
  /** Fresh tables, then each unique rule as the preview made it: a unique index named by the rule alone. */
  const legacy = (o: Ontology, previewIndexes: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* resetSchema
      for (const statement of ddl(o).statements) yield* sql.unsafe(statement)
      for (const c of o.constraints) yield* sql.unsafe(`ALTER TABLE thing DROP CONSTRAINT "${names().indexName(c.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase())}"`)
      for (const statement of previewIndexes) yield* sql.unsafe(statement)
      for (const [k, v] of [["spec_version", "1"], ["spec_hash", snapshot(o).hash], ["now", "0"], ["seq", "0"]]) yield* sql.unsafe(`INSERT INTO ${N.meta} VALUES ($1, $2)`, [k!, v!])
    })

    it.layer(DbLive, { timeout: 180_000 })((it) => {
      it.effect("rules foo and onticFoo: ontic_foo is foo's new name and onticFoo's old one; both rules survive, each on its column", () =>
        Effect.gen(function*() {
          const o = spec([
            { kind: "unique", name: "foo", entity: "Thing", fields: ["a"], message: "" },
            { kind: "unique", name: "onticFoo", entity: "Thing", fields: ["b"], message: "" }
          ])
          yield* legacy(o, [`CREATE UNIQUE INDEX foo ON thing (a)`, `CREATE UNIQUE INDEX ontic_foo ON thing (b)`])
          expect(failure(yield* Effect.exit(makeEngine(o, { clock: "virtual" })))).toBe("succeeded")
          const { migrated, fresh } = yield* expectCatalogParity(o)
          expect(migrated).toEqual(fresh)
        }))

      it.effect("an index of the application's that has the new name is not dropped: the upgrade refuses", () =>
        Effect.gen(function*() {
          const o = spec([{ kind: "unique", name: "foo", entity: "Thing", fields: ["a"], message: "" }])
          yield* legacy(o, [`CREATE UNIQUE INDEX foo ON thing (a)`, `CREATE INDEX ontic_foo ON thing (b)`])
          expect(failure(yield* Effect.exit(makeEngine(o, { clock: "virtual" })))).toMatch(/ontic_foo.*not Ontic's/)
          expect(yield* indexes("thing")).toEqual(["foo", "ontic_foo"])
        }))

      // Review 3 tightened this: an object with a name a rule needs that Ontic did not generate refuses the upgrade.
      it.effect("an index of the application's that has a rule's old name, but not its definition, is kept, and the upgrade refuses", () =>
        Effect.gen(function*() {
          const o = spec([{ kind: "unique", name: "foo", entity: "Thing", fields: ["a"], message: "" }])
          yield* legacy(o, [`CREATE INDEX foo ON thing (b)`])
          expect(failure(yield* Effect.exit(makeEngine(o, { clock: "virtual" })))).toMatch(/foo on thing is not Ontic's/)
          expect(yield* indexes("thing")).toEqual(["foo"])
        }))
    })
})

describe("ontic migrate at the current version upgrades preview storage (review 2, H3)", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const ontic = async (argv: ReadonlyArray<string>) => {
    const config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
    const lines: Array<string> = []
    const log = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
    try {
      return { ok: await runCli(argv, { ...config, storage: {} }), out: lines.join("\n") }
    } finally {
      log.mockRestore()
    }
  }
  const previewDir = async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "ontic-preview-")), "data")
    await Effect.runPromise(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* sql.withTransaction(Effect.forEach(previewStatements(), (s) => sql.unsafe(s).unprepared, { discard: true }))
    }).pipe(Effect.provide(pgliteLayer({ dataDir: dir }))))
    return dir
  }
  const uniqueIndexes = (dir: string) =>
    Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM pg_index x JOIN pg_class t ON t.oid = x.indrelid WHERE x.indisunique AND NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid) AND t.relname IN ('copy', 'loan', 'hold')`).unprepared).pipe(Effect.map((r) => r[0]!.n), Effect.provide(pgliteLayer({ dataDir: dir }))))

  it("--dry-run says what the storage upgrade would change and changes nothing", async () => {
    const dir = await previewDir()
    const r = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(r.out).toMatch(/already at v2/)
    expect(r.out).toMatch(/[Ss]torage[\s\S]*ontic_barcode_is_unique/)
    expect(r.ok).toBe(true)
    expect(await uniqueIndexes(dir)).toBe(3)
  }, 120_000)

  it("apply upgrades the storage and reports the version is current", async () => {
    const dir = await previewDir()
    const r = await ontic(["migrate", "--db", dir])
    expect(r.out).toMatch(/[Ss]torage[\s\S]*ontic_barcode_is_unique/)
    expect(r.out).toMatch(/already at v2/)
    expect(r.ok).toBe(true)
    expect(await uniqueIndexes(dir)).toBe(0)
    expect((await ontic(["migrate", "--db", dir])).out).not.toMatch(/[Ss]torage upgraded/)
  }, 120_000)
})
