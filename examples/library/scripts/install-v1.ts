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
import { SqlClient } from "effect/sql"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { AnyRow, SpecSnapshot, Store } from "ontic"
import { pgliteLayer, setMeta, timersDdl, withStorage, writeWorld } from "ontic/postgres"
import { ddl, names } from "ontic/sql"

const dataDir = resolve(process.argv[2] ?? new URL("../data", import.meta.url).pathname)
if (existsSync(dataDir)) {
  console.log(`${dataDir} exists; remove it first`)
  process.exit(1)
}
const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"))
const v1: SpecSnapshot = read("../snapshots/v1.json")
const world: { now: number; seq: number; tables: Record<string, Array<AnyRow>>; schedule: Array<{ timer: string; entity: string; id: string; at: number }> } = read("../fixtures/v1-world.json")
const storage = { prefix: "library" }
const n = names(storage)

const install = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(Effect.gen(function*() {
    for (const statement of ddl(v1, n).statements) yield* sql.unsafe(statement)
    const store: Store = { seq: world.seq, tables: new Map(Object.entries(world.tables).map(([e, rows]) => [e, new Map(rows.map((r) => [r.id, r]))])) }
    yield* writeWorld(v1, undefined, store)
    for (const [key, value] of [["spec_version", "1"], ["spec_hash", v1.hash], ["now", String(world.now)], ["seq", String(world.seq)]]) yield* setMeta(key!, value!)
    yield* sql.unsafe(timersDdl(n))
    for (const d of world.schedule) yield* sql.unsafe(`INSERT INTO ${n.timers} VALUES ($1, $2, $3, $4)`, [d.timer, d.entity, d.id, d.at])
  }))
})

await Effect.runPromise(install.pipe(withStorage(storage), Effect.provide(pgliteLayer({ dataDir }))))
console.log(`Installed the v1 world (${Object.values(world.tables).flat().length} rows) in ${dataDir}`)
