// @effect-diagnostics globalConsole:off
/**
 * `ontic migrate [--dry-run [--disposable]] [--db <PGlite dir>]`: bring a
 * database to the current spec version. Postgres when the configured URL
 * variable (default DATABASE_URL) is set, else the PGlite directory given
 * (default: the config's `database.pglite`).
 *
 * A dry run plans and then applies the whole migration (structural SQL,
 * data step, readback) inside a transaction that is always rolled back: it
 * touches nothing, and when it says the migration applies, the apply will
 * succeed on the same data. It still consumes sequence numbers (outbox ids)
 * on the real database, as rolled-back inserts do in Postgres; `--disposable`
 * validates on a copy instead and leaves nothing behind. A PGlite directory
 * that does not exist is refused (opening it would create a database).
 */
import { Effect, type Layer } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { SpecHistory } from "../migrate.ts"
import { names } from "../sql/names.ts"
import { pgliteLayer, postgresLayer } from "../postgres/layers.ts"
import { applyMigration, dryRunMigration, formatPlan, type MigrationOptions } from "../postgres/migrator.ts"
import { withStorage } from "../postgres/storage.ts"
import { at, type LoadedConfig } from "./config.ts"

export const runMigrate = async (
  config: LoadedConfig,
  history: SpecHistory,
  options: { readonly dryRun: boolean; readonly disposable?: boolean; readonly dataDir?: string }
): Promise<boolean> => {
  const spec = config.spec
  const storage = withStorage(config.storage ?? {})
  const migrationOptions: MigrationOptions = { clock: config.clock ?? "wall", ...(config.newId ? { newId: config.newId } : {}) }
  const runOn = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>, layer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>) =>
    Effect.runPromise(effect.pipe(storage, Effect.provide(layer), Effect.orDie) as Effect.Effect<A>)

  // A database already at this version has nothing to migrate: said, and not a failure.
  const upToDate = (message: string | undefined) => message !== undefined && /already at v\d+$/.test(message)
  const dryRun = Effect.map(dryRunMigration(spec, history, migrationOptions), (r) => ({
    text: upToDate(r.error) ? r.error! : [
      ...(r.plan ? [formatPlan(r.plan)] : []),
      r.applied
        ? `\nApplied in a transaction that was then rolled back: the structural SQL, the data step and the readback all succeed on this data.`
        : `\nThe migration would not apply: ${r.error ?? "unknown error"}`
    ].join("\n"),
    ok: r.applied || upToDate(r.error)
  }))
  const apply = applyMigration(spec, history, migrationOptions).pipe(
    Effect.map((plan) => ({ text: formatPlan(plan), ok: true })),
    Effect.catchTag("MigrationError", (e) => Effect.succeed({ text: e.message, ok: upToDate(e.message) }))
  )

  const urlEnv = config.database?.urlEnv ?? "DATABASE_URL"
  const url = process.env[urlEnv]
  const dataDir = options.dataDir ?? (config.database?.pglite ? at(config.root, config.database.pglite) : undefined)
  if (!url && (!dataDir || !existsSync(join(dataDir, "PG_VERSION")))) {
    console.log(dataDir ? `There is no PGlite database at ${dataDir} (set ${urlEnv} for Postgres)` : `No database: set ${urlEnv}, give --db <PGlite dir>, or set database.pglite in the config`)
    return false
  }

  if (options.dryRun && options.disposable) {
    // Validate by applying for real on a throwaway copy, so even what a rolled-back dry run leaves behind
    // (sequence numbers it consumed) is not left on the database.
    if (!url) {
      const copy = join(mkdtempSync(join(tmpdir(), "ontic-dry-")), "data")
      cpSync(dataDir!, copy, { recursive: true })
      try {
        const r = await runOn(apply, pgliteLayer({ dataDir: copy }))
        console.log(`${r.text}\n\n${r.ok ? "Applied on a disposable copy" : "Failed on a disposable copy"} (${copy}, now removed); ${dataDir} is untouched.`)
        return r.ok
      } finally {
        rmSync(dirname(copy), { recursive: true, force: true })
      }
    }
    // Postgres: CREATE DATABASE … TEMPLATE …, from the `postgres` database; it needs no other session on the source.
    const source = new URL(url)
    const name = decodeURIComponent(source.pathname.replace(/^\//, ""))
    const scratch = names(config.storage ?? {}).dryRunDatabase(name, randomUUID().slice(0, 8))
    const admin = new URL(url)
    admin.pathname = "/postgres"
    const onAdmin = (statement: string) => runOn(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement).unprepared), postgresLayer(admin.toString()))
    try {
      await onAdmin(`CREATE DATABASE "${scratch}" TEMPLATE "${name}"`)
    } catch (e) {
      console.log(`Could not copy ${name} (another session is connected to it? stop the application first): ${String(e)}`)
      return false
    }
    try {
      const copy = new URL(url)
      copy.pathname = `/${scratch}`
      const r = await runOn(apply, postgresLayer(copy.toString()))
      console.log(`${r.text}\n\n${r.ok ? "Applied on a disposable copy" : "Failed on a disposable copy"} (${scratch}, now dropped); ${name} is untouched.`)
      return r.ok
    } finally {
      await onAdmin(`DROP DATABASE IF EXISTS "${scratch}"`).catch(() => undefined)
    }
  }
  const layer = url ? postgresLayer(url) : pgliteLayer({ dataDir: dataDir! })
  const result = await runOn(options.dryRun ? dryRun : apply, layer)
  console.log(result.text)
  return result.ok
}
