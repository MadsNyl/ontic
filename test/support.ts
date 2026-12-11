/**
 * Shared by the database suites: the database (PGlite by default, Postgres 16
 * when ONTIC_TEST_DATABASE_URL is set), a v1 library world installed the way
 * a v1 deployment left it, and a tiny synthetic spec ("Shop") for changes
 * the library example does not make (type changes, entity renames, chains).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { expect } from "@effect/vitest"
import { Cause, Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { readFileSync } from "node:fs"
import { type AnyRow, buildSeed, entity, f, type Ontology, type Seed, snapshot, type SpecSnapshot, type Store } from "../src/index.ts"
import type { Migration, SpecHistory } from "../src/migrations.ts"
import { pgliteLayer, postgresLayer, type UnstampedAdapter, writeWorld } from "../src/postgres/index.ts"
import { timersDdl } from "../src/postgres/migrator.ts"
import { ddl, names } from "../src/sql/index.ts"
import { library, migrations as libraryMigrations } from "../examples/library/src/index.ts"

export const DATABASE_URL = process.env["ONTIC_TEST_DATABASE_URL"]
export const DbLive = DATABASE_URL ? postgresLayer(DATABASE_URL) : pgliteLayer()
export const MINUTE = 60_000
export const DAY = 86_400_000

/** The default storage names (prefix `ontic`), as tests that do not configure storage see them. */
export const N = names()

export const resetSchema = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(`DROP SCHEMA public CASCADE`)
  yield* sql.unsafe(`CREATE SCHEMA public`)
})

/**
 * A database emptied before the engine starts. A shared Postgres keeps what
 * the previous suite left, and the engine refuses data it cannot account for
 * rather than rebuilding over it.
 */
export const CleanDb = Layer.effectDiscard(resetSchema).pipe(Layer.provideMerge(DbLive))

// ---------------------------------------------------------------- the library example

export { library, libraryMigrations }

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"))

/** The library's recorded versions and migrations. */
export const libraryHistory: SpecHistory = {
  snapshots: [read("../examples/library/snapshots/v1.json"), read("../examples/library/snapshots/v2.json")],
  migrations: libraryMigrations
}
export const v1: SpecSnapshot = libraryHistory.snapshots[0]!

export interface Fixture {
  readonly now: number
  readonly seq: number
  readonly ids: Record<string, string>
  readonly tables: Record<string, ReadonlyArray<AnyRow>>
  readonly schedule: ReadonlyArray<{ readonly timer: string; readonly entity: string; readonly id: string; readonly at: number }>
}

/** The v1 library world (examples/library/fixtures/v1-world.json, from `ontic dump`). */
export const v1World = (): Fixture => read("../examples/library/fixtures/v1-world.json")

const storeOf = (world: Fixture): Store => ({ seq: world.seq, tables: new Map(Object.entries(world.tables).map(([e, rows]) => [e, new Map(rows.map((r) => [r.id, r]))])) })

/**
 * A clean database holding a v1 world as a v1 deployment left it: v1 tables,
 * the stamp (or, with `unstamped`, only an application's own `app_schema`
 * meta key, for the adopt adapter), the clock and the timer schedule.
 */
export const installV1 = (world: Fixture = v1World(), options: { readonly now?: number; readonly unstamped?: boolean; readonly withoutVersionColumn?: boolean } = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* resetSchema
    for (const statement of ddl(v1).statements) yield* sql.unsafe(statement)
    if (options.withoutVersionColumn) yield* sql.unsafe(`ALTER TABLE fine DROP COLUMN spec_version`)
    const store = storeOf(world)
    // One transaction, so the deferred foreign keys are checked once every row is in.
    yield* sql.withTransaction(writeWorld(v1, undefined, store))
    const stamp: Array<[string, string]> = options.unstamped ? [["app_schema", "library-1"]] : [["spec_version", "1"], ["spec_hash", v1.hash], ["lock_key", String(N.lockKey)]]
    for (const [key, value] of [...stamp, ["now", String(options.now ?? world.now)], ["seq", String(world.seq)]]) {
      yield* sql.unsafe(`INSERT INTO ${N.meta} (key, value) VALUES ($1, $2)`, [key, value])
    }
    yield* sql.unsafe(timersDdl(N))
    for (const d of world.schedule) yield* sql.unsafe(`INSERT INTO ${N.timers} VALUES ($1, $2, $3, $4)`, [d.timer, d.entity, d.id, d.at])
    return store
  })

/** Adopts data an application stamped its own way before it used Ontic (an `app_schema` meta key). */
export const appSchemaAdapter: UnstampedAdapter = {
  identify: (meta) => {
    const stamp = meta.get("app_schema")
    if (stamp === undefined) return undefined
    const m = /^library-(\d+)$/.exec(stamp)
    return m ? Number(m[1]) : { refuse: `the data's app_schema ${stamp} is not a library version` }
  },
  forget: ["app_schema"]
}

// ---------------------------------------------------------------- reading the database

export const columns = (table: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<{ column_name: string; data_type: string }>(`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}' ORDER BY column_name`).unprepared
  ).pipe(Effect.map((rows) => Object.fromEntries(rows.map((r) => [r.column_name, r.data_type]))))

export const metaOf = Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<{ key: string; value: string }>(`SELECT key, value FROM ${N.meta}`).unprepared).pipe(
  Effect.map((rows) => new Map(rows.map((r) => [r.key, r.value])))
)

export const rowsOf = (table: string) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`).unprepared)

// ---------------------------------------------------------------- Shop, a synthetic spec

export const shopSeed: Seed = {
  description: "One thing, one log entry",
  now: 1_000_000,
  build: (world) => {
    const thing = world.create("Thing", { label: "first", size: 42 })
    world.create("Log", { thing: thing.id, code: 7 })
    return { thing: thing.id }
  }
}

export const shopEntities = {
  Thing: entity({ fields: { label: f.text(), size: f.int().opt() } }),
  Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int() }, states: ["A", "B"], initial: "A" })
}

export const shop = (version: number, entities: Ontology["entities"] = shopEntities, extra: Partial<Ontology> = {}): Ontology => ({
  name: "Shop",
  namespace: "urn:shop:",
  version,
  glossary: {},
  taxonomy: {},
  roles: {},
  entities,
  constraints: [],
  invariants: [],
  actions: {},
  timers: {},
  scenarios: [],
  seeds: { start: shopSeed },
  ...extra
})

export const historyOf = (specs: ReadonlyArray<Ontology>, migrations: ReadonlyArray<Migration>): SpecHistory => ({ snapshots: specs.map(snapshot), migrations })

/** A database at `o`'s version holding its seed, stamped (or not) as given. */
export const installShop = (o: Ontology, stamp: { readonly version?: string; readonly hash?: string } = { version: String(o.version), hash: snapshot(o).hash }) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* resetSchema
    for (const statement of ddl(o).statements) yield* sql.unsafe(statement)
    const seed = o.seeds["start"] ?? shopSeed
    const store = buildSeed(o, seed).store
    yield* sql.withTransaction(writeWorld(snapshot(o), undefined, store))
    const meta: Array<[string, string]> = [["now", String(seed.now)], ["seq", String(store.seq)]]
    if (stamp.version !== undefined) meta.push(["spec_version", stamp.version], ["lock_key", String(N.lockKey)])
    if (stamp.hash !== undefined) meta.push(["spec_hash", stamp.hash])
    for (const [key, value] of meta) yield* sql.unsafe(`INSERT INTO ${N.meta} (key, value) VALUES ($1, $2)`, [key, value])
    return store
  })

// ---------------------------------------------------------------- catalog parity

/**
 * The application tables as the database catalog has them (current schema,
 * Ontic's own `<prefix>_*` tables left out): columns, constraints, indexes,
 * triggers, normalised so a migrated database and a fresh install of the
 * same version compare equal when they enforce the same rules. The one
 * difference allowed: on append-only tables a migration binds only rows of
 * the new version, so a required column there is NOT NULL in a fresh install
 * and nullable with an engine-owned versioned check (`spec_version < N OR col
 * IS NOT NULL`) after a migration, and new CHECKs carry the same guard. Both
 * are read as "required" / the plain CHECK. Catalogued NOT NULL constraints
 * (contype 'n', newer Postgres and PGlite) repeat the columns' NOT NULL and
 * are left out.
 */
export const catalogOf = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const q = <A extends object>(text: string) => sql.unsafe<A>(text).unprepared
  const app = `n.nspname = current_schema() AND c.relname NOT LIKE '${N.prefix}\\_%'`
  const columns = yield* q<{ t: string; c: string; type: string; nn: boolean; def: string | null }>(
    `SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn, pg_get_expr(d.adbin, d.adrelid) AS def
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE ${app} AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`
  )
  const constraints = yield* q<{ t: string; name: string; type: string; def: string }>(
    `SELECT c.relname AS t, k.conname AS name, k.contype AS type, pg_get_constraintdef(k.oid) AS def
     FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${app} AND k.contype <> 'n'`
  )
  const indexes = yield* q<{ t: string; name: string; def: string }>(
    `SELECT c.relname AS t, i.relname AS name, pg_get_indexdef(x.indexrelid) AS def
     FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${app} AND NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid)`
  )
  const triggers = yield* q<{ t: string; name: string; def: string }>(
    `SELECT c.relname AS t, g.tgname AS name, pg_get_triggerdef(g.oid) AS def
     FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${app} AND NOT g.tgisinternal`
  )
  // A guard is only read away when it binds rows of the version the database is at (its threshold is not
  // above it); a guard that would leave current rows unchecked stays in the text, and parity fails.
  const stamped = (yield* q<{ value: string }>(`SELECT value FROM ${N.meta} WHERE key = 'spec_version'`).pipe(Effect.orElseSucceed(() => [])))[0]?.value
  const version = stamped === undefined ? Number.POSITIVE_INFINITY : Number(stamped)
  const binding = (def: string) => {
    const n = /^CHECK \(\(\(spec_version < (\d+)\) OR /.exec(def)?.[1]
    return n !== undefined && Number(n) <= version
  }
  const versioned = /^CHECK \(\(\(spec_version < \d+\) OR \((.*) IS NOT NULL\)\)\)$/
  const isVersioned = (def: string) => versioned.test(def) && binding(def)
  const required = new Set(constraints.flatMap((k) => {
    const m = versioned.exec(k.def)
    return m && binding(k.def) ? [`${k.t}.${m[1]!.replace(/^"(.*)"$/, "$1")}`] : []
  }))
  const unguard = (def: string) => (binding(def) ? def.replace(/^CHECK \(\(\(spec_version < \d+\) OR (.*)\)\)$/, "CHECK ($1)") : def)
  const sorted = (xs: ReadonlyArray<string>) => [...xs].sort()
  return {
    columns: sorted(columns.map((c) => `${c.t}.${c.c} ${c.type}${c.nn || required.has(`${c.t}.${c.c}`) ? " NOT NULL" : ""}${c.def ? ` DEFAULT ${c.def}` : ""}`)),
    constraints: sorted(constraints.filter((k) => !isVersioned(k.def)).map((k) => `${k.t} ${k.name} ${k.type} ${unguard(k.def)}`)),
    indexes: sorted(indexes.map((i) => `${i.t} ${i.name} ${i.def.replace(/ ON \w+\./, " ON ")}`)),
    triggers: sorted(triggers.map((g) => `${g.t} ${g.name} ${g.def.replace(/ ON \w+\./, " ON ").replace(/FUNCTION \w+\./, "FUNCTION ")}`))
  }
})

/** The catalog of a fresh install of `o`, made in a scratch schema and dropped again. */
export const freshCatalogOf = (o: Ontology) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* sql.unsafe(`DROP SCHEMA IF EXISTS ontic_parity CASCADE`)
      yield* sql.unsafe(`CREATE SCHEMA ontic_parity`)
      yield* sql.unsafe(`SET LOCAL search_path TO ontic_parity, public`)
      for (const statement of ddl(o).statements) yield* sql.unsafe(statement)
      const catalog = yield* catalogOf
      yield* sql.unsafe(`SET LOCAL search_path TO public`)
      yield* sql.unsafe(`DROP SCHEMA ontic_parity CASCADE`)
      return catalog
    }))
  })

/**
 * Probe every versioned NOT NULL check with a real insert: a row of the
 * current version without the column (a copy of a stored row, in a
 * transaction rolled back) must be refused by that check. Returns what was
 * not refused, or refused for another reason.
 */
export const probeVersionedChecks = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const q = <A extends object>(text: string, params: ReadonlyArray<unknown> = []) => sql.unsafe<A>(text, params).unprepared
  const version = Number((yield* q<{ value: string }>(`SELECT value FROM ${N.meta} WHERE key = 'spec_version'`))[0]?.value)
  const checks = yield* q<{ t: string; name: string; def: string }>(
    `SELECT c.relname AS t, k.conname AS name, pg_get_constraintdef(k.oid) AS def FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND k.contype = 'c'`
  )
  const problems: Array<string> = []
  // Every column some versioned check requires, by table: the probe row fills all but the probed one.
  const guarded = new Map<string, Set<string>>()
  for (const k of checks) {
    const m = /^CHECK \(\(\(spec_version < \d+\) OR \((.*) IS NOT NULL\)\)\)$/.exec(k.def)
    if (m) guarded.set(k.t, (guarded.get(k.t) ?? new Set()).add(m[1]!.replace(/^"(.*)"$/, "$1")))
  }
  const placeholder = (type: string) => (type === "integer" ? "0" : type === "boolean" ? "false" : type.startsWith("timestamp") ? "now()" : "'probe'")
  for (const k of checks) {
    const m = /^CHECK \(\(\(spec_version < (\d+)\) OR \((.*) IS NOT NULL\)\)\)$/.exec(k.def)
    if (!m) continue
    const column = m[2]!.replace(/^"(.*)"$/, "$1")
    if (Number(m[1]) > version) problems.push(`${k.t}.${column}: ${k.name} only binds rows from v${m[1]}, the database is at v${version}`)
    if (!(yield* q(`SELECT 1 FROM ${k.t} LIMIT 1`)).length) continue
    const described = yield* q<{ c: string; type: string }>(`SELECT column_name AS c, data_type AS type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [k.t])
    const columns = described.map((r) => r.c)
    const select = described.map(({ c, type }) =>
      c === "id" ? `'probe-' || id` : c === "spec_version" ? String(version) : c === column ? "NULL" : guarded.get(k.t)?.has(c) ? `COALESCE("${c}", ${placeholder(type)})` : `"${c}"`
    ).join(", ")
    const exit = yield* Effect.exit(sql.withTransaction(
      sql.unsafe(`INSERT INTO ${k.t} (${columns.map((c) => `"${c}"`).join(", ")}) SELECT ${select} FROM ${k.t} LIMIT 1`).pipe(Effect.andThen(Effect.fail("accepted" as const)))
    ))
    const squashed = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    const why = squashed === undefined ? "accepted" : squashed instanceof Error ? squashed.message + JSON.stringify(squashed) : String(squashed)
    if (why === "accepted") problems.push(`${k.t}.${column}: a v${version} row without it was accepted`)
    else if (!why.includes(k.name)) problems.push(`${k.t}.${column}: the probe was refused for another reason: ${why.slice(0, 200)}`)
  }
  return problems
})

/** The database's application schema next to a fresh install of `o` (see catalogOf); its versioned checks must bind. */
export const expectCatalogParity = (o: Ontology) =>
  Effect.gen(function*() {
    const migrated = yield* catalogOf
    const fresh = yield* freshCatalogOf(o)
    expect(yield* probeVersionedChecks).toEqual([])
    return { migrated, fresh }
  })

// ---------------------------------------------------------------- the whole database, for "nothing changed"

/** Everything a startup or a migration could change: relations, the catalog, columns, constraint comments, the meta table. */
export const dbState = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const q = <A extends object>(text: string) => sql.unsafe<A>(text).unprepared
  return {
    catalog: yield* catalogOf,
    relations: yield* q<{ r: string }>(`SELECT c.relname::text || ' ' || c.relkind::text AS r FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = current_schema() ORDER BY 1`),
    columns: yield* q<{ c: string }>(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY 1`),
    comments: yield* q<{ c: string }>(`SELECT k.conname || '=' || coalesce(obj_description(k.oid, 'pg_constraint'), '') AS c FROM pg_constraint k JOIN pg_namespace s ON s.oid = k.connamespace WHERE s.nspname = current_schema() ORDER BY 1`),
    meta: yield* q<{ key: string; value: string }>(`SELECT key, value FROM ${N.meta} ORDER BY key`)
  }
})
