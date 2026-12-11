// @effect-diagnostics globalConsole:off
/**
 * Make a PGlite database holding the v1 world (fixtures/v1-world.json) the
 * way a v1 deployment of the library left it, for `ontic migrate`:
 *
 *   node scripts/install-v1.ts [dataDir]      (default ./data; must not exist yet)
 *
 * It uses only the v1 snapshot: v1's code no longer exists, which is the
 * situation a migration is for.
 */
import { Effect } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { AnyRow, Due, SpecSnapshot, Store } from "ontic"
import { installWorld, pgliteLayer, withStorage } from "ontic/postgres"

const dataDir = resolve(process.argv[2] ?? new URL("../data", import.meta.url).pathname)
if (existsSync(dataDir)) {
  console.log(`${dataDir} exists; remove it first`)
  process.exit(1)
}
const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"))
const v1: SpecSnapshot = read("../snapshots/v1.json")
const world: { now: number; seq: number; tables: Record<string, Array<AnyRow>>; schedule: Array<Due> } = read("../fixtures/v1-world.json")
const store: Store = { seq: world.seq, tables: new Map(Object.entries(world.tables).map(([e, rows]) => [e, new Map(rows.map((r) => [r.id, r]))])) }

await Effect.runPromise(installWorld(v1, { store, now: world.now, schedule: world.schedule }).pipe(withStorage({ prefix: "library" }), Effect.provide(pgliteLayer({ dataDir }))))
console.log(`Installed the v1 world (${Object.values(world.tables).flat().length} rows) in ${dataDir}`)
