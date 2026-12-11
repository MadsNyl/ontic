/**
 * Pre-publish review of `ontic` (the command line): every argument is parsed
 * and validated before any database is opened (unknown flags, missing, empty
 * and malformed values, counts that are not whole numbers from 1 up,
 * unexpected positionals, invalid combinations), an explicit `--db` wins over
 * the URL variable, every `migrate` mode refuses a PGlite directory whose
 * postmaster.pid says it is open (a running pid, PGlite's -42, or a file that
 * names no process) and warns about a stale one, and `migrate --dry-run
 * --disposable` on Postgres quotes and bounds the copy's name and reports
 * whether it was dropped.
 *
 * In-process (loadConfig + runCli, console.log captured), on temp PGlite
 * directories holding the v1 library world; the Postgres cases run when
 * ONTIC_TEST_DATABASE_URL is set, on databases of their own on that server.
 */
import { PGlite } from "@electric-sql/pglite"
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { parseArgs, runCli } from "../src/cli/main.ts"
import { type LoadedConfig, loadConfig } from "../src/cli/config.ts"
import { ddl, names, pgliteLayer, postgresLayer, setMeta, type Store, timersDdl, withStorage, writeWorld } from "./lib.ts"
import { v1, v1World } from "./support.ts"
import example from "../examples/library/ontic.config.ts"
import { tempDir } from "./temp.ts"

/**
 * `postgresLayer` as the CLI builds it, with a hook a test can set to see (and act on) every URL the
 * CLI connects to; without a hook it is the real layer.
 */
const hooks = vi.hoisted(() => ({ onPostgres: undefined as ((url: string) => void) | undefined }))
vi.mock("../src/postgres/layers.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/postgres/layers.ts")>()
  return {
    ...real,
    postgresLayer: (url: string) => {
      hooks.onPostgres?.(url)
      return real.postgresLayer(url)
    }
  }
})

const root = fileURLToPath(new URL("..", import.meta.url))
const TEST_URL = process.env["ONTIC_TEST_DATABASE_URL"]

let config: LoadedConfig
let databaseUrl: string | undefined
beforeAll(async () => {
  config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
  databaseUrl = process.env["DATABASE_URL"]
  delete process.env["DATABASE_URL"]
})
afterAll(() => {
  if (databaseUrl !== undefined) process.env["DATABASE_URL"] = databaseUrl
  else delete process.env["DATABASE_URL"]
})
afterEach(() => {
  vi.restoreAllMocks()
  hooks.onPostgres = undefined
  delete process.env["DATABASE_URL"]
})

/** Run `ontic <argv>` in-process; what it printed, and whether it succeeded. */
const ontic = async (argv: ReadonlyArray<string>, overrides: Partial<LoadedConfig> = {}) => {
  const lines: Array<string> = []
  const log = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
  try {
    const ok = await runCli(argv, { ...config, ...overrides })
    return { ok, out: lines.join("\n") }
  } finally {
    log.mockRestore()
  }
}

// The example's storage names (prefix `library`), as its config gives them to `ontic migrate`.
const storage = example.storage ?? {}
const n = names(storage)

/** The v1 library world, as examples/library/scripts/install-v1.ts leaves it, on any database. */
const installV1 = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const world = v1World()
  yield* sql.withTransaction(Effect.gen(function*() {
    for (const statement of ddl(v1, n).statements) yield* sql.unsafe(statement)
    const store: Store = { seq: world.seq, tables: new Map(Object.entries(world.tables).map(([e, rows]) => [e, new Map(rows.map((r) => [r.id, r]))])) }
    yield* writeWorld(v1, undefined, store)
    for (const [key, value] of [["spec_version", "1"], ["spec_hash", v1.hash], ["now", String(world.now)], ["seq", String(world.seq)], ["lock_key", String(n.lockKey)]] as const) yield* setMeta(key, value)
    yield* sql.unsafe(timersDdl(n))
    for (const d of world.schedule) yield* sql.unsafe(`INSERT INTO ${n.timers} VALUES ($1, $2, $3, $4)`, [d.timer, d.entity, d.id, d.at])
  }))
}).pipe(withStorage(storage))

const query = <A extends object>(layer: ReturnType<typeof pgliteLayer>, statement: string) =>
  Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(statement).unprepared).pipe(Effect.provide(layer), Effect.orDie))
const versionOf = async (layer: ReturnType<typeof pgliteLayer>) =>
  (await query<{ value: string }>(layer, `SELECT value FROM ${n.meta} WHERE key = 'spec_version'`))[0]?.value

let pristine: string
beforeAll(async () => {
  pristine = join(tempDir("ontic-flags-"), "data")
  await Effect.runPromise(installV1.pipe(Effect.provide(pgliteLayer({ dataDir: pristine })), Effect.orDie))
})
/** The three ways to run `ontic migrate` on a directory. */
const MODES: ReadonlyArray<ReadonlyArray<string>> = [["migrate"], ["migrate", "--dry-run"], ["migrate", "--dry-run", "--disposable"]]

const copyOfV1 = () => {
  const dir = join(tempDir("ontic-flags-"), "data")
  cpSync(pristine, dir, { recursive: true })
  return dir
}

describe("argument errors are reported before any database is opened", () => {
  // DIR is a v1 copy; the config's own PGlite directory is a v1 copy too, so a flag that is dropped
  // and falls through to it is caught as well.
  const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, RegExp]> = [
    ["a misspelt flag", ["migrate", "--dryrun", "--db", "DIR"], /unknown flag --dryrun for `ontic migrate`.*valid: --dry-run, --disposable, --db <dir>/],
    ["--disposable without --dry-run", ["migrate", "--disposable", "--db", "DIR"], /--disposable needs --dry-run/],
    ["a valued flag at the end", ["migrate", "--dry-run", "--db"], /--db needs a value/],
    ["a valued flag followed by another flag", ["migrate", "--db", "--dry-run"], /--db needs a value/],
    ["an unexpected positional", ["migrate", "--db", "DIR", "now"], /unexpected argument "now" for `ontic migrate`/],
    ["a flag given twice", ["migrate", "--db", "DIR", "--db", "DIR"], /--db is given twice/],
    ["a flag of a command that takes none", ["scenarios", "--strict"], /unknown flag --strict for `ontic scenarios` \(it takes no flags\)/],
    ["a flag of another command", ["walk", "--depth", "3"], /unknown flag --depth for `ontic walk`.*valid: .*--walks <n>/],
    ["a non-numeric count", ["explore", "--depth", "deep"], /--depth needs a whole number from 1 to 9007199254740991, not "deep"/],
    ["a zero count", ["explore", "--depth", "0"], /--depth needs a whole number from 1 to 9007199254740991, not "0"/],
    ["a negative count", ["walk", "--walks", "-3"], /--walks needs a whole number from 1 to 9007199254740991, not "-3"/],
    ["a fractional count", ["walk", "--length", "2.5"], /--length needs a whole number from 1 to 9007199254740991, not "2\.5"/],
    ["a count in exponent notation", ["explore", "--max", "1e3"], /--max needs a whole number from 1 to 9007199254740991, not "1e3"/],
    ["a count past the safe integers", ["explore", "--depth", "9007199254740992"], /--depth needs a whole number from 1 to 9007199254740991, not "9007199254740992"/],
    ["an empty count", ["explore", "--samples", ""], /--samples needs a whole number from 1 to 9007199254740991, not ""/],
    ["a non-numeric fraction", ["walk", "--ticks", "often"], /--ticks needs a number from 0 to 1, not "often"/],
    ["a fraction above 1", ["walk", "--ticks", "1.5"], /--ticks needs a number from 0 to 1, not "1\.5"/],
    ["an empty --db", ["migrate", "--dry-run", "--db", ""], /--db needs a value, not an empty one \(--db <dir>\)/],
    ["a blank --seed", ["explore", "--seed", "  "], /--seed needs a value, not an empty one \(--seed <seed>\)/],
    ["an empty --steps", ["dump", "--steps", "", "--out", "world.json"], /--steps needs a value, not an empty one/],
    ["an empty version to diff", ["diff", ""], /an empty argument for `ontic diff`/],
    ["a third version to diff", ["diff", "1", "2", "3"], /unexpected argument "3" for `ontic diff`/],
    ["dump without its steps", ["dump", "--out", "world.json"], /`ontic dump` needs --steps <file>/]
  ]
  it.each(cases)("%s", async (_, argv, message) => {
    const dir = copyOfV1()
    const fallback = copyOfV1()
    const { ok, out } = await ontic(argv.map((a) => (a === "DIR" ? dir : a)), { database: { pglite: fallback } })
    expect(ok).toBe(false)
    expect(out).toMatch(message)
    expect(out).toMatch(/nothing was run/)
    // Nothing ran: no lint, no exploration, no migration on either directory.
    expect(out).not.toMatch(/lint:|states|rolled back|Applied|already at|There is no PGlite/)
    expect(await versionOf(pgliteLayer({ dataDir: dir }))).toBe("1")
    expect(await versionOf(pgliteLayer({ dataDir: fallback }))).toBe("1")
  })

  it("well-formed flags still run", async () => {
    expect(parseArgs("explore", ["--depth", "1", "--max", String(Number.MAX_SAFE_INTEGER), "--rng", "-5", "--samples", "1"])).not.toHaveProperty("errors")
    expect(parseArgs("walk", ["--ticks", "0", "--rng", "0"])).not.toHaveProperty("errors")
    expect(parseArgs("walk", ["--ticks", "1"])).not.toHaveProperty("errors")
    expect((await ontic(["explore", "--depth", "2", "--max", "5000"])).ok).toBe(true)
    expect((await ontic(["walk", "--walks", "3", "--length", "5", "--rng", "1", "--ticks", "0.5"])).ok).toBe(true)
  })

  it("bin: an empty --config is refused, and nothing is loaded", () => {
    let out = ""
    let status = 0
    try {
      execFileSync(process.execPath, [join(root, "src/cli/bin.ts"), "lint", "--config", ""], { cwd: root, encoding: "utf8", stdio: "pipe" })
    } catch (e) {
      const failure = e as { stdout: string; stderr: string; status: number }
      out = failure.stdout + failure.stderr
      status = failure.status
    }
    expect(status).toBe(1)
    expect(out).toMatch(/--config needs a value, not an empty one \(--config <file>\)/)
    expect(out).toMatch(/nothing was run/)
  })

  it("an explicit --db wins over the URL variable, and the output says which database is used", async () => {
    process.env["DATABASE_URL"] = "postgres://nobody@127.0.0.1:1/nowhere"
    const dir = copyOfV1()
    const { ok, out } = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(out).toMatch(new RegExp(`Database: PGlite at ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(--db; DATABASE_URL is set and not used\\)`))
    expect(out).toMatch(/rolled back/)
    expect(ok).toBe(true)
  })
})

describe("migrate refuses a PGlite directory a running PGlite has open", () => {
  it("in every mode, and copies it once it is closed", async () => {
    const dir = copyOfV1()
    const live = new PGlite(dir, { extensions: { btree_gist } })
    await live.query("SELECT 1")
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length
    const refused: Array<{ ok: boolean; out: string }> = []
    try {
      for (const mode of MODES) refused.push(await ontic([...mode, "--db", dir]))
    } finally {
      await live.close()
    }
    for (const r of refused) {
      expect(r.ok).toBe(false)
      expect(r.out).toMatch(/is open: its postmaster\.pid is PGlite's \(pid -42\)/)
      expect(r.out).toMatch(/stop the application that uses it/i)
      expect(r.out).toMatch(/nothing was run/i)
      expect(r.out).not.toMatch(/rolled back|Applied|already at/)
    }
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length).toBe(before)
    expect(await versionOf(pgliteLayer({ dataDir: dir }))).toBe("1")
    const copied = await ontic(["migrate", "--dry-run", "--disposable", "--db", dir])
    expect(copied.out).toMatch(/Applied on a disposable copy/)
    expect(copied.ok).toBe(true)
    expect(await versionOf(pgliteLayer({ dataDir: dir }))).toBe("1")
  })
})

describe.skipIf(!TEST_URL)("--dry-run --disposable on Postgres", () => {
  const urlOf = (database: string) => {
    const url = new URL(TEST_URL!)
    url.pathname = `/${encodeURIComponent(database)}`
    return url.toString()
  }
  const admin = () => postgresLayer(urlOf("postgres"))
  const quoted = (name: string) => `"${name.replace(/"/g, `""`)}"`
  const databases = async () => (await query<{ datname: string }>(admin(), `SELECT datname FROM pg_database`)).map((r) => r.datname)
  const withSource = async (name: string, body: (url: string) => Promise<void>) => {
    await query(admin(), `CREATE DATABASE ${quoted(name)}`)
    try {
      await Effect.runPromise(installV1.pipe(Effect.provide(postgresLayer(urlOf(name))), Effect.orDie))
      await body(urlOf(name))
    } finally {
      await query(admin(), `DROP DATABASE IF EXISTS ${quoted(name)}`)
    }
  }

  it("copies a source whose name holds a double quote and takes 63 bytes, and drops the copy", async () => {
    const head = `ontic "flags" ${randomUUID().slice(0, 8)} `
    // Two-byte characters up to the 63-byte limit, so the copy's name is cut inside the source's name.
    const name = head + "ø".repeat(Math.floor((63 - Buffer.byteLength(head)) / 2))
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63)
    const scratch: Array<string> = []
    hooks.onPostgres = (url) => {
      const db = decodeURIComponent(new URL(url).pathname.slice(1))
      if (db.includes("_dry_")) scratch.push(db)
    }
    await withSource(name, async (url) => {
      process.env["DATABASE_URL"] = url
      const { ok, out } = await ontic(["migrate", "--dry-run", "--disposable"])
      expect(out).toMatch(/Applied on a disposable copy/)
      expect(ok).toBe(true)
      expect(scratch.length).toBeGreaterThan(0)
      const copy = scratch[0]!
      expect(Buffer.byteLength(copy)).toBeLessThanOrEqual(63)
      expect(copy).toMatch(/_library_dry_[0-9a-f]{8}$/)
      expect(copy.startsWith(`ontic "flags"`)).toBe(true)
      expect(out).toContain(`dropped ${copy}`)
      expect(await databases()).not.toContain(copy)
      expect(await versionOf(postgresLayer(url))).toBe("1")
    })
  })

  it("a copy that cannot be dropped fails the command and is named for dropping by hand", async () => {
    const name = `ontic_flags_${randomUUID().slice(0, 8)}`
    let holding: Promise<unknown> | undefined
    let copy: string | undefined
    // A session left on the copy: DROP DATABASE waits for it, then fails.
    hooks.onPostgres = (url) => {
      const db = decodeURIComponent(new URL(url).pathname.slice(1))
      // Set before the session's own connection, which comes through this hook too.
      if (!db.includes("_dry_") || copy !== undefined) return
      copy = db
      holding = query(postgresLayer(url), `SELECT pg_sleep(8)`)
    }
    await withSource(name, async (url) => {
      process.env["DATABASE_URL"] = url
      try {
        const { ok, out } = await ontic(["migrate", "--dry-run", "--disposable"])
        expect(copy).toBeDefined()
        expect(out).toMatch(/Applied on a disposable copy/)
        expect(out).toMatch(/could not drop the disposable copy/)
        expect(out).toContain(`DROP DATABASE ${quoted(copy!)}`)
        expect(ok).toBe(false)
      } finally {
        await holding
        if (copy) await query(admin(), `DROP DATABASE IF EXISTS ${quoted(copy)}`)
      }
    })
  })
})

describe("migrate on a PGlite directory with a postmaster.pid (decision after review)", () => {
  /** The pid of a process that has exited (and been reaped): certainly not running. */
  const deadPid = () =>
    new Promise<number>((done, fail) => {
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" })
      child.on("error", fail)
      child.on("exit", () => done(child.pid!))
    })
  const withPid = (contents: string) => {
    const dir = copyOfV1()
    writeFileSync(join(dir, "postmaster.pid"), contents)
    return dir
  }

  it("a stale file (its process is gone) is warned about, and every mode goes ahead", async () => {
    const pid = await deadPid()
    const warning = new RegExp(`has a postmaster\\.pid naming process ${pid}, which is not running`)
    const dry = await ontic(["migrate", "--dry-run", "--db", withPid(`${pid}\n/some/data\n`)])
    expect(dry.out).toMatch(warning)
    expect(dry.out).toMatch(/rolled back/)
    expect(dry.ok).toBe(true)
    const disposableDir = withPid(`${pid}\n`)
    const disposable = await ontic(["migrate", "--dry-run", "--disposable", "--db", disposableDir])
    expect(disposable.out).toMatch(warning)
    expect(disposable.out).toMatch(/Applied on a disposable copy/)
    expect(disposable.ok).toBe(true)
    expect(await versionOf(pgliteLayer({ dataDir: disposableDir }))).toBe("1")
    const applyDir = withPid(`${pid}\n`)
    const applied = await ontic(["migrate", "--db", applyDir])
    expect(applied.out).toMatch(warning)
    expect(applied.ok).toBe(true)
    expect(await versionOf(pgliteLayer({ dataDir: applyDir }))).not.toBe("1")
    const closed = copyOfV1()
    expect((await ontic(["migrate", "--dry-run", "--db", closed])).out).not.toMatch(/postmaster/)
  })

  const refusals: ReadonlyArray<readonly [string, (dir: string) => void, RegExp]> = [
    ["a running process's pid", (dir) => writeFileSync(join(dir, "postmaster.pid"), `${process.pid}\n`), new RegExp(`is open: its postmaster\\.pid names process ${process.pid}, which is running`)],
    ["PGlite's placeholder pid (-42)", (dir) => writeFileSync(join(dir, "postmaster.pid"), "-42\n/pglite/data\n1796997096\n5432\n"), /is open: its postmaster\.pid is PGlite's \(pid -42\)/],
    ["a first line that is not a pid", (dir) => writeFileSync(join(dir, "postmaster.pid"), "not a pid\n"), /may be open: its postmaster\.pid does not name a process \(its first line is "not a pid"\)/],
    ["an empty file", (dir) => writeFileSync(join(dir, "postmaster.pid"), ""), /may be open: its postmaster\.pid does not name a process \(its first line is ""\)/],
    ["pid 0", (dir) => writeFileSync(join(dir, "postmaster.pid"), "0\n"), /may be open: its postmaster\.pid does not name a process/],
    ["a pid past the safe integers", (dir) => writeFileSync(join(dir, "postmaster.pid"), "99999999999999999999\n"), /may be open: its postmaster\.pid does not name a process/],
    ["a file that cannot be read", (dir) => mkdirSync(join(dir, "postmaster.pid")), /may be open: its postmaster\.pid cannot be read/]
  ]
  it.each(refusals)("%s is refused by migrate, --dry-run and --dry-run --disposable, before the database is opened", async (_, plant, message) => {
    const dir = copyOfV1()
    plant(dir)
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length
    for (const mode of MODES) {
      const { ok, out } = await ontic([...mode, "--db", dir])
      expect(ok).toBe(false)
      expect(out).toMatch(message)
      expect(out).toMatch(/stop/i)
      expect(out).toMatch(/nothing was run/i)
      expect(out).not.toMatch(/Warning|rolled back|Applied|already at/)
    }
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length).toBe(before)
    rmSync(join(dir, "postmaster.pid"), { recursive: true })
    expect(await versionOf(pgliteLayer({ dataDir: dir }))).toBe("1")
  })
})
