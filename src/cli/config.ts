/**
 * `ontic.config.ts`: what the CLI works on. Paths are relative to the config file.
 *
 * ```ts
 * import { defineConfig } from "ontic/cli"
 * import { library } from "./src/spec.ts"
 * import { migrations } from "./src/migrations.ts"
 *
 * export default defineConfig({ spec: library, migrations, snapshots: "./snapshots", database: { pglite: "./data" } })
 * ```
 */
import { readdirSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { Ontology } from "../define.ts"
import type { Migration, SpecHistory } from "../migrate.ts"
import type { StorageConfig } from "../sql/names.ts"
import { snapshotFindings, type SpecSnapshot } from "../version.ts"

export interface OnticConfig {
  /** The spec, as the application runs it. */
  readonly spec: Ontology
  /** Every migration declaration (`ontic/migrations`' `migration(...)`), in any order. */
  readonly migrations?: ReadonlyArray<Migration>
  /** Directory of the version snapshots (`v<N>.json`) and `fingerprints.json`. Default `./snapshots`. */
  readonly snapshots?: string
  readonly database?: {
    /** Environment variable holding a Postgres URL. Default `DATABASE_URL`. */
    readonly urlEnv?: string
    /** PGlite data directory used when that variable is not set (`ontic migrate`). */
    readonly pglite?: string
  }
  /** Names in the database (prefix, lock key), as the application's engine uses them. */
  readonly storage?: StorageConfig
  /** The engine's clock, as the application runs it (`ontic migrate` fires timers due by it). Default `wall`. */
  readonly clock?: "virtual" | "wall"
  /** Ids for rows a migration's repairs and timers create, as the application's engine makes them. */
  readonly newId?: (entity: string, seq: number) => string
  /**
   * Require a recorded snapshot of the current version (and its fingerprints)
   * in `ontic lint` even when no migrations are configured and none is
   * recorded yet. Default: required only once the spec is versioned.
   */
  readonly requireSnapshots?: boolean
  /** Defaults for `ontic explore` and `ontic walk` (flags override them). */
  readonly explore?: {
    readonly seed?: string
    /** Breadth-first depth (default 4). */
    readonly depth?: number
    /** Distinct states the search may visit before it stops (default 200,000). */
    readonly maxStates?: number
    /** Random walks (default 200) and their length (default 40). */
    readonly walks?: number
    readonly length?: number
    /** Also try the actions only the system runs, as System (`--internal`). */
    readonly internal?: boolean
  }
}

export const defineConfig = (config: OnticConfig): OnticConfig => config

export interface LoadedConfig extends OnticConfig {
  /** The directory of the config file; relative paths are resolved against it. */
  readonly root: string
  readonly snapshotDir: string
}

/** Load a config module (TypeScript runs through Node's type stripping, Node ≥ 22.18). */
export const loadConfig = async (path = "ontic.config.ts"): Promise<LoadedConfig> => {
  const file = resolve(path)
  const mod = (await import(pathToFileURL(file).href)) as { readonly default?: OnticConfig }
  const config = mod.default
  if (!config || typeof config !== "object" || !config.spec) throw new Error(`${path} must export a default config with a spec (defineConfig({ spec, ... }))`)
  const root = dirname(file)
  return { ...config, root, snapshotDir: at(root, config.snapshots ?? "./snapshots") }
}

export const at = (root: string, path: string) => (isAbsolute(path) ? path : join(root, path))

/** Every `v<N>.json` in a directory, checked (shape, and body against hash) before use. */
export const readSnapshots = (dir: string): ReadonlyArray<SpecSnapshot> => {
  let files: Array<string>
  try {
    files = readdirSync(dir).filter((f) => /^v\d+\.json$/.test(f))
  } catch {
    return []
  }
  return files
    .map((f) => {
      const read = JSON.parse(readFileSync(join(dir, f), "utf8")) as unknown
      const findings = snapshotFindings(read)
      if (findings.length) throw new Error(`Snapshot ${join(dir, f)} cannot be used: ${findings.join("; ")}`)
      if (`v${(read as SpecSnapshot).version}.json` !== f) throw new Error(`Snapshot ${join(dir, f)} records version ${(read as SpecSnapshot).version}`)
      return read as SpecSnapshot
    })
    .sort((a, b) => a.version - b.version)
}

/** What is wrong with each `v<N>.json` in a directory (unreadable, malformed, edited, misnamed); empty when all can be trusted. */
export const snapshotFileFindings = (dir: string): Array<string> => {
  let files: Array<string>
  try {
    files = readdirSync(dir).filter((f) => /^v\d+\.json$/.test(f))
  } catch {
    return []
  }
  return files.flatMap((f) => {
    let read: unknown
    try {
      read = JSON.parse(readFileSync(join(dir, f), "utf8"))
    } catch (e) {
      return [`${f} is unreadable: ${(e as Error).message}`]
    }
    const found = snapshotFindings(read).map((x) => `${f}: ${x}`)
    if (!found.length && `v${(read as SpecSnapshot).version}.json` !== f) found.push(`${f} records version ${(read as SpecSnapshot).version}`)
    return found
  })
}

/** The history the engine and the lint read: the snapshots in `dir` and the migration declarations. */
export const loadHistory = (dir: string, migrations: ReadonlyArray<Migration> = []): SpecHistory => ({
  snapshots: readSnapshots(dir),
  migrations: [...migrations].sort((a, b) => a.from - b.from)
})
