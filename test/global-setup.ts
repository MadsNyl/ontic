/**
 * One temp root per test run: TMPDIR points into it, so every temp directory
 * the tests and the CLI make (PGlite directories, disposable copies) lands
 * there. At the end the run fails if anything is left in it, or if it left
 * databases or schemas on the test Postgres; the root is removed either way.
 */
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { postgresLayer } from "../src/postgres/layers.ts"

const url = process.env["ONTIC_TEST_DATABASE_URL"]

/** Databases on the server and schemas in the test database (none of Postgres' own). */
const postgresObjects = async (): Promise<ReadonlyArray<string>> => {
  if (!url) return []
  const rows = await Effect.runPromise(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const databases = yield* sql.unsafe<{ x: string }>(`SELECT 'database ' || datname AS x FROM pg_database`).unprepared
    const schemas = yield* sql.unsafe<{ x: string }>(`SELECT 'schema ' || nspname AS x FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'`).unprepared
    return [...databases, ...schemas].map((r) => r.x)
  }).pipe(Effect.provide(postgresLayer(url)), Effect.orDie))
  return rows
}

export default async function setup() {
  const root = mkdtempSync(join(tmpdir(), "ontic-test-run-"))
  for (const k of ["TMPDIR", "TMP", "TEMP"]) process.env[k] = root
  const before = new Set(await postgresObjects())
  return async () => {
    const left = readdirSync(root)
    rmSync(root, { recursive: true, force: true })
    const added = (await postgresObjects()).filter((x) => !before.has(x))
    const problems = [
      ...(left.length ? [`${left.length} temp entr${left.length === 1 ? "y" : "ies"} left: ${left.join(", ")}`] : []),
      ...(added.length ? [`left on Postgres: ${added.join(", ")}`] : [])
    ]
    if (problems.length) throw new Error(`The test run did not clean up after itself: ${problems.join("; ")}`)
  }
}
