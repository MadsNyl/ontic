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
 * names the copy it could not drop). A PGlite directory whose postmaster.pid
 * says it is open (a running process's pid, PGlite's own placeholder pid -42,
 * or a file that cannot be read or names no process) is refused in every
 * mode before it is opened; one naming a process that is gone is warned about
 * and used. A PGlite directory that does not exist is refused (opening it
 * would create a database).
 */
import { Data, Effect, type Layer } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { SpecHistory } from "../migrate.ts"
import { type Names, names } from "../sql/names.ts"
import { type DriverMissing, pgliteLayer, postgresLayer } from "../postgres/layers.ts"
import { applyMigration, dryRunMigration, formatPlan, isFreshDatabase, type MigrationOptions, startup } from "../postgres/migrator.ts"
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

/** The pid PGlite writes into postmaster.pid while a process has the directory open: it names no process. */
const PGLITE_PID = -42

/**
 * What a PGlite directory's postmaster.pid says. `none`: there is no file. `stale`: it names a process
 * that is not running (one that ended without closing the database left it behind), so nothing has
 * the directory open. `open`: something has it open, or may have: the file names a running process
 * (or one of another user: EPERM), holds PGlite's placeholder pid (which names no process, so cannot
 * be told from a leftover), or cannot be read or does not name a process; `message` says which.
 */
type PidFile =
  | { readonly kind: "none" }
  | { readonly kind: "stale"; readonly pid: number }
  | { readonly kind: "open"; readonly message: string }

const readPidFile = (dir: string): PidFile => {
  const file = join(dir, "postmaster.pid")
  const refuse = (what: string, then: string) => ({
    kind: "open" as const,
    message: `✗ ${dir} ${what}. ${then} Nothing was run.`
  })
  const stopAnd = "Stop the process that uses the directory, then remove the file and run the command again."
  let contents: string
  try {
    contents = readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" }
    return refuse(`may be open: its postmaster.pid cannot be read (${(e as Error).message})`, stopAnd)
  }
  const first = (contents.split("\n")[0] ?? "").trim()
  if (first === String(PGLITE_PID)) {
    return refuse(
      `is open: its postmaster.pid is PGlite's (pid ${PGLITE_PID}), which PGlite writes while a process has the directory open`,
      `Stop the application that uses it, then run the command again. PGlite's file does not say which process has it open, and a process that ended without closing PGlite leaves the same file behind: remove it only when you are sure nothing has the directory open.`
    )
  }
  const pid = Number(first)
  if (!/^\d+$/.test(first) || !Number.isSafeInteger(pid) || pid < 1) {
    return refuse(`may be open: its postmaster.pid does not name a process (its first line is ${JSON.stringify(first)})`, stopAnd)
  }
  try {
    process.kill(pid, 0)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return { kind: "stale", pid }
    if (code !== "EPERM") return refuse(`may be open: its postmaster.pid names process ${pid}, which cannot be checked (${(e as Error).message})`, stopAnd)
  }
  return refuse(
    `is open: its postmaster.pid names process ${pid}, which is running`,
    `Stop it, then run the command again. (If that process does not use the directory, its pid was reused after the one that did ended: remove the file and run the command again.)`
  )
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

const staleWarning = (dir: string, pid: number) =>
  `Warning: ${dir} has a postmaster.pid naming process ${pid}, which is not running: a process that ended without closing the database left it behind. Nothing has the directory open; going ahead.`

/** Ends a dry run's transaction so what it did is rolled back. */
class RolledBack extends Data.TaggedError("RolledBack") {}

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
  const dryRunning = Effect.map(dryRunMigration(spec, history, migrationOptions), (r) => ({
    text: r.upToDate || upToDate(r.error) ? `The database is already at v${spec.version ?? 1}` : [
        ...(r.plan ? [formatPlan(r.plan)] : []),
        r.applied
          ? `\nApplied in a transaction that was then rolled back: the structural SQL, the data step and the readback all succeed on this data.`
          : `\nThe migration would not apply: ${r.error ?? "unknown error"}`
      ].join("\n"),
    ok: r.applied || upToDate(r.error)
  }))
  // One transaction: at the current version it only checks (and writes nothing); storage 0.1.0 does not upgrade is refused.
  const migrating = applyMigration(spec, history, migrationOptions).pipe(
    Effect.map((plan) => ({ text: formatPlan(plan), ok: true })),
    Effect.catchTag("MigrationError", (e) => Effect.succeed({ text: e.message, ok: upToDate(e.message) }))
  )
  // An empty database gets the schema the engine's startup "apply" creates (the same checks, the same stamp),
  // so an application whose engine starts with "check" can use this command as its migration step.
  const version = `${spec.name} v${spec.version ?? 1}`
  const creating = startup(spec, { history, mode: "apply", ...migrationOptions })
  const create = creating.pipe(
    Effect.as({ text: `Created the ${version} schema on the empty database`, ok: true }),
    Effect.catchTag("MigrationError", (e) => Effect.succeed({ text: e.message, ok: false }))
  )
  const tryCreate = Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(Effect.andThen(creating, Effect.fail(new RolledBack()))))
    .pipe(
      Effect.catchTag("RolledBack", () => Effect.succeed({ text: `The database is empty: migrate creates the ${version} schema (checked in a transaction that was then rolled back)`, ok: true })),
      Effect.catchTag("MigrationError", (e) => Effect.succeed({ text: `The database is empty, and migrate would not create the ${version} schema: ${e.message}`, ok: false }))
    )
  const whenFresh = <A, E, R>(fresh: Effect.Effect<A, E, R>, otherwise: Effect.Effect<A, E, R>) =>
    isFreshDatabase(spec, history, migrationOptions.adopt).pipe(
      // A history that cannot be trusted is refused by the migration itself, with its own message.
      Effect.catchTag("MigrationError", () => Effect.succeed(false)),
      Effect.flatMap((empty) => (empty ? fresh : otherwise))
    )
  const apply = whenFresh(create, migrating)
  const dryRun = whenFresh(tryCreate, dryRunning)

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
    // A directory another process has open (or may have) is refused in every mode, before it is
    // opened: a second writer, or files copied under a live one, are not a consistent database.
    // A file naming a process that is gone was left behind: warned about, and every mode goes ahead.
    const pidFile = readPidFile(target.dir)
    if (pidFile.kind === "open") {
      console.log(pidFile.message)
      return false
    }
    if (pidFile.kind === "stale") console.log(staleWarning(target.dir, pidFile.pid))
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
      // Checked closed above; checked again after the copy, on both: a directory opened while it was
      // being copied (PGlite writes its postmaster.pid then) gives a copy that cannot be trusted.
      const copy = join(mkdtempSync(join(tmpdir(), "ontic-dry-")), "data")
      try {
        cpSync(target.dir, copy, { recursive: true })
        const after = readPidFile(target.dir)
        if (after.kind === "open") {
          console.log(after.message)
          return false
        }
        if (readPidFile(copy).kind === "open") {
          console.log(`✗ ${target.dir} was opened while it was being copied: stop the application that uses it, then run the dry run again. Nothing was run.`)
          return false
        }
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
