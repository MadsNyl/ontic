// @effect-diagnostics globalConsole:off
/**
 * `ontic migrate [--dry-run [--disposable]] [--db <PGlite dir>]`: bring a
 * database to the current spec version. The PGlite directory given by `--db`
 * when there is one (it wins over the URL variable); else Postgres when the
 * configured URL variable (default DATABASE_URL) is set; else the config's
 * `database.pglite`. The output names the database it uses, and why.
 *
 * A dry run plans and then applies the whole migration (structural SQL,
 * data step, readback) inside a transaction that is always rolled back: it
 * touches nothing, and when it says the migration applies, the apply will
 * succeed on the same data. It still consumes sequence numbers (outbox ids)
 * on the real database, as rolled-back inserts do in Postgres; `--disposable`
 * validates on a copy instead and leaves nothing behind (and says so, or
 * names the copy it could not drop). A PGlite directory is copied only while
 * no PGlite has it open. A PGlite directory that does not exist is refused
 * (opening it would create a database).
 */
import { Effect, type Layer } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { SpecHistory } from "../migrate.ts"
import { type Names, names } from "../sql/names.ts"
import { type DriverMissing, pgliteLayer, postgresLayer } from "../postgres/layers.ts"
import { applyMigration, dryRunMigration, formatPlan, type MigrationOptions } from "../postgres/migrator.ts"
import { withStorage } from "../postgres/storage.ts"
import { at, type LoadedConfig } from "./config.ts"

/** Postgres truncates longer identifiers (NAMEDATALEN - 1). */
const MAX_IDENTIFIER_BYTES = 63

const bytes = (s: string) => Buffer.byteLength(s, "utf8")

/** A quoted identifier: any name, double quotes doubled. */
export const quoteIdentifier = (name: string) => `"${name.replace(/"/g, `""`)}"`

/**
 * The name of a disposable copy of database `source`: the storage's dry-run name, with the source's
 * part cut (at a character boundary) so the whole fits in 63 bytes; the prefix and the random suffix,
 * which keep it apart from other copies, are kept whole.
 */
export const dryRunDatabaseName = (n: Names, source: string, suffix: string): string => {
  const full = n.dryRunDatabase(source, suffix)
  const over = bytes(full) - MAX_IDENTIFIER_BYTES
  if (over <= 0) return full
  let cut = ""
  for (const ch of source) {
    if (bytes(cut + ch) > bytes(source) - over) break
    cut += ch
  }
  const bounded = n.dryRunDatabase(cut, suffix)
  if (bytes(bounded) > MAX_IDENTIFIER_BYTES) throw new Error(`The disposable copy's name ${bounded} is longer than ${MAX_IDENTIFIER_BYTES} bytes`)
  return bounded
}

/** What a database error says, from the innermost cause that has a message. */
const describe = (e: unknown): string => {
  const messages: Array<string> = []
  for (let at: unknown = e, depth = 0; at && depth < 10; at = (at as { cause?: unknown }).cause, depth++) {
    const message = (at as { message?: unknown }).message
    if (typeof message === "string" && message) messages.push(message)
  }
  return messages.at(-1) ?? String(e)
}

/** Host, port and database of a Postgres URL, without its credentials. */
const showUrl = (url: URL) => {
  const path = url.pathname.replace(/^\//, "")
  let database: string
  try {
    database = url.searchParams.get("dbname") ?? decodeURIComponent(path)
  } catch {
    database = path
  }
  return `${url.hostname}${url.port ? `:${url.port}` : ""}/${database}`
}

export const runMigrate = async (
  config: LoadedConfig,
  history: SpecHistory,
  options: { readonly dryRun: boolean; readonly disposable?: boolean; readonly dataDir?: string }
): Promise<boolean> => {
  const spec = config.spec
  const storage = withStorage(config.storage ?? {})
  const migrationOptions: MigrationOptions = { clock: config.clock ?? "wall", ...(config.newId ? { newId: config.newId } : {}) }
  const runOn = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>, layer: Layer.Layer<SqlClient.SqlClient, SqlError.SqlError | DriverMissing>) =>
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

  if (options.disposable && !options.dryRun) {
    console.log(`--disposable needs --dry-run: nothing was run`)
    return false
  }
  const urlEnv = config.database?.urlEnv ?? "DATABASE_URL"
  const url = process.env[urlEnv] || undefined
  // An explicit --db wins over the URL variable; the config's directory is used only when neither is given.
  const target: { readonly kind: "pglite"; readonly dir: string; readonly from: string } | { readonly kind: "postgres"; readonly url: string } | undefined =
    options.dataDir !== undefined
      ? { kind: "pglite", dir: resolve(options.dataDir), from: `--db${url ? `; ${urlEnv} is set and not used` : ""}` }
      : url
      ? { kind: "postgres", url }
      : config.database?.pglite
      ? { kind: "pglite", dir: at(config.root, config.database.pglite), from: `the config's database.pglite; ${urlEnv} is not set` }
      : undefined
  if (!target) {
    console.log(`No database: give --db <PGlite dir>, set ${urlEnv}, or set database.pglite in the config`)
    return false
  }
  if (target.kind === "pglite") {
    if (!existsSync(join(target.dir, "PG_VERSION"))) {
      console.log(`There is no PGlite database at ${target.dir} (${target.from})`)
      return false
    }
    console.log(`Database: PGlite at ${target.dir} (${target.from})`)
    // The disposable copy refuses an open directory (below); the dry run and the apply go ahead, warned:
    // a postmaster.pid is also what a process that ended without closing PGlite leaves behind.
    if (!options.disposable && existsSync(join(target.dir, "postmaster.pid"))) {
      console.log(`Warning: ${target.dir} has a postmaster.pid: another process may have this database open; stop it first. (A process that ended without closing PGlite leaves the file behind too; remove it only when nothing has the directory open.)`)
    }
  } else {
    let parsed: URL
    try {
      parsed = new URL(target.url)
    } catch {
      console.log(`${urlEnv} is not a URL (postgres://user@host:port/database)`)
      return false
    }
    console.log(`Database: Postgres ${showUrl(parsed)} (from ${urlEnv})`)
  }

  if (options.dryRun && options.disposable) {
    // Validate by applying for real on a throwaway copy, so even what a rolled-back dry run leaves behind
    // (sequence numbers it consumed) is not left on the database.
    if (target.kind === "pglite") {
      // PGlite writes postmaster.pid into its directory while it has it open (and removes it on close):
      // files copied under a live writer are not a consistent database.
      const lock = join(target.dir, "postmaster.pid")
      const open = () => {
        console.log(`${target.dir} is open (it has a postmaster.pid): stop the application that uses it, then run the dry run again. A process that ended without closing PGlite leaves the file behind too; remove it only when nothing has the directory open.`)
        return false
      }
      if (existsSync(lock)) return open()
      const copy = join(mkdtempSync(join(tmpdir(), "ontic-dry-")), "data")
      try {
        cpSync(target.dir, copy, { recursive: true })
        // Opened while it was being copied: the copy cannot be trusted.
        if (existsSync(lock) || existsSync(join(copy, "postmaster.pid"))) return open()
        const r = await runOn(apply, pgliteLayer({ dataDir: copy }))
        console.log(`${r.text}\n\n${r.ok ? "Applied on a disposable copy" : "Failed on a disposable copy"} (${copy}, now removed); ${target.dir} is untouched.`)
        return r.ok
      } finally {
        rmSync(dirname(copy), { recursive: true, force: true })
      }
    }
    // Postgres: CREATE DATABASE … TEMPLATE …, from the `postgres` database; it needs no other session on the source.
    // The source's name as the server resolves it (the URL's path, a dbname parameter, or the default).
    const current = await runOn(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ readonly name: string }>(`SELECT current_database() AS name`).unprepared), postgresLayer(target.url))
    const name = current[0]!.name
    const scratch = dryRunDatabaseName(names(config.storage ?? {}), name, randomUUID().slice(0, 8))
    const on = (database: string) => {
      const u = new URL(target.url)
      u.searchParams.delete("dbname")
      u.pathname = `/${encodeURIComponent(database)}`
      return u.toString()
    }
    const onAdmin = (statement: string) => runOn(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement).unprepared), postgresLayer(on("postgres")))
    try {
      await onAdmin(`CREATE DATABASE ${quoteIdentifier(scratch)} TEMPLATE ${quoteIdentifier(name)}`)
    } catch (e) {
      console.log(`Could not copy ${name} (another session is connected to it? stop the application first): ${describe(e)}`)
      return false
    }
    let result: { readonly text: string; readonly ok: boolean } | undefined
    let failure: unknown
    try {
      result = await runOn(apply, postgresLayer(on(scratch)))
    } catch (e) {
      failure = e
    }
    let cleanup: string
    let dropped = true
    try {
      await onAdmin(`DROP DATABASE IF EXISTS ${quoteIdentifier(scratch)}`)
      cleanup = `dropped ${scratch}`
    } catch (e) {
      dropped = false
      cleanup = `could not drop the disposable copy ${scratch}: ${describe(e)}. Drop it by hand: DROP DATABASE ${quoteIdentifier(scratch)};`
    }
    if (!result) {
      console.log(`Failed on a disposable copy (${cleanup}); ${name} is untouched.`)
      throw failure
    }
    console.log(`${result.text}\n\n${result.ok ? "Applied on a disposable copy" : "Failed on a disposable copy"} (${cleanup}); ${name} is untouched.`)
    return result.ok && dropped
  }
  const layer = target.kind === "postgres" ? postgresLayer(target.url) : pgliteLayer({ dataDir: target.dir })
  const result = await runOn(options.dryRun ? dryRun : apply, layer)
  console.log(result.text)
  return result.ok
}
