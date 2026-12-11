/**
 * The structural part of a migration, as plain Postgres SQL, generated from
 * the two specs and the migration declaration (no drizzle-kit).
 *
 * It runs in two halves around the data step (the engine writes the migrated
 * world in between, in the same transaction):
 *
 *   before  drop the named rules that change or go; rename tables, columns;
 *           add new columns (nullable for now); relax NOT NULL where the
 *           data step needs it; give append-only tables their spec_version
 *   after   drop columns and tables that go; make required columns NOT NULL;
 *           create the new and changed rules (CHECK, UNIQUE, EXCLUDE, FK,
 *           triggers)
 *
 * Named rules are compared by name and definition: anything not identical in
 * both versions is dropped and recreated, so renamed columns, new state sets
 * and enum values all come out right. On append-only tables, rows written
 * under older versions are never rewritten, so new CHECKs and NOT NULLs there
 * only bind rows of the new version (`spec_version >= to`).
 */
import { type Migration, renameSnapshot } from "../migrate.ts"
import type { SpecSnapshot } from "../version.ts"
import { type ColumnDef, columnSql, createTableSql, type DbSchema, ident, schemaOf, sqlFindings, tableName, columnName } from "./ddl.ts"
import { type Names, names } from "./names.ts"

export interface MigrationSql {
  readonly from: number
  readonly to: number
  readonly before: ReadonlyArray<string>
  readonly after: ReadonlyArray<string>
}

const guarded = (create: string, to: number) =>
  // ALTER TABLE t ADD CONSTRAINT n CHECK (expr);  →  … CHECK (spec_version < to OR (expr));
  create.replace(/ CHECK \((.*)\);$/, ` CHECK (spec_version < ${to} OR ($1));`)

export const migrationSql = (oldSpec: SpecSnapshot, newSpec: SpecSnapshot, m: Migration, n: Names = names()): MigrationSql => {
  const found = sqlFindings(newSpec, n)
  if (found.length) throw new Error(`The ${newSpec.name} v${newSpec.version} schema cannot be generated: ${found.join("; ")}`)
  const actual = schemaOf(oldSpec, n)
  const target = schemaOf(newSpec, n)
  // The old schema with the migration's renames applied, so columns can be matched by their new names.
  const renamed = schemaOf(renameSnapshot(oldSpec, m), n)
  const before: Array<string> = []
  const after: Array<string> = []

  // 1. Named rules that are not identical in the new version go first, under their stored names.
  // Unique indexes and exclusion constraints on mutable tables go too, and come back after the data
  // step: they are checked row by row, so rows that swap values would collide halfway through.
  const wanted = new Map(target.constraints.map((c) => [c.name, c]))
  const appendOnlyTables = new Set(actual.tables.filter((t) => t.appendOnly).map((t) => t.name))
  const rowByRow = (c: { readonly create: string; readonly table: string }) =>
    !appendOnlyTables.has(c.table) && (c.create.startsWith("CREATE UNIQUE INDEX") || c.create.includes(" EXCLUDE USING "))
  // A rule on a table whose columns are renamed is recreated too: Postgres keeps it on the column it
  // was made for, so identical text can end up checking another column (a swap).
  const renaming = new Set(Object.entries(m.rename ?? {}).filter(([, r]) => Object.keys(r).length).map(([entity]) =>
    tableName(Object.entries(m.renameEntities ?? {}).find(([, to]) => to === entity)?.[0] ?? entity)
  ))
  // Postgres binds a rule to tables by identity, not by name: after a table rename (above all a
  // permutation, A ↔ B) identical text can sit on, or point at, another table than the name says. Every
  // rule on a renamed table, and every foreign key referencing one, is dropped and recreated.
  const movedTables = new Set(Object.entries(m.renameEntities ?? {}).flatMap(([from, to]) => [tableName(from), tableName(to)]))
  const moved = (c: { readonly table: string; readonly references?: string }) => movedTables.has(c.table) || (c.references !== undefined && movedTables.has(c.references))
  const kept = new Set<string>()
  for (const c of actual.constraints) {
    const t = wanted.get(c.name)
    if (t && t.create === c.create && t.table === c.table && !rowByRow(c) && !renaming.has(c.table) && !moved(c) && !moved(t)) kept.add(c.name)
    else before.push(c.drop)
  }

  // 2. Tables: renamed, dropped (after the data step), created.
  const oldTables = new Map(actual.tables.map((t) => [t.entity, t]))
  const renamedTables = new Map(renamed.tables.map((t) => [t.entity, t]))
  // Entities renamed; a permutation (A → B, B → A) goes through temporary names no table has.
  const tableRenames = Object.entries(m.renameEntities ?? {})
  const tablesNow = new Set(actual.tables.map((t) => t.name))
  if (tableRenames.some(([, to]) => tablesNow.has(tableName(to)))) {
    const taken = new Set([...tablesNow, ...target.tables.map((t) => t.name)])
    let k = 0
    const temp = tableRenames.map(([from, to]) => {
      let name = n.tempTable(k++)
      while (taken.has(name)) name = n.tempTable(k++)
      return [from, name, to] as const
    })
    for (const [from, name] of temp) before.push(`ALTER TABLE ${ident(tableName(from))} RENAME TO ${ident(name)};`, renamePrimaryKey(name, `${name}_pkey`))
    for (const [, name, to] of temp) before.push(`ALTER TABLE ${ident(name)} RENAME TO ${ident(tableName(to))};`, renamePrimaryKey(tableName(to), `${tableName(to)}_pkey`))
  } else {
    for (const [from, to] of tableRenames) before.push(`ALTER TABLE ${ident(tableName(from))} RENAME TO ${ident(tableName(to))};`, renamePrimaryKey(tableName(to), `${tableName(to)}_pkey`))
  }
  const newEntities = new Set(target.tables.map((t) => t.entity))
  // Without CASCADE: what depends on the table must already be gone (its own rules are dropped above);
  // anything else (an application's view or foreign key) makes Postgres refuse, and the migrator checks first.
  for (const t of renamed.tables) if (!newEntities.has(t.entity)) after.push(`DROP TABLE IF EXISTS ${ident(t.name)};`)

  for (const table of target.tables) {
    const was = renamedTables.get(table.entity)
    if (!was) {
      before.push(createTableSql({ ...target, constraints: [] } as DbSchema, { ...table, columns: table.columns.map((c) => ({ ...c, notNull: c.name === "id" ? c.notNull : false })) }))
      for (const c of table.columns) if (c.notNull) after.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} SET NOT NULL;`)
      continue
    }
    const oldEntity = Object.entries(m.renameEntities ?? {}).find(([, to]) => to === table.entity)?.[0] ?? table.entity
    const stored = oldTables.get(oldEntity)!
    // Columns renamed (old field → new field). When a new name is still taken by another column
    // (a chain or a swap: size → label, label → caption), every rename goes through a temporary name.
    const renames = Object.entries(m.rename?.[table.entity] ?? {})
    // A rename collides with a column the table has now; temporary names avoid every column of both versions.
    const existing = new Set(stored.columns.map((c) => c.name))
    const taken = new Set([...existing, ...table.columns.map((c) => c.name)])
    if (renames.some(([, to]) => existing.has(columnName(to)))) {
      // Temporary names no column of either version has.
      const temp = new Map<string, string>()
      let k = 0
      for (const [, to] of renames) {
        let name = n.tempColumn(k++)
        while (taken.has(name)) name = n.tempColumn(k++)
        temp.set(to, name)
      }
      for (const [from, to] of renames) before.push(`ALTER TABLE ${ident(table.name)} RENAME COLUMN ${ident(columnName(from))} TO ${ident(temp.get(to)!)};`)
      for (const [, to] of renames) before.push(`ALTER TABLE ${ident(table.name)} RENAME COLUMN ${ident(temp.get(to)!)} TO ${ident(columnName(to))};`)
    } else {
      for (const [from, to] of renames) before.push(`ALTER TABLE ${ident(table.name)} RENAME COLUMN ${ident(columnName(from))} TO ${ident(columnName(to))};`)
    }
    const had = new Map(was.columns.map((c) => [c.name, c]))
    const has = new Map(table.columns.map((c) => [c.name, c]))
    if (table.appendOnly) {
      // Rows already stored were written under an older version (the column is missing before versions existed).
      before.push(`ALTER TABLE ${ident(table.name)} ADD COLUMN IF NOT EXISTS spec_version integer NOT NULL DEFAULT ${oldSpec.version};`)
      before.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN spec_version SET DEFAULT ${newSpec.version};`)
    }
    for (const c of table.columns) {
      if (c.name === "spec_version") continue
      const o = had.get(c.name)
      if (!o) {
        // Without the default: adding it in the same statement would fill existing rows, which the
        // migration gives values (or none) itself. The default applies to rows written from now on.
        const { default: fallback, ...bare } = c
        before.push(`ALTER TABLE ${ident(table.name)} ADD COLUMN ${columnSql({ ...bare, notNull: false })};`)
        if (fallback !== undefined) before.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} SET DEFAULT ${fallback};`)
        if (c.notNull) after.push(...notNull(table.name, c, table.appendOnly, newSpec.version, n))
        continue
      }
      if (o.type !== c.type) {
        // The data step writes every row's converted value. The old default goes first: it may not
        // convert to the new type (42 is no boolean); the new one is set once the type has changed.
        before.push(
          `ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} DROP NOT NULL;`,
          `ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} DROP DEFAULT;`,
          `ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} TYPE ${c.type} USING NULL;`,
          ...(c.default !== undefined ? [`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} SET DEFAULT ${c.default};`] : [])
        )
        if (c.notNull) after.push(...notNull(table.name, c, table.appendOnly, newSpec.version, n))
        continue
      }
      if (o.notNull && !c.notNull) before.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} DROP NOT NULL;`)
      // Versioned checks (notNull below) on a column that became optional are not dropped here, by a name
      // that may be stale: the migrator drops them by ownership (Names.versionedNotNull), whatever they are called.
      if (!o.notNull && c.notNull) after.push(...notNull(table.name, c, table.appendOnly, newSpec.version, n))
      if (o.default !== c.default) before.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(c)} ${c.default !== undefined ? `SET DEFAULT ${c.default}` : "DROP DEFAULT"};`)
    }
    for (const o of was.columns) {
      if (has.has(o.name)) continue
      // New rows must not need a value for a column that is about to go.
      if (o.notNull) before.push(`ALTER TABLE ${ident(table.name)} ALTER COLUMN ${col(o)} DROP NOT NULL;`)
      after.push(`ALTER TABLE ${ident(table.name)} DROP COLUMN IF EXISTS ${col(o)};`)
    }
  }

  // 3. New and changed rules, after the data is in its final shape.
  const appendOnly = new Set(target.tables.filter((t) => t.appendOnly).map((t) => t.name))
  const fresh = new Set(target.tables.filter((t) => !renamedTables.has(t.entity)).map((t) => t.name))
  const create = target.constraints.filter((c) => !kept.has(c.name))
  for (const c of [...create.filter((c) => c.references !== undefined), ...create.filter((c) => c.references === undefined)]) {
    after.push(appendOnly.has(c.table) && !fresh.has(c.table) && c.create.includes(" CHECK (") ? guarded(c.create, newSpec.version) : c.create)
    if (c.mark) after.push(c.mark)
  }
  return { from: oldSpec.version, to: newSpec.version, before, after }
}

/**
 * The primary key keeps the name it was made with (`a_pkey`) when its table is renamed; its index name
 * is schema-wide, so a later table named like the old one could not be created. Renamed to the name a
 * fresh install gives it, found by the table's identity (whatever it is called now).
 */
const renamePrimaryKey = (table: string, name: string) =>
  `DO $$ DECLARE k text; BEGIN SELECT conname INTO k FROM pg_constraint WHERE conrelid = '${ident(table)}'::regclass AND contype = 'p'; ` +
  `IF k IS NOT NULL AND k <> '${name}' THEN EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', '${table}', k, '${name}'); END IF; END $$;`

const col = (c: ColumnDef) => ident(c.name)

const notNull = (table: string, c: ColumnDef, appendOnly: boolean, to: number, n: Names): ReadonlyArray<string> =>
  appendOnly
    ? [
      `ALTER TABLE ${ident(table)} ADD CONSTRAINT ${ident(`${table}_${c.name}_v${to}_not_null`)} CHECK (spec_version < ${to} OR ${col(c)} IS NOT NULL);`,
      `COMMENT ON CONSTRAINT ${ident(`${table}_${c.name}_v${to}_not_null`)} ON ${ident(table)} IS '${n.versionedNotNull}';`
    ]
    : [`ALTER TABLE ${ident(table)} ALTER COLUMN ${col(c)} SET NOT NULL;`]
