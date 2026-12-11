/**
 * Pre-publish review of `ontic` (the command line): every argument is parsed
 * and validated before any database is opened (unknown flags, missing and
 * non-numeric values, unexpected positionals, invalid combinations), an
 * explicit `--db` wins over the URL variable, and `migrate --dry-run
 * --disposable` copies only a closed PGlite directory and, on Postgres,
 * quotes and bounds the copy's name and reports whether it was dropped.
 *
 * In-process (loadConfig + runCli, console.log captured), on temp PGlite
 * directories holding the v1 library world; the Postgres cases run when
 * ONTIC_TEST_DATABASE_URL is set, on databases of their own on that server.
 */
import { PGlite } from "@electric-sql/pglite"
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { randomUUID } from "node:crypto"
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/cli/main.ts"
import { type LoadedConfig, loadConfig } from "../src/cli/config.ts"
import { ddl, names, pgliteLayer, postgresLayer, setMeta, type Store, timersDdl, withStorage, writeWorld } from "./lib.ts"
import { v1, v1World } from "./support.ts"
import example from "../examples/library/ontic.config.ts"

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
    for (const [key, value] of [["spec_version", "1"], ["spec_hash", v1.hash], ["now", String(world.now)], ["seq", String(world.seq)]] as const) yield* setMeta(key, value)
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
  pristine = join(mkdtempSync(join(tmpdir(), "ontic-flags-")), "data")
  await Effect.runPromise(installV1.pipe(Effect.provide(pgliteLayer({ dataDir: pristine })), Effect.orDie))
})
const copyOfV1 = () => {
  const dir = join(mkdtempSync(join(tmpdir(), "ontic-flags-")), "data")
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
    ["a non-numeric count", ["explore", "--depth", "deep"], /--depth needs a whole number, not "deep"/],
    ["a non-numeric fraction", ["walk", "--ticks", "often"], /--ticks needs a number from 0 to 1, not "often"/],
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
    expect((await ontic(["explore", "--depth", "2", "--max", "5000"])).ok).toBe(true)
    expect((await ontic(["walk", "--walks", "3", "--length", "5", "--rng", "1", "--ticks", "0.5"])).ok).toBe(true)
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

describe("--dry-run --disposable on PGlite copies only a closed directory", () => {
  it("refuses a directory a running PGlite has open, and copies it once it is closed", async () => {
    const dir = copyOfV1()
    const live = new PGlite(dir, { extensions: { btree_gist } })
    await live.query("SELECT 1")
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length
    let refused: { ok: boolean; out: string }
    try {
      refused = await ontic(["migrate", "--dry-run", "--disposable", "--db", dir])
    } finally {
      await live.close()
    }
    expect(refused.ok).toBe(false)
    expect(refused.out).toMatch(/is open \(it has a postmaster\.pid\)/)
    expect(refused.out).toMatch(/stop the application/)
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith("ontic-dry-")).length).toBe(before)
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

describe("migrate on a PGlite directory that may be open (decision after review)", () => {
  it("warns when it has a postmaster.pid, and goes ahead", async () => {
    const dir = copyOfV1()
    writeFileSync(join(dir, "postmaster.pid"), "-42\n")
    const dry = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(dry.out).toMatch(/another process may have this database open; stop it first/)
    expect(dry.out).toMatch(/rolled back/)
    expect(dry.ok).toBe(true)
    const closed = copyOfV1()
    expect((await ontic(["migrate", "--dry-run", "--db", closed])).out).not.toMatch(/another process may have/)
  })
})
