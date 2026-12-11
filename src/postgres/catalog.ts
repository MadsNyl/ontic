/**
 * What the database enforces on a spec's tables, read from `pg_catalog` and
 * normalised, so a database can be compared with a fresh install of a
 * version: used before Ontic takes over tables it did not stamp (an empty
 * install left without a stamp, or data an adapter adopts).
 */
import { Effect, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { columnName, ddl, type SpecShape, schemaOf, shapeOf, snake, tableName } from "../sql/ddl.ts"
import type { Names } from "../sql/names.ts"
import { Storage } from "./storage.ts"

export interface Catalog {
  readonly columns: ReadonlyArray<string>
  readonly constraints: ReadonlyArray<string>
  readonly indexes: ReadonlyArray<string>
  readonly triggers: ReadonlyArray<string>
}

const VERSIONED = /^CHECK \(\(\(spec_version < (\d+)\) OR \((.*) IS NOT NULL\)\)\)$/

/** When a trigger fires (pg_trigger.tgenabled): Ontic's fire in ordinary sessions only, mode O. */
const firing = (mode: string) =>
  mode === "O" ? "enabled" : mode === "D" ? "disabled" : mode === "R" ? "enabled on replicas only" : mode === "A" ? "enabled always" : `firing mode ${mode}`

/**
 * The catalog of `tables` in the current schema. Versioned checks on
 * append-only tables (`spec_version < N OR …`, from migrations) are read as
 * what they enforce for rows of `version`: a required column, or the plain
 * CHECK. Triggers are read with whether they are enabled and the body of the
 * function they run. (`ignoreVersionColumn` is read by
 * `freshInstallDifferences`: a spec_version column may be missing, but when
 * it is there it must be a fresh install's.)
 */
export const catalogOf = (tables: ReadonlyArray<string>, options: { readonly version?: number; readonly ignoreVersionColumn?: boolean } = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const q = <A extends object>(text: string, params: ReadonlyArray<unknown> = []) => sql.unsafe<A>(text, params).unprepared
    const list = tables.length ? tables : ["\u0000none"]
    const app = `n.nspname = current_schema() AND c.relname = ANY($1::text[])`
    const columns = yield* q<{ t: string; c: string; type: string; nn: boolean; def: string | null }>(
      `SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn, pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE ${app} AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
      [list]
    )
    const constraints = yield* q<{ t: string; name: string; type: string; def: string }>(
      `SELECT c.relname AS t, k.conname AS name, k.contype AS type, pg_get_constraintdef(k.oid) AS def
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${app} AND k.contype <> 'n'`,
      [list]
    )
    const indexes = yield* q<{ t: string; name: string; def: string }>(
      `SELECT c.relname AS t, i.relname AS name, pg_get_indexdef(x.indexrelid) AS def
       FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_class c ON c.oid = x.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE ${app} AND NOT x.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = x.indexrelid)`,
      [list]
    )
    // A trigger as it fires: its definition, whether it is enabled, and the body of the function it runs.
    const triggers = yield* q<{ t: string; name: string; def: string; enabled: string; body: string }>(
      `SELECT c.relname AS t, g.tgname AS name, pg_get_triggerdef(g.oid) AS def, g.tgenabled::text AS enabled, md5(p.prosrc) AS body
       FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = g.tgfoid
       WHERE ${app} AND NOT g.tgisinternal`,
      [list]
    )
    const version = options.version ?? Number.POSITIVE_INFINITY
    const binding = (def: string) => {
      const n = /^CHECK \(\(\(spec_version < (\d+)\) OR /.exec(def)?.[1]
      return n !== undefined && Number(n) <= version
    }
    const required = new Set(constraints.flatMap((k) => {
      const m = VERSIONED.exec(k.def)
      return m && binding(k.def) ? [`${k.t}.${m[2]!.replace(/^"(.*)"$/, "$1")}`] : []
    }))
    const unguard = (def: string) => (binding(def) ? def.replace(/^CHECK \(\(\(spec_version < \d+\) OR (.*)\)\)$/, "CHECK ($1)") : def)
    const sorted = (xs: ReadonlyArray<string>) => [...xs].sort()
    const local = (def: string) => def.replace(/ ON \w+\./, " ON ").replace(/FUNCTION \w+\./, "FUNCTION ")
    return {
      columns: sorted(columns.map((c) =>
        `${c.t}.${c.c} ${c.type}${c.nn || required.has(`${c.t}.${c.c}`) ? " NOT NULL" : ""}${c.def ? ` DEFAULT ${c.def}` : ""}`
      )),
      constraints: sorted(constraints.filter((k) => !(VERSIONED.test(k.def) && binding(k.def))).map((k) => `${k.t} ${k.name} ${k.type} ${unguard(k.def)}`)),
      indexes: sorted(indexes.map((i) => `${i.t} ${i.name} ${local(i.def)}`)),
      triggers: sorted(triggers.map((g) => `${g.t} ${g.name} ${local(g.def)} (${firing(g.enabled)}, function body ${g.body})`))
    } satisfies Catalog
  })

/** Carries a catalog out of a savepoint that is rolled back on purpose. */
class Measured extends Schema.TaggedError<Measured>()("Measured", { catalog: Schema.Unknown }) {}

/**
 * The catalog of a fresh install of `spec`, made in a scratch schema inside
 * a savepoint of the caller's transaction, which is then rolled back: the
 * schema, everything in it and the changed search path are gone without a
 * DROP (nothing outside the savepoint can come to depend on them).
 */
export const freshCatalogOf = (spec: SpecShape, options: { readonly ignoreVersionColumn?: boolean } = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const n: Names = yield* Storage
    const scratch = `${n.prefix}_catalog_${crypto.randomUUID().slice(0, 8)}`
    const tables = schemaOf(spec, n).tables.map((t) => t.name)
    const measured = yield* Effect.flip(sql.withTransaction(Effect.gen(function*() {
      const path = (yield* sql.unsafe<{ p: string }>(`SELECT current_setting('search_path') AS p`).unprepared)[0]!.p
      yield* sql.unsafe(`CREATE SCHEMA "${scratch}"`).unprepared.pipe(
        Effect.mapError((e) => (permissionDenied(e) ? new CatalogPermission({ message: `Comparing the tables with a fresh install of ${shapeName(spec)} needs permission to create a scratch schema in this database (it is created inside the transaction and rolled back), and ${describe(e)}. GRANT CREATE ON DATABASE to this role, or run this step as a role that has it` }) : e))
      )
      yield* sql.unsafe(`SET LOCAL search_path TO "${scratch}", ${path}`).unprepared
      for (const statement of ddl(spec, n).statements) yield* sql.unsafe(statement).unprepared
      return yield* new Measured({ catalog: yield* catalogOf(tables, options) })
    })))
    if (measured instanceof Measured) return measured.catalog as Catalog
    return yield* Effect.fail(measured)
  })

/** The role may not create the scratch schema a fresh-install comparison needs (CREATE on the database). */
export class CatalogPermission extends Schema.TaggedError<CatalogPermission>()("CatalogPermission", { message: Schema.String }) {}

const permissionDenied = (e: unknown): boolean => {
  for (let at: unknown = e, depth = 0; at && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    const code = (at as { code?: unknown }).code
    const message = (at as { message?: unknown }).message
    if (code === "42501" || (typeof message === "string" && /permission denied/i.test(message))) return true
  }
  return false
}
const describe = (e: unknown): string => {
  const messages: Array<string> = []
  for (let at: unknown = e, depth = 0; at && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    const message = (at as { message?: unknown }).message
    if (typeof message === "string" && message && !messages.includes(message)) messages.push(message)
  }
  return messages.at(-1) ?? String(e)
}
const shapeName = (spec: SpecShape) => ("glossary" in spec ? `${spec.name} v${spec.version ?? 1}` : `${spec.name} v${spec.version}`)

/** What one catalog has that the other does not, as readable lines (empty when they enforce the same). */
export const catalogDifferences = (actual: Catalog, fresh: Catalog, options: { readonly mayLack?: (line: string) => boolean } = {}): Array<string> => {
  const out: Array<string> = []
  for (const part of ["columns", "constraints", "indexes", "triggers"] as const) {
    const a = new Set(actual[part])
    const f = new Set(fresh[part])
    // What the database may lack (spec_version on data from before rows were stamped) is not missing,
    // but when it is there it must be exactly what a fresh install has.
    const present = (x: string) => actual[part].some((y) => y.split(" ")[0] === x.split(" ")[0])
    for (const x of fresh[part]) if (!a.has(x) && !(options.mayLack?.(x) && !present(x))) out.push(`missing ${part.replace(/s$/, "")}: ${x}`)
    for (const x of actual[part]) if (!f.has(x)) out.push(`unexpected ${part.replace(/s$/, "")}: ${x}`)
  }
  return out
}

/** How `tables` differ from a fresh install of `spec` (empty: they are exactly what Ontic would create). */
export const freshInstallDifferences = (spec: SpecShape, options: { readonly version?: number; readonly ignoreVersionColumn?: boolean } = {}) =>
  Effect.gen(function*() {
    const n: Names = yield* Storage
    const tables = schemaOf(spec, n).tables.map((t) => t.name)
    const actual = yield* catalogOf(tables, options)
    const fresh = yield* freshCatalogOf(spec, options)
    // Data written before rows were stamped may lack spec_version on append-only tables (a migration adds it).
    return catalogDifferences(actual, fresh, options.ignoreVersionColumn ? { mayLack: (line) => /^\S+\.spec_version /.test(line) } : {})
  })
