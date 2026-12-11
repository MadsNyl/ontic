// Postgres hands timestamptz columns over as Dates; this file is where they become epoch ms again.
// @effect-diagnostics globalDate:off
/**
 * Versions and migrations against a real database, through Effect's
 * SqlClient only (no Drizzle).
 *
 * The database remembers which spec version wrote it (`<prefix>_meta`:
 * spec_version, spec_hash, and one `migration:<from>-><to>` record per
 * migration applied). `startup` decides, in one transaction under the
 * engine's lock, from the stamp and from every table any version ever had:
 *
 *   nothing stored             → create the current schema (and the seed, if asked)
 *   the current version        → start (refuse if the data breaks its rules)
 *   an older, known version    → migrate, if the whole path is valid
 *   anything else              → refuse; nothing is rebuilt
 *
 * A migration loads the world as the stored version's snapshot describes it,
 * migrates it in memory (renames, mappings, backfills, repairs, timers now
 * due) and checks every rule of the new version (gate 2). Only then, in the
 * same transaction: structural SQL, the data step, structural SQL, outbox,
 * stamp, schedule; and the stored world is read back and compared with the
 * plan before the transaction commits.
 */
import { migrationSql, type MigrationSql } from "../sql/migration.ts"
import { columnName, ddl, type DbSchema, prelude, schemaOf, snake, type SpecShape, sqlFindings, tableName } from "../sql/ddl.ts"
import { catalogOf, freshCatalogOf, freshInstallDifferences } from "./catalog.ts"
import type { Names } from "../sql/names.ts"
import { Storage } from "./storage.ts"
import type { AnyRow, Constraint, Ontology } from "../define.ts"
import { dueTimers, type Due, type OutboxMessage, type Violation } from "../interpreter.ts"
import {
  appendOnlySourceFindings,
  diffSpecs,
  lintMigration,
  type Migration,
  migrateWorld,
  type MigrationReport,
  migrationPath,
  renameRow,
  type SpecChange,
  type SpecHistory,
  snapshotView,
  transformWorldReporting,
  upcastWorld
} from "../migrate.ts"
import { checkConstraints, checkInvariants, checkShape } from "../rules.ts"
import { buildSeed } from "../scenarios.ts"
import { canonicalInvariant, canonicalTimer, sameCanonical, snapshot, snapshotFindings, type SpecSnapshot } from "../version.ts"
import { emptyStore, type Store, viewOf } from "../world.ts"
import { Cause, Clock, Effect, Option, Schema } from "effect"
import { SqlClient } from "effect/sql"

export type { SpecHistory }

export class MigrationError extends Schema.TaggedError<MigrationError>()("MigrationError", {
  message: Schema.String,
  /** The plan's report, when the migration was refused by gate 2. */
  report: Schema.optional(Schema.Unknown)
}) {}

export const metaDdl = (n: Names) => `CREATE TABLE IF NOT EXISTS ${n.meta} (key text PRIMARY KEY, value text NOT NULL)`
export const timersDdl = (n: Names) => `CREATE TABLE IF NOT EXISTS ${n.timers} (timer text NOT NULL, entity text NOT NULL, row_id text NOT NULL, due_at bigint NOT NULL, PRIMARY KEY (timer, row_id))`
export const outboxDdl = (n: Names) => `CREATE TABLE IF NOT EXISTS ${n.outbox} (
  id bigserial PRIMARY KEY,
  service text NOT NULL,
  payload jsonb NOT NULL,
  by_action text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
)`
/** Delivery bookkeeping, added to outbox tables made before it existed. */
export const outboxColumns = (n: Names) => [
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz`,
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS claimed_until timestamptz`,
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS last_error text`,
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS dead_at timestamptz`,
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS claim_token text`,
  // The spec version that wrote the message: a worker claims only versions it knows (0: written before stamping).
  `ALTER TABLE ${n.outbox} ADD COLUMN IF NOT EXISTS spec_version integer NOT NULL DEFAULT 0`
]

/** Every message in an error and its causes (SqlError wraps the database's own message). */
export const describeError = (e: unknown): string => {
  const parts: Array<string> = []
  let cause: unknown = e
  for (let depth = 0; cause && depth < 6; depth++) {
    const message = typeof cause === "object" && "message" in cause ? String((cause as { message: unknown }).message) : String(cause)
    if (message && !parts.includes(message)) parts.push(message)
    cause = typeof cause === "object" ? (cause as { cause?: unknown }).cause : undefined
  }
  return parts.join(": ")
}

const fail = (e: unknown) => (e instanceof MigrationError ? e : new MigrationError({ message: describeError(e) }))

/**
 * Schema-sensitive statements run unprepared: a cached plan of a statement
 * against a table whose column types a migration changed fails in Postgres
 * ("cached plan must not change result type").
 */
const run = <A extends object = Record<string, unknown>>(text: string, params?: ReadonlyArray<unknown>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(text, params).unprepared)

/** The application's advisory lock, held until the transaction ends (the same lock every engine transaction takes). */
export const lock = Effect.flatMap(Storage, (n) => run(`SELECT pg_advisory_xact_lock(${n.lockKey})`))

/**
 * The lock key a database was created with is recorded (`lock_key`); two keys
 * would not exclude each other, so an engine or a migration configured with
 * another is refused. `record` writes it when the database has none yet.
 */
const checkLockKey = (record: boolean) =>
  Effect.gen(function*() {
    const n = yield* Storage
    // Engines with different keys do not exclude each other; the bootstrap lock (fixed by the prefix) serialises
    // them here, and the key is claimed only if none is there, then read back: the first registration wins.
    yield* run(`SELECT pg_advisory_xact_lock(${n.bootstrapLockKey})`)
    if (record && (yield* existing([n.meta])).length) {
      yield* run(`INSERT INTO ${n.meta} (key, value) VALUES ('lock_key', $1) ON CONFLICT (key) DO NOTHING`, [String(n.lockKey)])
    }
    const stored = (yield* readMeta).get("lock_key")
    if (stored !== undefined && stored !== String(n.lockKey)) {
      return yield* new MigrationError({
        message: `The database's ${n.prefix} storage was created with lock key ${stored}; this is configured with lock key ${n.lockKey}. Two keys would not exclude each other: use the same storage lockKey everywhere`
      })
    }
  })

/** An index on one of the spec's tables, as the catalog describes it. */
interface IndexObject {
  readonly table: string
  readonly name: string
  readonly method: string
  readonly unique: boolean
  /** The constraint it backs (an exclusion constraint), if any. */
  readonly constraint: string | null
  readonly deferrable: boolean | null
  readonly mark: string | null
  readonly columns: ReadonlyArray<string>
  readonly predicate: string | null
  readonly def: string
}

const unquote = (s: string) => s.replace(/^"(.*)"$/, "$1").replace(/""/g, '"')

/** The literal states a partial rule's predicate lists, or undefined when it says anything other than `state IN (...)`. */
const predicateStates = (predicate: string | null): ReadonlyArray<string> | undefined => {
  if (predicate === null) return []
  const literals = [...predicate.matchAll(/'((?:[^']|'')*)'::text/g)].map((m) => m[1]!.replace(/''/g, "'"))
  const rest = predicate.replace(/'(?:[^']|'')*'::text/g, "").replace(/\b(state|ANY|ARRAY)\b/g, "").replace(/[\s()[\],=]/g, "")
  return rest === "" && /\bstate\b/.test(predicate) ? literals : undefined
}

const sameSet = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000")

/** Whether an index has exactly the definition a rule gives (method, columns, partial predicate), whatever it is called. */
const definedAs = (o: IndexObject, rule: Constraint): boolean => {
  const states = predicateStates(o.predicate)
  if (!states || !sameSet(states, ("whenStates" in rule && rule.whenStates) || [])) return false
  if (rule.kind === "unique") return o.method === "btree" && o.columns.join(",") === rule.fields.map(columnName).join(",")
  if (rule.kind === "noOverlap" && rule.key.length === 1) {
    const range = /tstzrange\(("[^"]+"|\w+), ("[^"]+"|\w+)\)/.exec(o.def)
    return o.method === "gist" && o.columns.join(",") === columnName(rule.key[0]!) && !!range && unquote(range[1]!) === columnName(rule.start) && unquote(range[2]!) === columnName(rule.end)
  }
  return false
}

/**
 * Unique and no-overlap rules as the 0.1.0 preview made them (named by the
 * rule alone; unique rules as unique indexes; checked immediately), brought to
 * the current form (`<prefix>_<rule>`, an exclusion constraint deferred to
 * commit, marked as Ontic's). Objects are recognised by what they are: a
 * rule's current constraint by Ontic's marker or its exact current
 * definition, a rule's legacy index by its old name together with exactly the
 * rule's definition; anything else is the application's and is never
 * touched. The whole plan is made before anything changes: a name the
 * current form needs that is held by an object not Ontic's refuses the
 * upgrade. Returns what changed.
 */
const upgradeIndexRules = (spec: SpecSnapshot) =>
  Effect.gen(function*() {
    const n = yield* Storage
    const rules = spec.constraints.filter((c) => c.kind === "unique" || (c.kind === "noOverlap" && c.key.length === 1))
    if (!rules.length) return [] as Array<string>
    const target = new Map(schemaOf(spec, n).constraints.filter((c) => c.index).map((c) => [c.name, c]))
    const tables = [...new Set(rules.map((r) => tableName(r.entity)))]
    const objects = (yield* run<{ table: string; name: string; method: string; unique: boolean; constraint: string | null; deferrable: boolean | null; mark: string | null; columns: string; predicate: string | null; def: string }>(
      `SELECT t.relname AS table, i.relname AS name, am.amname AS method, x.indisunique AS unique, k.conname AS constraint, k.condeferrable AS deferrable,
              CASE WHEN k.oid IS NULL THEN obj_description(i.oid, 'pg_class') ELSE obj_description(k.oid, 'pg_constraint') END AS mark,
              array_to_string(ARRAY(SELECT a.attname FROM unnest(x.indkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = u.attnum ORDER BY u.ord), ',') AS columns,
              pg_get_expr(x.indpred, x.indrelid) AS predicate, pg_get_indexdef(x.indexrelid) AS def
       FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid JOIN pg_am am ON am.oid = i.relam
       JOIN pg_namespace s ON s.oid = t.relnamespace LEFT JOIN pg_constraint k ON k.conindid = x.indexrelid AND k.conrelid = x.indrelid
       WHERE s.nspname = current_schema() AND t.relname = ANY($1::text[]) AND NOT x.indisprimary`,
      [tables]
    )).map((r): IndexObject => ({ ...r, columns: r.columns ? r.columns.split(",") : [] }))
    const plan: Array<{ readonly rule: Constraint; readonly name: string; readonly keep?: IndexObject; readonly legacy?: IndexObject }> = []
    const claimed = new Set<IndexObject>()
    for (const rule of rules) {
      const name = n.indexName(snake(rule.name))
      const table = tableName(rule.entity)
      const current = objects.find((o) => o.table === table && o.name === name && o.constraint === name && o.deferrable === true && (o.mark === n.ruleMark || o.mark === null) && definedAs(o, rule))
      if (current) {
        claimed.add(current)
        plan.push({ rule, name, keep: current })
        continue
      }
      const legacy = objects.find((o) => o.table === table && o.name === snake(rule.name) && o.mark === null && !claimed.has(o) && definedAs(o, rule) &&
        (rule.kind === "unique" ? o.unique && o.constraint === null : o.constraint === o.name && o.deferrable === false))
      if (legacy) claimed.add(legacy)
      plan.push({ rule, name, ...(legacy ? { legacy } : {}) })
    }
    // A name the current form needs must be free once the legacy objects are gone.
    const going = new Set(plan.flatMap((p) => (p.legacy ? [p.legacy.name] : [])))
    const needed = plan.filter((p) => !p.keep).map((p) => p.name)
    const taken = needed.length
      ? (yield* run<{ name: string }>(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = current_schema() AND c.relname = ANY($1::text[])`, [needed])).map((r) => r.name).filter((x) => !going.has(x))
      : []
    if (taken.length) {
      return yield* new MigrationError({
        message: `Refusing to upgrade the storage: ${taken.join(", ")} ${taken.length === 1 ? "is" : "are"} needed for Ontic's rule ${taken.length === 1 ? "constraint" : "constraints"} but ${taken.length === 1 ? "is" : "are"} not Ontic's (another index or relation has the name). Rename ${taken.length === 1 ? "it" : "them"}, then start again`
      })
    }
    const changes: Array<string> = []
    for (const p of plan) {
      if (!p.legacy) continue
      yield* run(p.legacy.constraint ? `ALTER TABLE "${p.legacy.table}" DROP CONSTRAINT "${p.legacy.constraint}"` : `DROP INDEX "${p.legacy.name}"`)
    }
    for (const p of plan) {
      const want = target.get(p.name)!
      if (p.keep) {
        if (p.keep.mark === null) {
          yield* run(want.mark!)
          changes.push(`marked ${p.name} as Ontic's`)
        }
        continue
      }
      yield* run(want.create)
      yield* run(want.mark!)
      changes.push(p.legacy ? `replaced ${p.legacy.name} with ${p.name} (deferred to commit)` : `created ${p.name}`)
    }
    // Checked against a fresh install: the rule constraints must be exactly what one would have.
    if (changes.some((c) => !c.startsWith("marked"))) {
      const names = new Set(plan.map((p) => p.name))
      const pick = (lines: ReadonlyArray<string>) => lines.filter((l) => names.has(l.split(" ")[1]!))
      const actual = pick((yield* catalogOf(tables)).constraints)
      const fresh = pick((yield* freshCatalogOf(spec)).constraints)
      if (actual.join("\n") !== fresh.join("\n")) {
        return yield* new MigrationError({ message: `The storage upgrade left rules that differ from a fresh install of v${spec.version}: ${actual.filter((x) => !fresh.includes(x)).concat(fresh.filter((x) => !actual.includes(x))).slice(0, 4).join("; ")}` })
      }
    }
    return changes
  })

// ---------------------------------------------------------------- what is stored

export interface Inspection {
  readonly version?: number
  readonly hash?: string
  /** Every meta value (an adapter may recognise unstamped data by them). */
  readonly meta: ReadonlyMap<string, string>
  /** Tables of any known version (or the target) that exist. */
  readonly tables: ReadonlyArray<string>
  /** Whether any of them holds a row. */
  readonly populated: boolean
}

const existing = (names: ReadonlyArray<string>) =>
  names.length === 0
    ? Effect.succeed([] as Array<string>)
    : run<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN (${names.map((n) => `'${n}'`).join(", ")})`
    ).pipe(Effect.map((rows) => rows.map((r) => r.table_name)))

/** The stored meta values, without creating anything. */
export const readMeta = Effect.gen(function*() {
  const n = yield* Storage
  if ((yield* existing([n.meta])).length === 0) return new Map<string, string>()
  const rows = yield* run<{ key: string; value: string }>(`SELECT key, value FROM ${n.meta}`)
  return new Map(rows.map((r) => [r.key, r.value]))
})

/** The stamp, and whether any table any version of the spec ever had holds data. */
/** The history's snapshots are files: checked (shape, and the hash recomputed from the body) before any is used. */
export const historyFindings = (history: SpecHistory): Array<string> => [
  ...history.snapshots.flatMap((s) => snapshotFindings(s)),
  ...history.snapshots.filter((s, i) => history.snapshots.findIndex((t) => t.version === s.version) !== i).map((s) => `v${s.version} is in the history twice`)
]

export const inspect = (o: Ontology, history: SpecHistory) =>
  Effect.gen(function*() {
    const untrusted = historyFindings(history)
    if (untrusted.length) return yield* new MigrationError({ message: `Refusing to start: the history's snapshots cannot be trusted: ${untrusted.join("; ")}` })
    const meta = yield* readMeta
    const known = [...new Set([...Object.keys(o.entities), ...history.snapshots.flatMap((s) => s.entities.map((e) => e.name))].map(tableName))]
    const tables = yield* existing(known)
    let populated = false
    for (const t of tables) {
      if ((yield* run<{ n: number }>(`SELECT count(*)::int AS n FROM (SELECT 1 FROM "${t}" LIMIT 1) x`))[0]?.n) {
        populated = true
        break
      }
    }
    const version = meta.get("spec_version")
    return {
      ...(version !== undefined ? { version: Number(version) } : {}),
      ...(meta.get("spec_hash") ? { hash: meta.get("spec_hash")! } : {}),
      meta,
      tables,
      populated
    } satisfies Inspection
  })

export type Verdict =
  | { readonly kind: "fresh" }
  | { readonly kind: "current"; readonly adopted: boolean }
  | { readonly kind: "migrate"; readonly from: number; readonly adopted: boolean }
  | { readonly kind: "refuse"; readonly reason: string }

/**
 * Adopting data written before the database carried a version stamp (by an
 * application's own earlier bookkeeping). Not part of the core decision: the
 * engine only consults an adapter it is given, and only for unstamped data.
 */
export interface UnstampedAdapter {
  /**
   * Which version of the history the unstamped data is, judged from the meta
   * table: a version, a reason to refuse, or undefined when the adapter does
   * not recognise the data (then it is refused like any unstamped data).
   */
  readonly identify: (meta: ReadonlyMap<string, string>, history: SpecHistory) => number | { readonly refuse: string } | undefined
  /** Meta keys to delete once the data is stamped. */
  readonly forget?: ReadonlyArray<string>
}

/**
 * What the stored data is, judged by its stamp and checked against the
 * history: a version is only believed when its hash is the one the history
 * has for it; unstamped data only when an adapter recognises it.
 */
export const decide = (stored: Inspection, history: SpecHistory, current: SpecSnapshot, adopt?: UnstampedAdapter): Verdict => {
  const findings = historyFindings(history)
  if (findings.length) return { kind: "refuse", reason: `the history's snapshots cannot be trusted: ${findings.join("; ")}` }
  const known = (v: number) => (v === current.version ? current : history.snapshots.find((s) => s.version === v))
  if (stored.version !== undefined) {
    const snap = known(stored.version)
    if (!snap) return { kind: "refuse", reason: `the data is stamped v${stored.version}, a version this history does not know` }
    if (stored.hash === undefined) return { kind: "refuse", reason: `the data is stamped v${stored.version} without a spec hash` }
    if (stored.hash !== snap.hash) {
      return {
        kind: "refuse",
        reason: stored.version === current.version
          ? `the data is stamped v${stored.version} with hash ${stored.hash}, but the spec's v${stored.version} hashes to ${current.hash}: the spec changed without a version bump (bump \`version\`, snapshot it and write a migration)`
          : `the data is stamped v${stored.version} with hash ${stored.hash}, but the history's v${stored.version} snapshot hashes to ${snap.hash}`
      }
    }
    return stored.version === current.version ? { kind: "current", adopted: false } : { kind: "migrate", from: stored.version, adopted: false }
  }
  const identified = adopt?.identify(stored.meta, history)
  if (typeof identified === "object") return { kind: "refuse", reason: identified.refuse }
  if (identified !== undefined) {
    if (!known(identified)) return { kind: "refuse", reason: `the unstamped data was identified as v${identified}, a version this history does not know` }
    return identified === current.version ? { kind: "current", adopted: true } : { kind: "migrate", from: identified, adopted: true }
  }
  if (stored.populated) return { kind: "refuse", reason: `tables ${stored.tables.join(", ")} hold data but the database has no version stamp` }
  return { kind: "fresh" }
}

// ---------------------------------------------------------------- the path

export interface MigrationStep {
  readonly migration: Migration
  readonly from: SpecSnapshot
  readonly to: SpecSnapshot
}

/**
 * Every step from `from` to the target, each linted (an uncovered or invalid
 * migration is refused, not applied). Repairs need the executable spec of
 * their version, which only exists for the current one, so a path whose
 * earlier steps repair is refused: upgrade one version at a time.
 */
export const validatePath = (target: Ontology, history: SpecHistory, from: number) =>
  Effect.gen(function*() {
    const current = snapshot(target)
    const path = migrationPath(history.migrations, from, current.version)
    if (!path) return yield* new MigrationError({ message: `The database is at v${from}; there is no migration path to v${current.version}` })
    const steps: Array<MigrationStep> = []
    for (const m of path) {
      const a = m.from === current.version ? current : history.snapshots.find((s) => s.version === m.from)
      const b = m.to === current.version ? current : history.snapshots.find((s) => s.version === m.to)
      if (!a || !b) return yield* new MigrationError({ message: `No snapshot of spec v${a ? m.to : m.from}; snapshot each version under migrations/` })
      const errors = lintMigration(a, b, m, m.to === current.version ? target : undefined).filter((f) => f.severity === "error")
      if (errors.length) {
        return yield* new MigrationError({ message: `Migration v${m.from}→v${m.to} is incomplete or invalid: ${errors.map((e) => `[${e.subject}] ${e.message}`).join("; ")}` })
      }
      // Repairs run actions of the version they migrate to, which only exist as code while it runs.
      // (Whether an intermediate version's timers would fire is judged on its data: see planMigration.)
      if (m.to !== current.version && Object.keys(m.repair ?? {}).length) {
        return yield* new MigrationError({
          message: `Migration v${m.from}→v${m.to} repairs data with actions of v${m.to}, which only exists as code while v${m.to} is the running spec: upgrade stepwise (deploy v${m.to} first, then v${current.version})`
        })
      }
      steps.push({ migration: m, from: a, to: b })
    }
    const sources = appendOnlySourceFindings(history.migrations, [...history.snapshots, current])
    if (sources.length) return yield* new MigrationError({ message: `The migration history is invalid: ${sources.map((f) => f.message).join("; ")}` })
    return steps
  })

// ---------------------------------------------------------------- rows

const isTime = (spec: SpecSnapshot, entity: string) => {
  const times = new Set(["createdAt", "stateEnteredAt", ...spec.entities.find((e) => e.name === entity)!.fields.filter((f) => f.kind === "time").map((f) => f.name)])
  return (field: string) => times.has(field)
}

const toMs = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === "string" ? new Date(v).getTime() : Number(v))

/** Load every row as `spec` describes the tables; append-only rows from older versions are upcast. */
export const loadWorld = (spec: SpecSnapshot, history: SpecHistory) =>
  Effect.gen(function*() {
    const tables = new Map<string, Map<string, AnyRow>>()
    const older: Array<{ entity: string; id: string; version: number }> = []
    const bookkeeping = yield* run<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name IN ('spec_version', 'created_seq')`
    )
    const withVersion = new Set(bookkeeping.filter((r) => r.column_name === "spec_version").map((r) => r.table_name))
    const withOrder = new Set(bookkeeping.filter((r) => r.column_name === "created_seq").map((r) => r.table_name))
    // When each row was created, in the row sequence (absent: written before rows were sequenced).
    const createdSeq = new Map<string, number>()
    for (const e of spec.entities) {
      const time = isTime(spec, e.name)
      const columns: Array<[string, string]> = [["id", "id"], ["createdAt", "created_at"], ["state", "state"], ["stateEnteredAt", "state_entered_at"], ...e.fields.map((f): [string, string] => [f.name, columnName(f.name)])]
      const hasVersion = e.appendOnly && withVersion.has(tableName(e.name))
      const hasOrder = withOrder.has(tableName(e.name))
      const rows = yield* run<Record<string, unknown>>(
        `SELECT ${[...columns.map(([, c]) => `"${c}"`), ...(hasVersion ? ["spec_version"] : []), ...(hasOrder ? ["created_seq"] : [])].join(", ")} FROM "${tableName(e.name)}"`
      )
      const order = new Map<string, number>()
      const loaded: Array<AnyRow> = []
      for (const r of rows) {
        const row: Record<string, unknown> = {}
        for (const [field, column] of columns) {
          const v = r[column]
          if (v === null || v === undefined) continue
          row[field] = time(field) ? toMs(v) : v
        }
        loaded.push(row as AnyRow)
        if (hasOrder && r["created_seq"] !== null && r["created_seq"] !== undefined) order.set(row["id"] as string, Number(r["created_seq"]))
        const written = hasVersion ? Number(r["spec_version"]) : spec.version
        if (e.appendOnly && written < spec.version) older.push({ entity: e.name, id: row["id"] as string, version: written })
      }
      // Creation order, as the interpreter iterates rows: by the row sequence, independent of ids. Rows
      // written before it existed come first, by creation time, then a numeric id suffix, then id.
      const seq = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0)
      const ordinal = (r: AnyRow) => order.get(r.id) ?? -1
      loaded.sort((a, b) => ordinal(a) - ordinal(b) || a.createdAt - b.createdAt || seq(a.id) - seq(b.id) || a.id.localeCompare(b.id))
      tables.set(e.name, new Map(loaded.map((r) => [r.id, r])))
      for (const [id, n] of order) createdSeq.set(`${e.name}:${id}`, n)
    }
    const meta = yield* readMeta
    // The sequence default ids are made from: never below an id already stored (data adopted or written
    // without one has no `seq`, and the next default id must not repeat one).
    let highest = 0
    for (const rows of tables.values()) {
      for (const id of rows.keys()) {
        // An id whose numeric suffix is not a safe integer cannot be one the default generator made: only it is ignored.
        const suffix = Number(/(\d+)$/.exec(id)?.[1] ?? 0)
        if (Number.isSafeInteger(suffix)) highest = Math.max(highest, suffix)
      }
    }
    const stored = Number(meta.get("seq") ?? 0)
    let store: Store = { tables, seq: Math.max(Number.isSafeInteger(stored) && stored > 0 ? stored : 0, highest) }
    if (older.length) {
      for (const { entity, id, version } of older) {
        if (!migrationPath(history.migrations, version, spec.version)) return yield* new MigrationError({ message: `${entity} ${id} was written under v${version} and there is no migration path to v${spec.version}` })
      }
      // Each historical step's backfills see the world as the planner saw it at that step (upcastWorld).
      const snapshotAt = (version: number) => (version === spec.version ? spec : history.snapshots.find((s) => s.version === version))
      // Historical views hold only rows that existed when each step ran: append-only rows by the version
      // that wrote them; mutable rows by the row sequence against the boundary recorded when the step was
      // applied (rows without one were written before rows were sequenced, so before any such step), or,
      // for steps recorded before boundaries were, by creation time against the step's clock.
      store = upcastWorld(store, older, history.migrations, spec, snapshotAt, {
        existed: (m, entity, row) => {
          const record = stepRecord(meta, m)
          if (record.rows !== undefined) {
            const n = createdSeq.get(`${entity}:${row.id}`)
            return n === undefined || n <= record.rows
          }
          return record.at === undefined || row.createdAt <= record.at
        }
      })
    }
    return { store, now: Number(meta.get("now") ?? 0), upcast: older.length }
  })

/**
 * What a migration step's meta record says about when it ran: the clock
 * (`at`) and the last value of the row sequence before its data step
 * (`rows`). Either is undefined when the step was recorded without it.
 */
const stepRecord = (meta: ReadonlyMap<string, string>, m: Migration): { readonly at?: number; readonly rows?: number } => {
  const raw = meta.get(`migration:${m.from}->${m.to}`)
  if (!raw) return {}
  try {
    const record = JSON.parse(raw) as { readonly at?: unknown; readonly rows?: unknown }
    return { ...(typeof record.at === "number" ? { at: record.at } : {}), ...(typeof record.rows === "number" ? { rows: record.rows } : {}) }
  } catch {
    return {}
  }
}

/** The last value the row sequence handed out (0: none yet). */
const rowSequenceValue = Effect.gen(function*() {
  const n = yield* Storage
  const [row] = yield* run<{ last_value: string | number; is_called: boolean }>(`SELECT last_value, is_called FROM ${n.rowSequence}`)
  return row ? (row.is_called ? Number(row.last_value) : Number(row.last_value) - 1) : 0
})

/**
 * Tables made before rows were sequenced get the row sequence and an empty
 * `created_seq` column (their rows keep NULL: they come first, in the order
 * they had); new rows are numbered from now on.
 */
const ensureRowOrder = (spec: SpecSnapshot) =>
  Effect.gen(function*() {
    const n = yield* Storage
    yield* run(`CREATE SEQUENCE IF NOT EXISTS ${n.rowSequence}`)
    const tables = schemaOf(spec, n).tables.map((t) => t.name)
    const missing = yield* run<{ table_name: string }>(
      `SELECT t.table_name FROM information_schema.tables t WHERE t.table_schema = current_schema() AND t.table_name = ANY($1::text[])
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'created_seq')`,
      [tables]
    )
    for (const { table_name } of missing) {
      yield* run(`ALTER TABLE "${table_name}" ADD COLUMN created_seq bigint`)
      yield* run(`ALTER TABLE "${table_name}" ALTER COLUMN created_seq SET DEFAULT nextval('${n.rowSequence}'::regclass)`)
    }
    return missing.map((m) => `added created_seq to ${m.table_name}`)
  })

/** Meta keys Ontic owns: an adapter may not forget them. */
const RESERVED = new Set(["spec_version", "spec_hash", "now", "seq", "seed", "lock_key"])

const refuseReservedForget = (adopt: UnstampedAdapter | undefined) => {
  const reserved = (adopt?.forget ?? []).filter((k) => RESERVED.has(k) || k.startsWith("migration:"))
  return reserved.length
    ? Effect.fail(new MigrationError({ message: `The adopt adapter would forget ${reserved.join(", ")}: these meta keys are reserved for Ontic's own records; forget only the application's keys` }))
    : Effect.void
}

/**
 * Unstamped data is adopted as version `spec` only when its tables enforce
 * what a fresh install of that version would: columns, rules, append-only
 * triggers, defaults (compared through the catalog). Append-only tables may
 * lack spec_version (data written before rows were stamped); a migration
 * adds it. Otherwise nothing is stamped.
 */
const verifyAdoption = (spec: SpecSnapshot) =>
  Effect.gen(function*() {
    const differences = yield* freshInstallDifferences(spec, { version: spec.version, ignoreVersionColumn: true })
    if (differences.length) {
      return yield* new MigrationError({
        message: `Refusing to adopt the unstamped data as v${spec.version}: its tables do not enforce what a fresh install of v${spec.version} does (${differences.slice(0, 6).join("; ")}${differences.length > 6 ? `; and ${differences.length - 6} more` : ""}). Bring the schema to v${spec.version}'s, then adopt it`
      })
    }
  })

/** Bring storage made by earlier previews to the current form: index-backed rules, the row sequence. */
const upgradeStorage = (spec: SpecSnapshot) =>
  Effect.gen(function*() {
    const changes = yield* upgradeIndexRules(spec)
    return [...changes, ...(yield* ensureRowOrder(spec))]
  })

/** The columns rows are written to: spec_version and created_seq take their defaults. */
const columnsOf = (schema: DbSchema, entity: string) => schema.tables.find((t) => t.entity === entity)!.columns.filter((c) => c.name !== "spec_version" && c.name !== "created_seq")

const fieldOfColumn = (column: string) =>
  column === "created_at" ? "createdAt" : column === "state_entered_at" ? "stateEnteredAt" : column

const valueFor = (spec: SpecSnapshot, entity: string) => {
  const time = isTime(spec, entity)
  const fields = new Map(spec.entities.find((e) => e.name === entity)!.fields.map((f) => [columnName(f.name), f.name]))
  return (row: AnyRow, column: string) => {
    const field = fields.get(column) ?? fieldOfColumn(column)
    const v = row[field]
    if (v === undefined || v === null) return null
    return time(field) ? new Date(v as number) : v
  }
}

/**
 * Write `after` over `before` (same names): new rows are inserted, changed
 * rows of mutable tables updated (every row of the tables in `force`, whose
 * columns were converted in place); append-only rows already stored are left
 * as written.
 */
/** Which rows writing `after` over `before` inserts and updates (the data step's rule, also used to count them). */
export const rowWrites = (spec: SpecSnapshot, before: Store | undefined, after: Store, force: ReadonlySet<string> = new Set()) =>
  spec.entities.map((e) => {
    const old = before?.tables.get(e.name)
    const insert: Array<AnyRow> = []
    const update: Array<AnyRow> = []
    for (const row of after.tables.get(e.name)?.values() ?? []) {
      const prior = old?.get(row.id)
      if (!prior) insert.push(row)
      else if (!e.appendOnly && (force.has(e.name) || JSON.stringify(sorted(prior)) !== JSON.stringify(sorted(row)))) update.push(row)
    }
    return { entity: e.name, insert, update }
  })

export const writeWorld = (spec: SpecSnapshot, before: Store | undefined, after: Store, options: { readonly force?: ReadonlySet<string> } = {}) =>
  Effect.gen(function*() {
    const written: Record<string, { inserted: number; updated: number }> = {}
    for (const { entity, insert, update } of rowWrites(spec, before, after, options.force)) {
      yield* writeRows(spec, entity, insert, update)
      if (insert.length || update.length) written[entity] = { inserted: insert.length, updated: update.length }
    }
    return written
  })

/** Insert and update rows of one entity, as `spec` describes its table (append-only rows get the column default as their version). */
export const writeRows = (spec: SpecSnapshot, entity: string, insert: ReadonlyArray<AnyRow>, update: ReadonlyArray<AnyRow>) =>
  Effect.gen(function*() {
    if (!insert.length && !update.length) return
    const columns = columnsOf(schemaOf(spec), entity)
    const value = valueFor(spec, entity)
    const t = tableName(entity)
    for (const row of insert) {
      yield* run(`INSERT INTO "${t}" (${columns.map((c) => `"${c.name}"`).join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, columns.map((c) => value(row, c.name)))
    }
    const set = columns.filter((c) => c.name !== "id")
    for (const row of update) {
      yield* run(`UPDATE "${t}" SET ${set.map((c, i) => `"${c.name}" = $${i + 1}`).join(", ")} WHERE id = $${set.length + 1}`, [...set.map((c) => value(row, c.name)), row.id])
    }
  })

const sorted = (row: AnyRow) => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))

/** A world as comparable text: every row of every table, keys sorted. */
const canonical = (store: Store) =>
  JSON.stringify([...store.tables].sort(([a], [b]) => a.localeCompare(b)).map(([e, rows]) => [e, [...rows.values()].map((r) => JSON.stringify(sorted(r))).sort()]))

// ---------------------------------------------------------------- timers and outbox

/** The pending timer schedule, as stored after the last commit (undefined: the database never kept one). */
export const readSchedule = Effect.gen(function*() {
  const n = yield* Storage
  if ((yield* existing([n.timers])).length === 0) return undefined
  const rows = yield* run<{ timer: string; entity: string; row_id: string; due_at: string | number }>(`SELECT timer, entity, row_id, due_at FROM ${n.timers}`)
  return rows.map((r): Due => ({ timer: r.timer, entity: r.entity, id: r.row_id, at: Number(r.due_at) }))
})

/** Store when every pending timer is due, so a later spec can tell which deadlines it moves. */
export const saveSchedule = (o: Ontology, store: Store) =>
  Effect.gen(function*() {
    const n = yield* Storage
    yield* run(timersDdl(n))
    // Only what changed is written: deadlines that went or moved are deleted, new and moved ones inserted.
    const key = (timer: string, id: string) => `${timer}\u0000${id}`
    const stored = new Map((yield* run<{ timer: string; row_id: string; due_at: string | number }>(`SELECT timer, row_id, due_at FROM ${n.timers}`)).map((r) => [key(r.timer, r.row_id), { timer: r.timer, id: r.row_id, at: Number(r.due_at) }]))
    const wanted = new Map(dueTimers(o, store, Number.MAX_SAFE_INTEGER).map((d) => [key(d.timer, d.id), d]))
    const gone = [...stored].filter(([k, d]) => wanted.get(k)?.at !== d.at).map(([, d]) => d)
    for (let i = 0; i < gone.length; i += 200) {
      const chunk = gone.slice(i, i + 200)
      yield* run(`DELETE FROM ${n.timers} WHERE (timer, row_id) IN (${chunk.map((_, k) => `($${k * 2 + 1}, $${k * 2 + 2})`).join(", ")})`, chunk.flatMap((d) => [d.timer, d.id]))
    }
    const due = [...wanted].filter(([k, d]) => stored.get(k)?.at !== d.at).map(([, d]) => d)
    for (let i = 0; i < due.length; i += 200) {
      const chunk = due.slice(i, i + 200)
      yield* run(
        `INSERT INTO ${n.timers} (timer, entity, row_id, due_at) VALUES ${chunk.map((_, k) => `($${k * 4 + 1}, $${k * 4 + 2}, $${k * 4 + 3}, $${k * 4 + 4})`).join(", ")}`,
        chunk.flatMap((d) => [d.timer, d.entity, d.id, d.at])
      )
    }
  })

/** Queue messages for delivery after the surrounding transaction commits. */
export const writeOutbox = (outbox: ReadonlyArray<OutboxMessage>, version: number) =>
  Effect.gen(function*() {
    const n = yield* Storage
    yield* run(outboxDdl(n))
    for (const statement of outboxColumns(n)) yield* run(statement)
    for (const m of outbox) yield* run(`INSERT INTO ${n.outbox} (service, payload, by_action, spec_version) VALUES ($1, $2, $3, $4)`, [m.service, JSON.stringify(m.payload), m.by ?? null, version])
  })

/** Set one meta value (inside the caller's transaction). */
export const setMeta = (key: string, value: string) =>
  Effect.flatMap(Storage, (n) => run(`INSERT INTO ${n.meta} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, value]))

// ---------------------------------------------------------------- intermediate versions

/** What a snapshot alone can check on a world: each row's shape (state, required fields, types, ranges, references) and the constraints. */
export const snapshotProblems = (spec: SpecSnapshot, store: Store): Array<Violation> => {
  const out: Array<Violation> = []
  for (const e of spec.entities) {
    for (const row of store.tables.get(e.name)?.values() ?? []) {
      const at = `${e.name} ${row.id}`
      if (e.states.length && !e.states.includes(row.state)) out.push({ layer: "shape", rule: `${e.name}.state`, message: `${at} has unknown state ${row.state}`, entity: e.name, id: row.id })
      for (const f of e.fields) {
        const v = row[f.name]
        if (v === undefined || v === null) {
          if (!f.optional) out.push({ layer: "shape", rule: `${e.name}.${f.name}`, message: `${at} has no ${f.name} (${e.name}.${f.name} is required in v${spec.version})`, entity: e.name, id: row.id })
          continue
        }
        const typed = f.kind === "bool" ? typeof v === "boolean" : f.kind === "int" || f.kind === "money" || f.kind === "time" ? Number.isInteger(v) : typeof v === "string"
        if (!typed) out.push({ layer: "shape", rule: `${e.name}.${f.name}`, message: `${at}: ${f.name} is not a ${f.kind}`, entity: e.name, id: row.id })
        if (f.kind === "enum" && !(f.values ?? []).includes(v as string)) out.push({ layer: "shape", rule: `${e.name}.${f.name}`, message: `${at}: ${f.name}=${String(v)} is not one of ${(f.values ?? []).join(", ")}`, entity: e.name, id: row.id })
        if (typeof v === "number" && ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max))) out.push({ layer: "shape", rule: `${e.name}.${f.name}`, message: `${at}: ${f.name}=${v} is out of range`, entity: e.name, id: row.id })
        if (f.kind === "ref" && !store.tables.get(f.target!)?.has(v as string)) out.push({ layer: "shape", rule: `${e.name}.${f.name}`, message: `${at}: ${f.name} points to missing ${f.target} ${String(v)}`, entity: e.name, id: row.id })
      }
    }
  }
  return [...out, ...checkConstraints({ constraints: spec.constraints } as Ontology, snapshotView(spec, store))]
}

/**
 * Timer occurrences an intermediate version would already have due at the
 * stored clock. Rows in a timer's state count; a timer the target declares
 * identically is evaluated with the target's `at` (same declaration and
 * revision, same code), any other conservatively counts as due.
 */
/** The target's code stands in for an intermediate version's rule only when the declaration and every parameter it reads are the same. */
const sameRule = (spec: SpecSnapshot, current: SpecSnapshot, uses: ReadonlyArray<string> | undefined, a: unknown, b: unknown) =>
  a !== undefined && sameCanonical(a, b) && (uses ?? []).every((k) => sameCanonical(spec.parameters?.[k] ?? null, current.parameters?.[k] ?? null))

const invariantsInIntermediate = (spec: SpecSnapshot, store: Store, target: Ontology, current: SpecSnapshot) => {
  const stepwise: Array<string> = []
  const broken: Array<string> = []
  const view = snapshotView(spec, store)
  for (const inv of spec.invariants) {
    const rows = [...(store.tables.get(inv.over)?.values() ?? [])].filter((r) => !inv.whenStates || inv.whenStates.includes(r.state))
    if (!rows.length) continue
    const same = current.invariants.find((x) => x.name === inv.name)
    if (!sameRule(spec, current, inv.uses, same && canonicalInvariant(same), canonicalInvariant(inv))) {
      stepwise.push(`${inv.name} over ${rows.length} ${inv.over} row(s)`)
      continue
    }
    const code = target.invariants.find((x) => x.name === inv.name)!
    for (const row of rows) {
      let verdict: true | string
      try {
        verdict = code.holds(row, view)
      } catch (e) {
        verdict = `threw ${String(e)}`
      }
      if (verdict !== true) broken.push(`invariant ${inv.name} on ${inv.over} ${row.id}: ${verdict}`)
    }
  }
  return { stepwise, broken }
}

const dueInIntermediate = (spec: SpecSnapshot, store: Store, target: Ontology, current: SpecSnapshot, now: number): Array<string> => {
  const out: Array<string> = []
  const view = snapshotView(spec, store)
  for (const t of spec.timers) {
    const rows = [...(store.tables.get(t.entity)?.values() ?? [])].filter((r) => r.state === t.state)
    if (!rows.length) continue
    // The target's code stands for this version's only if the declaration and every parameter it reads are the same.
    const same = current.timers.find((x) => x.name === t.name)
    const at = sameRule(spec, current, t.uses, same && canonicalTimer(same), canonicalTimer(t)) ? target.timers[t.name]!.at : undefined
    for (const row of rows) {
      let due = true
      if (at) {
        try {
          due = at(row, view) <= now
        } catch {
          due = true
        }
      }
      if (due) out.push(`${t.name} on ${t.entity} ${row.id}${at ? "" : " (its code is not the running version's)"}`)
    }
  }
  return out
}

// ---------------------------------------------------------------- planning and applying

export interface MigrationPlan {
  readonly from: number
  readonly to: number
  readonly changes: ReadonlyArray<SpecChange>
  readonly steps: ReadonlyArray<MigrationStep & { readonly sql: MigrationSql; readonly before: Store; readonly after: Store; readonly force: ReadonlySet<string> }>
  readonly report: MigrationReport
  readonly now: number
  /** False when the database kept no timer schedule (written before versions): moved deadlines cannot be told. */
  readonly scheduleKnown: boolean
  /** Planned under the engine's lock, so no action ran in between. */
  readonly locked: boolean
  /** The data had no version stamp and an adapter identified its version (it is stamped when applied). */
  readonly adopted: boolean
  /** What bringing storage made by an earlier preview to the current form changed (when applied). */
  readonly storage?: ReadonlyArray<string>
  /** New rows the data step inserts (from repairs and timers), by entity. */
  readonly inserted: Readonly<Record<string, number>>
}

/**
 * Work out the whole migration in memory, under the engine's lock (in its
 * own transaction, or the caller's), reading the database but writing nothing.
 */
export interface MigrationOptions {
  /** Ids for rows repairs and timers create (default `<entity>-<seq>`); use the engine's. */
  readonly newId?: (entity: string, seq: number) => string
  /** Adopt data written before the database carried a version stamp. */
  readonly adopt?: UnstampedAdapter
  /**
   * The engine's clock. `virtual` (the default): the stored clock. `wall`: the
   * later of the stored clock and Effect's `Clock`; timers due by then fire as
   * part of the migration.
   */
  readonly clock?: "virtual" | "wall"
}

export const planMigration = (target: Ontology, history: SpecHistory, options: MigrationOptions = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* lock
      yield* checkLockKey(false)
      const current = snapshot(target)
      yield* refuseReservedForget(options.adopt)
      const verdict = decide(yield* inspect(target, history), history, current, options.adopt)
      if (verdict.kind === "refuse") return yield* new MigrationError({ message: `Refusing to migrate: ${verdict.reason}` })
      if (verdict.kind === "fresh") return yield* new MigrationError({ message: "The database is empty: nothing to migrate" })
      if (verdict.kind === "current") return yield* new MigrationError({ message: `The database is already at v${current.version}` })
      const steps = yield* validatePath(target, history, verdict.from)
      const oldSpec = steps[0]!.from
      const loaded = yield* loadWorld(oldSpec, history)
      const n = yield* Storage
      const now = options.clock === "wall" ? Math.max(loaded.now, yield* Clock.currentTimeMillis) : loaded.now
      const schedule = yield* readSchedule
      const planned: Array<MigrationPlan["steps"][number]> = []
      let store = loaded.store
      let report: MigrationReport | undefined
      // What earlier steps' backfills could not decide counts as much as the last step's.
      const earlier: Array<MigrationReport["unresolved"][number]> = []
      for (const step of steps) {
        const before = store
        if (step.to.version === current.version) {
          const r = migrateWorld(step.from, target, step.migration, store, { now, ...(schedule ? { before: schedule } : {}), ...(options.newId ? { newId: options.newId } : {}) })
          store = r.store
          report = {
            ...r.report,
            unresolved: [...earlier, ...r.report.unresolved],
            problems: [
              ...earlier.map((u) => ({ layer: "migration" as const, rule: `backfill:${u.entity}.${u.field}`, message: `${u.entity} ${u.id}: ${u.reason}`, entity: u.entity, id: u.id })),
              ...r.report.problems
            ]
          }
        } else {
          const t = transformWorldReporting(step.from, step.to, step.migration, store)
          store = t.store
          earlier.push(...t.unresolved)
          // First its timers: they would fire at the stored clock while it runs, before it judges its
          // data, and may change what it would find (a rule they restore). Only the running version has
          // their actions as code. A timer the target declares identically is evaluated with the target's code;
          // any other with rows in its state counts as due.
          const due = dueInIntermediate(step.to, store, target, current, now)
          if (due.length) {
            return yield* new MigrationError({
              message: `Under v${step.to.version} timers would already have fired (${due.slice(0, 5).join("; ")}), with actions only v${step.to.version} has as code: upgrade stepwise (deploy v${step.to.version} first, then v${current.version})`
            })
          }
          // An intermediate version is checked as far as its snapshot can be: shape and constraints (data).
          const broken = snapshotProblems(step.to, store)
          if (broken.length) {
            return yield* new MigrationError({ message: `Migration v${step.migration.from}→v${step.migration.to} leaves data v${step.to.version} does not allow: ${broken.slice(0, 5).map((v) => v.message).join("; ")}`, report: { problems: broken } })
          }
          // Its invariants are code, too: one the target declares identically (same declaration, same
          // parameter values) is checked with the target's code; any other over rows that exist means
          // only that version can judge the data (it would have refused, or not): stepwise.
          const judged = invariantsInIntermediate(step.to, store, target, current)
          if (judged.stepwise.length) {
            return yield* new MigrationError({
              message: `v${step.to.version} has invariants only its own code can check (${judged.stepwise.slice(0, 5).join("; ")}): upgrade stepwise (deploy v${step.to.version} first, then v${current.version})`
            })
          }
          if (judged.broken.length) {
            return yield* new MigrationError({ message: `Migration v${step.migration.from}→v${step.migration.to} leaves data v${step.to.version} does not allow: ${judged.broken.slice(0, 5).join("; ")}` })
          }
        }
        // Columns converted in place (USING NULL) get every row written again.
        const force = new Set(diffSpecs(step.from, step.to, step.migration).filter((c) => c.kind === "field.typeChanged").map((c) => c.subject.split(".")[0]!))
        planned.push({ ...step, sql: migrationSql(step.from, step.to, step.migration, n), before, after: store, force })
      }
      // What the data step will write, counted by the rule it writes by (renames are structural, converted columns rewrite every row).
      const rewritten: Record<string, number> = {}
      const inserted: Record<string, number> = {}
      for (const step of planned) {
        for (const w of rowWrites(step.to, renamedBefore(step), step.after, step.force)) {
          if (w.update.length) rewritten[w.entity] = (rewritten[w.entity] ?? 0) + w.update.length
          if (w.insert.length) inserted[w.entity] = (inserted[w.entity] ?? 0) + w.insert.length
        }
      }
      return {
        from: verdict.from,
        to: current.version,
        changes: steps.flatMap((s) => diffSpecs(s.from, s.to, s.migration)),
        steps: planned,
        report: { ...report!, rewritten },
        inserted,
        now,
        scheduleKnown: schedule !== undefined,
        locked: true,
        adopted: verdict.adopted
      } satisfies MigrationPlan
    }))
  }).pipe(Effect.mapError(fail))

/** Rows of the previous version under the step's new names, so unchanged rows are not rewritten. */
const renamedBefore = (step: MigrationPlan["steps"][number]): Store => ({
  seq: step.before.seq,
  tables: new Map(step.to.entities.map((e) => {
    const oldEntity = Object.entries(step.migration.renameEntities ?? {}).find(([, to]) => to === e.name)?.[0] ?? e.name
    const keep = new Set(e.fields.map((f) => f.name))
    return [e.name, new Map([...(step.before.tables.get(oldEntity)?.values() ?? [])].map((r) => [r.id, renameRow({ ...step.migration, mapStates: {}, backfill: {} }, oldEntity, r, keep)]))]
  }))
})

/**
 * Versioned NOT NULL checks on append-only tables are the engine's by an
 * explicit marker (a COMMENT, VERSIONED_NOT_NULL), which follows the check
 * through table and column renames. A check on a column that is now optional,
 * or gone, is dropped; nothing else is ever dropped here, and only the table
 * of this name in the current schema is looked at. Checks made before the
 * marker existed are adopted when they carry no comment at all and have
 * exactly the engine's shape: the name `…_v<N>_not_null`, the definition
 * `spec_version < N OR <col> IS NOT NULL` with the same N, on exactly those
 * two columns. A check with any other comment is never touched.
 */
const reconcileVersionedChecks = (spec: SpecSnapshot) =>
  Effect.gen(function*() {
    const n = yield* Storage
    for (const e of spec.entities.filter((x) => x.appendOnly)) {
      const required = new Set(e.fields.filter((f) => !f.optional).map((f) => columnName(f.name)))
      const table = tableName(e.name)
      const checks = yield* run<{ conname: string; def: string; mark: string | null; columns: string }>(
        `SELECT k.conname, pg_get_constraintdef(k.oid) AS def, obj_description(k.oid, 'pg_constraint') AS mark,
                array_to_string(ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey) ORDER BY a.attname), ',') AS columns
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema() AND c.relname = $1 AND k.contype = 'c'`,
        [table]
      )
      for (const k of checks) {
        const columns = k.columns.split(",").filter((x) => x !== "spec_version")
        if (columns.length !== 1 || !k.columns.split(",").includes("spec_version")) continue
        const column = columns[0]!
        // A check with any other comment is someone's own, whatever it looks like: never adopted.
        if (k.mark !== null && k.mark !== n.versionedNotNull) continue
        if (k.mark === null) {
          const named = /_v(\d+)_not_null$/.exec(k.conname)
          const shaped = /^CHECK \(\(\(spec_version < (\d+)\) OR \((\w+|"[^"]+") IS NOT NULL\)\)\)$/.exec(k.def)
          if (!named || !shaped || named[1] !== shaped[1] || shaped[2]!.replace(/^"(.*)"$/, "$1") !== column) continue
          yield* run(`COMMENT ON CONSTRAINT "${k.conname}" ON "${table}" IS '${n.versionedNotNull}'`)
        }
        if (!required.has(column)) yield* run(`ALTER TABLE "${table}" DROP CONSTRAINT "${k.conname}"`)
      }
    }
  })

/**
 * Apply a migration in one transaction. Refused, with nothing written, when
 * the path is invalid or the migrated data breaks a rule of the new version;
 * rolled back when the stored world, read back, is not the planned one.
 */
export const applyMigration = (target: Ontology, history: SpecHistory, options: MigrationOptions = {}) =>
  ownTransaction("apply").pipe(Effect.andThen(applyOwned(target, history, options)))

/**
 * Applying and dry-running a migration switch constraint checking
 * (`SET CONSTRAINTS ALL IMMEDIATE`) for the whole transaction and judge every
 * row the transaction can see: inside a caller's transaction they would check
 * the caller's unfinished writes and change its constraint mode. Refused.
 */
const ownTransaction = (what: "apply" | "dry run") =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* new MigrationError({ message: `A migration ${what} runs in its own transaction: it is refused inside a caller's transaction (commit or roll it back first)` })
    }
  })

const applyOwned = (target: Ontology, history: SpecHistory, options: MigrationOptions) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* lock
      yield* checkLockKey(true)
      return yield* applyPlanned(target, history, options, yield* planMigration(target, history, options))
    }))
  }).pipe(Effect.mapError(fail))

/**
 * Objects Ontic does not own that depend on a table a migration drops (views,
 * rules, foreign keys from other tables), named as they are now. A dropped
 * entity's table is looked up under the name it has before the migration.
 */
const externalDependents = (plan: MigrationPlan) =>
  Effect.gen(function*() {
    const n = yield* Storage
    const out: Array<string> = []
    for (let k = 0; k < plan.steps.length; k++) {
      const step = plan.steps[k]!
      const kept = new Set(step.to.entities.map((e) => e.name))
      const owned = new Set(schemaOf(step.from, n).constraints.map((c) => `${c.table}.${c.name}`))
      for (const e of step.from.entities) {
        if (kept.has(step.migration.renameEntities?.[e.name] ?? e.name)) continue
        // Its name before the whole migration: earlier steps' entity renames undone.
        let before = e.name
        for (let j = k - 1; j >= 0; j--) before = Object.entries(plan.steps[j]!.migration.renameEntities ?? {}).find(([, to]) => to === before)?.[0] ?? before
        const table = tableName(before)
        const found = yield* run<{ kind: string; name: string; on: string }>(
          `SELECT 'view' AS kind, v.relname AS name, '' AS on FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid JOIN pg_class v ON v.oid = r.ev_class
             JOIN pg_class t ON t.oid = d.refobjid JOIN pg_namespace s ON s.oid = t.relnamespace
             WHERE d.classid = 'pg_rewrite'::regclass AND s.nspname = current_schema() AND t.relname = $1 AND v.oid <> t.oid
           UNION
           SELECT 'foreign key' AS kind, k.conname AS name, c.relname AS on FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class t ON t.oid = k.confrelid
             JOIN pg_namespace s ON s.oid = t.relnamespace
             WHERE k.contype = 'f' AND s.nspname = current_schema() AND t.relname = $1 AND k.conrelid <> k.confrelid`,
          [table]
        )
        for (const d of found) {
          if (d.kind === "foreign key" && owned.has(`${d.on}.${d.name}`)) continue
          out.push(`${d.kind} ${d.name}${d.on ? ` on ${d.on}` : ""} (depends on ${table})`)
        }
      }
    }
    return [...new Set(out)]
  })

/** Apply a plan made in this transaction, under the lock (the apply, and the dry run that rolls it back). */
const applyPlanned = (target: Ontology, history: SpecHistory, options: MigrationOptions, plan: MigrationPlan) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql.withTransaction(Effect.gen(function*() {
      // Before anything changes: a table the migration drops must have no dependents Ontic does not own.
      const dependents = yield* externalDependents(plan)
      if (dependents.length) {
        return yield* new MigrationError({
          message: `Migration v${plan.from}→v${plan.to} drops tables that objects Ontic does not own depend on: ${dependents.join("; ")}. Ontic never drops what it does not own: drop or change those objects first`
        })
      }
      const storage = yield* upgradeStorage(plan.steps[0]!.from)
      if (plan.adopted) yield* verifyAdoption(plan.steps[0]!.from)
      if (plan.report.problems.length > 0) {
        return yield* new MigrationError({
          message: `Migration v${plan.from}→v${plan.to} refused: the migrated data breaks ${plan.report.problems.length} rule(s) of v${plan.to}: ${plan.report.problems.slice(0, 5).map((p) => p.message).join("; ")}`,
          report: plan.report
        })
      }
      // Every row that exists now existed when these steps ran; rows the data step creates do not.
      const boundary = yield* rowSequenceValue
      for (const step of plan.steps) {
        for (const statement of step.sql.before) yield* run(statement)
        yield* reconcileVersionedChecks(step.to)
        yield* writeWorld(step.to, renamedBefore(step), step.after, { force: step.force })
        // Deferred foreign keys are checked now: a table with pending checks cannot be altered.
        yield* run(`SET CONSTRAINTS ALL IMMEDIATE`)
        for (const statement of step.sql.after) yield* run(statement)
        yield* run(`SET CONSTRAINTS ALL DEFERRED`)
        yield* setMeta(`migration:${step.migration.from}->${step.migration.to}`, JSON.stringify({ description: step.migration.description, statements: step.sql.before.length + step.sql.after.length, at: plan.now, rows: boundary }))
      }
      const final = plan.steps.at(-1)!.after
      yield* writeOutbox(plan.report.outbox, plan.to)
      yield* setMeta("spec_version", String(plan.to))
      yield* setMeta("spec_hash", snapshot(target).hash)
      // Adopted data is stamped now: the adapter's own keys go, as on the path that adopts without migrating.
      const n = yield* Storage
      if (plan.adopted) for (const key of options.adopt?.forget ?? []) yield* run(`DELETE FROM ${n.meta} WHERE key = $1`, [key])
      yield* setMeta("seq", String(final.seq))
      yield* setMeta("now", String(plan.now))
      yield* saveSchedule(target, final)
      // Deferred checks (foreign keys, constraint triggers) run now, not at COMMIT: a dry run sees them too.
      yield* run(`SET CONSTRAINTS ALL IMMEDIATE`)
      // Read the stored world back as the new version describes it: it must be the planned one.
      const stored = yield* loadWorld(snapshot(target), history)
      if (canonical(stored.store) !== canonical(final)) {
        const want = canonical(final)
        const got = canonical(stored.store)
        let i = 0
        while (i < want.length && want[i] === got[i]) i++
        return yield* new MigrationError({ message: `Migration v${plan.from}→v${plan.to} rolled back: the stored data read back differs from the plan near …${got.slice(Math.max(0, i - 80), i + 80)}…` })
      }
      return storage.length ? { ...plan, storage } : plan
    }))
  }).pipe(Effect.mapError(fail))

// ---------------------------------------------------------------- startup

export interface StartupOptions extends MigrationOptions {
  readonly history: SpecHistory
  /**
   * Seed an empty database with this seed of the spec. Without it a new
   * database gets the schema and no rows: seeding is a demo's or a test's choice.
   */
  readonly seed?: string
  /** Start even when the stored data breaks rules of the current version (an explicit, logged override). */
  readonly allowBrokenData?: boolean
}

export type StartupResult =
  | { readonly kind: "fresh"; readonly seeded: boolean }
  | { readonly kind: "current"; readonly stamped: boolean }
  | { readonly kind: "migrated"; readonly plan: MigrationPlan }

/** Decide and act, in one transaction under the engine's lock. Refuses with MigrationError. */
export const startup = (o: Ontology, options: StartupOptions) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const n = yield* Storage
    // Decided before this function's own transaction: a migration may only run in a transaction it owns.
    const owned = yield* Effect.exit(ownTransaction("apply"))
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* lock
      yield* run(metaDdl(n))
      yield* checkLockKey(true)
      yield* run(outboxDdl(n))
      for (const statement of outboxColumns(n)) yield* run(statement)
      yield* run(timersDdl(n))
      const current = snapshot(o)
      const unsound = sqlFindings(o, n)
      if (unsound.length) return yield* new MigrationError({ message: `Refusing to start: the ${o.name} v${current.version} schema cannot be generated: ${unsound.join("; ")}` })
      yield* refuseReservedForget(options.adopt)
      const verdict = decide(yield* inspect(o, options.history), options.history, current, options.adopt)
      switch (verdict.kind) {
        case "refuse":
          return yield* new MigrationError({ message: `Refusing to start: ${verdict.reason}` })
        case "fresh": {
          // No stamp and no rows. Tables with the names of any version's entities are not Ontic's to drop
          // or take over: only an exact fresh install of this version (left without its stamp) is kept.
          const leftover = (yield* inspect(o, options.history)).tables
          if (leftover.length) {
            const wanted = schemaOf(o, n).tables.map((t) => t.name)
            const differences = [
              ...leftover.filter((t) => !wanted.includes(t)).map((t) => `table ${t} is not one of v${current.version}'s`),
              ...wanted.filter((t) => !leftover.includes(t)).map((t) => `table ${t} is missing`),
              ...(leftover.length === wanted.length ? yield* freshInstallDifferences(o) : [])
            ]
            if (differences.length) {
              return yield* new MigrationError({
                message: `Refusing to start: tables ${leftover.join(", ")} exist, the database has no version stamp, and they are not a fresh install of ${o.name} v${current.version} (${differences.slice(0, 5).join("; ")}). Ontic does not drop or take over tables it did not create: drop them yourself, or adopt them with an adapter`
              })
            }
            for (const statement of prelude(n)) yield* run(statement)
          } else for (const statement of ddl(o, n).statements) yield* run(statement)
          let store = emptyStore(o)
          let now = yield* Clock.currentTimeMillis
          if (options.seed !== undefined) {
            const seed = o.seeds[options.seed]
            if (!seed) return yield* new MigrationError({ message: `Unknown seed ${options.seed}` })
            const built = buildSeed(o, seed, options.newId)
            if (built.problems.length) return yield* new MigrationError({ message: `Seed ${options.seed} breaks the rules: ${built.problems.map((p) => p.message).join("; ")}` })
            yield* writeWorld(current, undefined, built.store)
            store = built.store
            now = seed.now
            yield* setMeta("seed", options.seed)
          }
          for (const [k, v] of [["spec_version", String(current.version)], ["spec_hash", current.hash], ["now", String(now)], ["seq", String(store.seq)]] as const) yield* setMeta(k, v)
          yield* saveSchedule(o, store)
          return { kind: "fresh", seeded: options.seed !== undefined } as StartupResult
        }
        case "current": {
          const storage = yield* upgradeStorage(current)
          if (storage.length) yield* Effect.logInfo(`Storage upgraded: ${storage.join("; ")}`)
          if (verdict.adopted) yield* verifyAdoption(current)
          const { store } = yield* loadWorld(current, options.history)
          const view = viewOf(o, store)
          const problems = [...checkShape(o, view), ...checkConstraints(o, view), ...checkInvariants(o, view)]
          if (problems.length && !options.allowBrokenData) {
            return yield* new MigrationError({ message: `Refusing to start: the stored data breaks ${problems.length} rule(s) of v${current.version}: ${problems.slice(0, 5).map((p) => p.message).join("; ")}` })
          }
          if (problems.length) yield* Effect.logWarning(`Starting on data that breaks ${problems.length} rule(s) (allowBrokenData): ${problems.slice(0, 5).map((p) => p.message).join("; ")}`)
          if (verdict.adopted) {
            yield* setMeta("spec_version", String(current.version))
            yield* setMeta("spec_hash", current.hash)
            for (const key of options.adopt?.forget ?? []) yield* run(`DELETE FROM ${n.meta} WHERE key = $1`, [key])
          }
          // The schedule of pending timers matches the data (adopted data, or a preview database, may
          // have none); written as a diff, so nothing is written when it already does.
          yield* saveSchedule(o, store)
          return { kind: "current", stamped: verdict.adopted } as StartupResult
        }
        case "migrate":
          if (owned._tag === "Failure") {
            return yield* new MigrationError({ message: `Refusing to start: the database needs a migration, and a migration apply runs in its own transaction: start the engine outside the caller's transaction` })
          }
          return {
            kind: "migrated",
            plan: yield* applyOwned(o, options.history, options).pipe(Effect.mapError((e) => new MigrationError({ message: `Refusing to start: ${e.message}`, ...(e.report ? { report: e.report } : {}) })))
          } as StartupResult
      }
    }))
  }).pipe(Effect.mapError(fail))

/**
 * Install a world as version `spec` of a spec held it, in one transaction:
 * the schema of that version (snapshot or spec), the rows, the stamp, the
 * clock, the id sequence and, when given, the timer schedule. For fixtures,
 * tests and demos of older versions (a migration's starting point); refused
 * on a database that already has tables of that version.
 */
export const installWorld = (
  spec: SpecShape,
  world: { readonly store: Store; readonly now: number; readonly schedule?: ReadonlyArray<Due> }
) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const n = yield* Storage
    const shape = "glossary" in spec ? snapshot(spec) : spec
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* lock
      for (const statement of ddl(shape, n).statements) yield* run(statement)
      yield* writeWorld(shape, undefined, world.store)
      for (const [k, v] of [["spec_version", String(shape.version)], ["spec_hash", shape.hash], ["now", String(world.now)], ["seq", String(world.store.seq)], ["lock_key", String(n.lockKey)]] as const) yield* setMeta(k, v)
      yield* run(timersDdl(n))
      for (const d of world.schedule ?? []) yield* run(`INSERT INTO ${n.timers} (timer, entity, row_id, due_at) VALUES ($1, $2, $3, $4)`, [d.timer, d.entity, d.id, d.at])
    }))
  }).pipe(Effect.mapError(fail))

/** Create a fresh database at the target version (no data). */
export const createSchema = (target: Ontology) =>
  Effect.gen(function*() {
    const n = yield* Storage
    for (const statement of ddl(target, n).statements) yield* run(statement)
    yield* setMeta("spec_version", String(snapshot(target).version))
    yield* setMeta("spec_hash", snapshot(target).hash)
  })

// ---------------------------------------------------------------- reading a plan

export const formatPlan = (plan: MigrationPlan): string => {
  const lines: Array<string> = [`Migration v${plan.from} → v${plan.to}`, ``]
  if (plan.storage?.length) lines.push(`Storage upgraded:`, ...plan.storage.map((c) => `  ${c}`), ``)
  lines.push(`Spec changes:`)
  for (const c of plan.changes) lines.push(`  [${c.class}] ${c.subject}: ${c.detail}`)
  lines.push(``, `Data:`)
  for (const [e, n] of Object.entries(plan.report.rewritten)) if (n) lines.push(`  ${e}: ${n} row(s) rewritten`)
  for (const [e, n] of Object.entries(plan.inserted)) if (n) lines.push(`  ${e}: ${n} new row(s)`)
  for (const [e, n] of Object.entries(plan.report.upcast)) if (n) lines.push(`  ${e}: ${n} append-only row(s) upcast on read (stored rows unchanged)`)
  for (const r of plan.report.repairs) lines.push(`  repair ${r.rule}: ${r.action} on ${r.id} ${r.ok ? "ok" : `FAILED (${r.message})`}`)
  for (const t of plan.report.fired) lines.push(`  due now under v${plan.to}: ${t.timer} → ${t.action} on ${t.id}`)
  for (const m of plan.report.outbox) lines.push(`  outbox: ${m.service} ${JSON.stringify(m.payload)} (from ${m.by ?? "?"}), sent after commit`)
  lines.push(``, `Timers whose deadline moves:`)
  if (!plan.scheduleKnown) lines.push(`  unknown: the database kept no timer schedule before it had a version (it does from now on)`)
  else if (plan.report.timers.length === 0) lines.push(`  none`)
  for (const t of plan.report.timers) lines.push(`  ${t.timer} ${t.id}: ${t.before ?? "—"} → ${t.after ?? "—"}`)
  lines.push(``, `Rules of v${plan.to} the migrated data breaks:`)
  if (plan.report.problems.length === 0) lines.push(`  none`)
  for (const p of plan.report.problems) lines.push(`  ✗ [${p.layer}:${p.rule}] ${p.message}`)
  for (const s of plan.steps) {
    lines.push(``, `SQL v${s.migration.from} → v${s.migration.to} (before the data step):`, ...s.sql.before.map((x) => `  ${x}`))
    lines.push(`SQL (after the data step):`, ...s.sql.after.map((x) => `  ${x}`))
  }
  return lines.join("\n")
}

class DryRunDone extends Schema.TaggedError<DryRunDone>()("DryRunDone", {
  applied: Schema.Boolean,
  error: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.Unknown),
  upToDate: Schema.optional(Schema.Boolean),
  storage: Schema.optional(Schema.Array(Schema.String))
}) {}

/**
 * Bring storage made by an earlier preview to the current form (rule
 * constraints, the row sequence, the lock key), in its own transaction under
 * the lock, whatever version the data is at; the startup does the same.
 * Returns what changed (nothing when the storage is current).
 */
export const upgradeStorageTo = (target: Ontology, history: SpecHistory, options: MigrationOptions = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* ownTransaction("apply")
    return yield* sql.withTransaction(Effect.gen(function*() {
      yield* lock
      const current = snapshot(target)
      const verdict = decide(yield* inspect(target, history), history, current, options.adopt)
      if (verdict.kind === "fresh" || verdict.kind === "refuse" || verdict.adopted) return [] as ReadonlyArray<string>
      yield* checkLockKey(true)
      const stored = verdict.kind === "current" ? current : history.snapshots.find((s) => s.version === verdict.from)
      return stored ? yield* upgradeStorage(stored) : []
    }))
  }).pipe(Effect.mapError(fail))

/**
 * The dry run: plan, then run the whole migration (structural SQL, data
 * step, readback) inside a transaction that is always rolled back. A dry run
 * that applies means the apply will succeed on the same data.
 */
export const dryRunMigration = (target: Ontology, history: SpecHistory, options: MigrationOptions = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const outside = yield* Effect.exit(ownTransaction("dry run"))
    if (outside._tag === "Failure") return { applied: false, error: describeError(Cause.squash(outside.cause)) }
    const exit = yield* Effect.exit(sql.withTransaction(Effect.gen(function*() {
      // Planned once, under the lock; that plan is applied and reported (same clock reading, same ids).
      yield* lock
      yield* checkLockKey(true)
      // At the current version there is nothing to migrate; storage made by an earlier preview is upgraded.
      const current = snapshot(target)
      const verdict = decide(yield* inspect(target, history), history, current, options.adopt)
      if (verdict.kind === "current" && !verdict.adopted) {
        const upgraded = yield* Effect.exit(upgradeStorage(current))
        return yield* new DryRunDone({
          applied: upgraded._tag === "Success",
          upToDate: true,
          error: `The database is already at v${current.version}`,
          ...(upgraded._tag === "Success" ? { storage: upgraded.value } : { error: describeError(Cause.squash(upgraded.cause)) })
        })
      }
      const plan = yield* Effect.exit(planMigration(target, history, options))
      if (plan._tag === "Failure") return yield* new DryRunDone({ applied: false, error: describeError(Cause.squash(plan.cause)) })
      const applied = yield* Effect.exit(applyPlanned(target, history, options, plan.value))
      return yield* new DryRunDone({
        applied: applied._tag === "Success",
        plan: applied._tag === "Success" ? applied.value : plan.value,
        ...(applied._tag === "Failure" ? { error: describeError(Cause.squash(applied.cause)) } : {})
      })
    })))
    const done = exit._tag === "Failure" ? exit.cause.reasons.find((r) => r._tag === "Fail")?.error : undefined
    if (done instanceof DryRunDone) {
      return {
        applied: done.applied,
        ...(done.error ? { error: done.error } : {}),
        ...(done.plan ? { plan: done.plan as MigrationPlan } : {}),
        ...(done.upToDate ? { upToDate: true } : {}),
        ...(done.storage ? { storage: done.storage } : {})
      }
    }
    return { applied: false, error: exit._tag === "Failure" ? describeError(Cause.squash(exit.cause)) : "the dry run did not roll back" }
  })
