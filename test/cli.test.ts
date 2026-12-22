/**
 * Ported from Rally's diff-cli.test.ts (QA2 F102, F103) and
 * migrate-cli.test.ts (review F89, QA4 F118): the lint of `uses`, diff
 * normalisation, and the `ontic` commands on the library example, run
 * in-process (loadConfig + runCli) with the output captured. Commands that
 * write work on a temp copy of the snapshots; `ontic migrate` on a temp
 * PGlite directory holding the v1 world (never the example's ./data).
 */
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { copyFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/cli/main.ts"
import { type LoadedConfig, loadConfig } from "../src/cli/config.ts"
import { ddl, diffSpecs, fingerprints, lint, names, type Ontology, pgliteLayer, setMeta, snapshot, type Store, timersDdl, withStorage, writeWorld } from "./lib.ts"
import { library, libraryHistory, v1, v1World } from "./support.ts"
import example from "../examples/library/ontic.config.ts"
import { tempDir } from "./temp.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const committedDir = join(root, "examples/library/snapshots")
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"))

let config: LoadedConfig
let databaseUrl: string | undefined
beforeAll(async () => {
  config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
  // `ontic migrate` uses Postgres when DATABASE_URL is set: these tests are about PGlite directories.
  databaseUrl = process.env["DATABASE_URL"]
  delete process.env["DATABASE_URL"]
})
afterAll(() => {
  if (databaseUrl !== undefined) process.env["DATABASE_URL"] = databaseUrl
})
afterEach(() => {
  vi.restoreAllMocks()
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

/** A temp copy of the committed snapshots; fingerprints recorded here (under vitest) unless `committedFingerprints`. */
const scratchSnapshots = (options: { readonly committedFingerprints?: boolean } = {}) => {
  const dir = tempDir("ontic-cli-")
  for (const file of ["v1.json", "v2.json", "fingerprints.json"]) copyFileSync(join(committedDir, file), join(dir, file))
  if (!options.committedFingerprints) writeFileSync(join(dir, "fingerprints.json"), JSON.stringify(fingerprints(library)))
  return dir
}

describe("lint and diff (F102)", () => {
  it("a rule or timer that uses an unknown parameter is a lint error", () => {
    const misspelt = { ...library, timers: { ...library.timers, holdLapses: { ...library.timers["holdLapses"]!, uses: ["holdDayz"] } } }
    expect(lint(misspelt).filter((f) => f.severity === "error").map((f) => f.message)).toEqual([expect.stringMatching(/holdLapses uses unknown parameter holdDayz/)])
    expect(lint(library).filter((f) => f.severity === "error")).toEqual([])
  })

  it("the diff treats state lists as sets, like the hash", () => {
    const reversed = {
      ...library,
      invariants: library.invariants.map((i) => (i.whenStates ? { ...i, whenStates: [...i.whenStates].reverse() } : i)),
      constraints: library.constraints.map((c) => ("whenStates" in c && c.whenStates ? { ...c, whenStates: [...c.whenStates].reverse() } : c))
    }
    expect(library.constraints.some((c) => "whenStates" in c && (c.whenStates?.length ?? 0) > 1)).toBe(true)
    expect(snapshot(reversed).hash).toBe(snapshot(library).hash)
    expect(diffSpecs(snapshot(library), snapshot(reversed))).toEqual([])
  })

  it("a parameter change names the rules and timers that read it", () => {
    const changed = { ...library, parameters: { ...library.parameters, holdDays: 5, maxLoansPlus: 8 } }
    const changes = diffSpecs(libraryHistory.snapshots[1]!, snapshot(changed))
    expect(changes.find((c) => c.subject === "holdDays")!.detail).toMatch(/holdLapses/)
    expect(changes.find((c) => c.subject === "maxLoansPlus")!.detail).toMatch(/loanLimit/)
  })
})

describe("ontic diff (F103)", () => {
  it("`ontic diff --raw 1 2` compares v1 with v2 and shows coverage apart from the raw diff", async () => {
    const { ok, out } = await ontic(["diff", "--raw", "1", "2"])
    expect(ok).toBe(true)
    expect(out).toMatch(/^Library v1 → v2 \(raw: before any migration's renames\)/)
    // Raw, the rename due → dueAt is an ambiguous removal and addition.
    expect(out).toMatch(/\[ambiguous\] Loan\.(due|dueAt)/)
    expect(out).toMatch(/Coverage by the 1→2 migration/)
    expect(out).toMatch(/0 errors/)
    expect(out).not.toMatch(/need a migration/)
  })

  it("`ontic diff 1 2` shows the diff as the migration renames it", async () => {
    const { ok, out } = await ontic(["diff", "1", "2"])
    expect(ok).toBe(true)
    expect(out).toMatch(/Library v1 → v2 \(as renamed by the migration: /)
    expect(out).not.toMatch(/\[ambiguous\] Loan\.due/)
    expect(out).toMatch(/\[needs-data\] Member\.tier/)
  })

  it("`ontic diff` defaults to the previous version against the current spec", async () => {
    const { ok, out } = await ontic(["diff"])
    expect(ok).toBe(true)
    expect(out).toMatch(/^Library v1 → v2/)
  })

  it("without a migration, changes that need data fail the diff", async () => {
    const { ok, out } = await ontic(["diff", "1", "2"], { migrations: [] })
    expect(ok).toBe(false)
    expect(out).toMatch(/needs-data and ambiguous changes need a migration 1→2/)
  })

  it("refuses a snapshot whose body does not match its hash", async () => {
    const dir = scratchSnapshots()
    const edited = readJson(join(dir, "v1.json"))
    edited.constraints[0].message = "edited"
    writeFileSync(join(dir, "v1.json"), JSON.stringify(edited))
    await expect(ontic(["diff", "1", "2"], { snapshotDir: dir })).rejects.toThrow(/v1\.json cannot be used: v1's body hashes to/)
  })
})

describe("ontic lint", () => {
  it("passes on the library with fingerprints recorded under this toolchain", async () => {
    const { ok, out } = await ontic(["lint"], { snapshotDir: scratchSnapshots() })
    expect(out).toMatch(/lint: 0 errors/)
    expect(out).toMatch(/migrations: 1 declared, 0 errors/)
    expect(ok).toBe(true)
  })

  it("does not compare the committed fingerprints here (another toolchain), and fails rather than passing", async () => {
    const { ok, out } = await ontic(["lint"])
    expect(ok).toBe(false)
    expect(out).toMatch(/✗ migrations These fingerprints were recorded under another toolchain/)
    expect(out).toMatch(/migrations: 1 declared, 1 errors/)
  })

  it("stops at an untrusted snapshot directory: a tampered v1.json", async () => {
    const dir = scratchSnapshots()
    const tampered = readJson(join(dir, "v1.json"))
    tampered.entities.find((e: { name: string }) => e.name === "Loan").states.push("Lost")
    writeFileSync(join(dir, "v1.json"), JSON.stringify(tampered))
    const { ok, out } = await ontic(["lint"], { snapshotDir: dir })
    expect(ok).toBe(false)
    expect(out).toMatch(new RegExp(`✗ migrations: v1\\.json: v1's body hashes to [0-9a-f]+, not to its recorded hash ${v1.hash}`))
    expect(out).toMatch(/migrations: not checked: the recorded snapshots cannot be trusted/)
    // Nothing else is linted over a history that cannot be trusted.
    expect(out).not.toMatch(/migrations: \d+ declared/)
  })

  it("stops at a snapshot file that records another version", async () => {
    const dir = scratchSnapshots()
    copyFileSync(join(dir, "v1.json"), join(dir, "v3.json"))
    const { ok, out } = await ontic(["lint"], { snapshotDir: dir })
    expect(ok).toBe(false)
    expect(out).toMatch(/v3\.json records version 1/)
    expect(out).toMatch(/migrations: not checked/)
  })

  it("finds a spec changed since its snapshot without a new version", async () => {
    const changed = { ...library, parameters: { ...library.parameters, holdDays: 5 } }
    const { ok, out } = await ontic(["lint"], { spec: changed, snapshotDir: scratchSnapshots() })
    expect(ok).toBe(false)
    expect(out).toMatch(/the spec changed since v2\.json/)
  })

  it("finds a missing fingerprints.json and a migration that does not cover its diff", async () => {
    const dir = tempDir("ontic-cli-")
    for (const file of ["v1.json", "v2.json"]) copyFileSync(join(committedDir, file), join(dir, file))
    const { ok, out } = await ontic(["lint"], { snapshotDir: dir, migrations: [{ ...config.migrations![0]!, backfill: {} }] })
    expect(ok).toBe(false)
    expect(out).toMatch(/no fingerprints\.json; run `ontic snapshot`/)
    expect(out).toMatch(/✗ migration 1→2 \[Member\.tier\]/)
  })
})

describe("ontic snapshot", () => {
  it("refuses fingerprints recorded under another toolchain, unless told to accept code changes", async () => {
    const dir = scratchSnapshots({ committedFingerprints: true })
    const refused = await ontic(["snapshot"], { snapshotDir: dir })
    expect(refused.ok).toBe(false)
    expect(refused.out).toMatch(/another toolchain/)
    expect(refused.out).toMatch(/snapshot refused: nothing written/)
    expect(readFileSync(join(dir, "fingerprints.json"), "utf8")).toBe(readFileSync(join(committedDir, "fingerprints.json"), "utf8"))
    const accepted = await ontic(["snapshot", "--accept-code-changes"], { snapshotDir: dir })
    expect(accepted.ok).toBe(true)
    expect(readJson(join(dir, "fingerprints.json"))).toEqual(fingerprints(library))
    // Recorded under this toolchain, they now lint.
    expect((await ontic(["lint"], { snapshotDir: dir })).ok).toBe(true)
  })

  it("records a new version beside the old ones, leaving them as they were", async () => {
    const dir = scratchSnapshots()
    const v3: Ontology = { ...library, version: 3, parameters: { ...library.parameters, holdDays: 5 } }
    const { ok, out } = await ontic(["snapshot"], { spec: v3, snapshotDir: dir })
    expect(ok).toBe(true)
    expect(out).toMatch(/wrote .*v3\.json \(v3, hash [0-9a-f]+\)/)
    expect(readJson(join(dir, "v3.json"))).toEqual(JSON.parse(JSON.stringify(snapshot(v3))))
    expect(readJson(join(dir, "v2.json"))).toEqual(readJson(join(committedDir, "v2.json")))
    expect(readJson(join(dir, "fingerprints.json")).version).toBe(3)
  })
})

describe("ontic migrate (F89, QA4 F118)", () => {
  // The example's storage names (prefix `library`), as its config gives them to `ontic migrate`.
  const storage = example.storage ?? {}
  const n = names(storage)
  let pristine: string

  /** The v1 world in a PGlite directory, as examples/library/scripts/install-v1.ts leaves it. */
  const installV1 = (dataDir: string) =>
    Effect.gen(function*() {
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
    }).pipe(withStorage(storage), Effect.provide(pgliteLayer({ dataDir })), Effect.orDie)

  const read = <A extends object>(dataDir: string, query: string) =>
    Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(query).unprepared).pipe(Effect.provide(pgliteLayer({ dataDir })), Effect.orDie))
  const metaOf = async (dataDir: string) => new Map((await read<{ key: string; value: string }>(dataDir, `SELECT key, value FROM ${n.meta}`)).map((r) => [r.key, r.value]))
  const copyOfV1 = () => {
    const dir = join(tempDir("ontic-v1-"), "data")
    cpSync(pristine, dir, { recursive: true })
    return dir
  }

  beforeAll(async () => {
    pristine = join(tempDir("ontic-v1-"), "data")
    await Effect.runPromise(installV1(pristine))
  })

  it("a dry run on a PGlite directory that does not exist refuses and creates nothing", async () => {
    const dir = join(tempDir("ontic-"), "nothing-here")
    const { ok, out } = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(ok).toBe(false)
    expect(out).toMatch(/There is no PGlite database at/)
    expect(existsSync(dir)).toBe(false)
  })

  it("--dry-run plans and applies in a transaction that is rolled back", async () => {
    const dir = copyOfV1()
    const { ok, out } = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(out).toMatch(/rolled back/)
    expect(ok).toBe(true)
    expect((await metaOf(dir)).get("spec_version")).toBe("1")
  })

  it("--dry-run --disposable applies on a copy and leaves the original untouched", async () => {
    const dir = copyOfV1()
    const { ok, out } = await ontic(["migrate", "--dry-run", "--disposable", "--db", dir])
    expect(out).toMatch(/Applied on a disposable copy/)
    expect(ok).toBe(true)
    const meta = await metaOf(dir)
    expect(meta.get("spec_version")).toBe("1")
    expect(meta.get("spec_hash")).toBe(v1.hash)
  })

  it("creates the schema on an empty database, after a dry run that leaves it empty (#7)", async () => {
    const dir = join(tempDir("ontic-empty-"), "data")
    await Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`SELECT 1`).unprepared).pipe(Effect.provide(pgliteLayer({ dataDir: dir })), Effect.orDie))
    const tables = () => read<{ name: string }>(dir, `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`)
    const dry = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(dry.out).toMatch(/The database is empty: migrate creates the Library v2 schema/)
    expect(dry.ok).toBe(true)
    expect(await tables()).toEqual([])
    const created = await ontic(["migrate", "--db", dir])
    expect(created.out).toMatch(/Created the Library v2 schema on the empty database/)
    expect(created.ok).toBe(true)
    const meta = await metaOf(dir)
    expect(meta.get("spec_version")).toBe("2")
    expect(meta.get("spec_hash")).toBe(snapshot(library).hash)
    expect((await ontic(["migrate", "--db", dir])).out).toMatch(/The database is already at v2/)
  })

  it("applies: the database is stamped v2 and holds the migrated world", async () => {
    const dir = copyOfV1()
    const { ok } = await ontic(["migrate", "--db", dir])
    expect(ok).toBe(true)
    const meta = await metaOf(dir)
    expect(meta.get("spec_version")).toBe("2")
    expect(meta.get("spec_hash")).toBe(snapshot(library).hash)
    const members = await read<{ id: string; tier: string }>(dir, `SELECT id, tier FROM member ORDER BY id`)
    expect(members).toEqual([{ id: "member-1", tier: "Plus" }, { id: "member-2", tier: "Standard" }, { id: "member-3", tier: "Standard" }])
    const holds = await read<{ state: string }>(dir, `SELECT state FROM hold`)
    expect(holds.map((h) => h.state)).toEqual(["Lapsed"])
    // Applied once: a second run has nothing to apply, says so, succeeds and changes nothing.
    const again = await ontic(["migrate", "--db", dir])
    expect(again.out).toMatch(/The database is already at v2/)
    expect(again.ok).toBe(true)
    const dry = await ontic(["migrate", "--dry-run", "--db", dir])
    expect(dry.out).toMatch(/already at v2/)
    expect(dry.ok).toBe(true)
    expect((await metaOf(dir)).get("spec_version")).toBe("2")
  })
})
