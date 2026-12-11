/**
 * Postgres DDL generated from the ontology. Layer 3 becomes tables, columns
 * and foreign keys; layer 4 becomes CHECK constraints, partial unique
 * indexes, exclusion constraints and append-only triggers. What SQL cannot
 * express (paths across tables, layer 5) is reported as "runtime only": the
 * interpreter's ledger check enforces those before every commit.
 *
 * Columns are read off each field's Effect Schema (`fieldInfo`): its type,
 * the range checks on it, and the annotation saying what it means.
 */
import type { Ontology } from "../define.ts"
import { type FieldInfo, fieldInfo } from "../fields.ts"
import { snapshot, type SpecSnapshot } from "../version.ts"
import { type Names, names } from "./names.ts"

export const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
export const tableName = (entity: string) => snake(entity)
export const columnName = (field: string) => snake(field)

export const sqlType = (f: FieldInfo) => {
  switch (f.kind) {
    case "text":
    case "ref":
    case "enum":
      return "text"
    case "int":
    case "money":
      return "integer"
    case "time":
      return "timestamptz"
    case "bool":
      return "boolean"
  }
}

export const quoteList = (values: ReadonlyArray<string>) => values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", ")
export const ident = (s: string) => `"${s}"`

/** A SQL literal for a field default. */
const literal = (v: string | number | boolean) => (typeof v === "string" ? `'${v.replace(/'/g, "''")}'` : String(v))

// ---------------------------------------------------------------- the database as data

export interface ColumnDef {
  readonly name: string
  readonly type: string
  readonly notNull: boolean
  readonly default?: string
  /** The field it stores (absent for bookkeeping columns). */
  readonly field?: string
}

/** A named rule Postgres checks, with the statement that creates it and the one that drops it. */
export interface ConstraintDef {
  readonly name: string
  readonly table: string
  /** Inline in CREATE TABLE (CHECK) or a separate statement. */
  readonly inline?: string
  readonly create: string
  readonly drop: string
  /** For a foreign key: the table it references. */
  readonly references?: string
  /** Backed by an index, whose name is schema-wide (UNIQUE indexes, EXCLUDE constraints). */
  readonly index?: boolean
  /** The statement that marks it as Ontic's (a COMMENT), run after `create`. */
  readonly mark?: string
  /** The append-only trigger of its table (created right after the table). */
  readonly trigger?: boolean
}

export interface TableDef {
  readonly entity: string
  readonly name: string
  readonly columns: ReadonlyArray<ColumnDef>
  readonly appendOnly: boolean
}

export interface DbSchema {
  readonly name: string
  readonly version: number
  readonly tables: ReadonlyArray<TableDef>
  readonly constraints: ReadonlyArray<ConstraintDef>
  readonly enforced: ReadonlyArray<{ readonly rule: string; readonly as: string }>
  readonly runtimeOnly: ReadonlyArray<{ readonly rule: string; readonly why: string }>
}

/** Anything with the database-relevant parts of a spec: an ontology or a stored snapshot. */
export type SpecShape = Ontology | SpecSnapshot
export const shapeOf = (o: SpecShape): SpecSnapshot => ("glossary" in o ? snapshot(o) : o)

/** The tables, columns and named rules a spec (or a stored snapshot of one) needs. Every identifier is quoted. */
export const schemaOf = (spec: SpecShape, n: Names = names()): DbSchema => {
  const o = shapeOf(spec)
  const tables: Array<TableDef> = []
  const constraints: Array<ConstraintDef> = []
  const enforced: Array<{ rule: string; as: string }> = []
  const runtimeOnly: Array<{ rule: string; why: string }> = []
  const check = (table: string, name: string, expr: string) =>
    constraints.push({
      name,
      table,
      inline: `CONSTRAINT ${ident(name)} CHECK (${expr})`,
      create: `ALTER TABLE ${ident(table)} ADD CONSTRAINT ${ident(name)} CHECK (${expr});`,
      drop: `ALTER TABLE ${ident(table)} DROP CONSTRAINT IF EXISTS ${ident(name)};`
    })

  for (const def of o.entities) {
    const entity = def.name
    const t = tableName(entity)
    const columns: Array<ColumnDef> = [
      { name: "id", type: "text PRIMARY KEY", notNull: false },
      { name: "created_at", type: "timestamptz", notNull: true },
      { name: "state", type: "text", notNull: true },
      { name: "state_entered_at", type: "timestamptz", notNull: true },
      // The order rows were created in, independent of their ids (NULL for rows written before it existed).
      { name: "created_seq", type: "bigint", notNull: false, default: `nextval('${n.rowSequence}'::regclass)` }
    ]
    if (def.states.length > 0) {
      check(t, `${t}_state_one_of`, `state IN (${quoteList(def.states)})`)
      enforced.push({ rule: `${entity}.state oneOf`, as: "CHECK" })
    }
    for (const f of def.fields) {
      const c = columnName(f.name)
      columns.push({ name: c, type: sqlType(f), notNull: !f.optional, field: f.name, ...(f.default !== undefined ? { default: literal(f.default) } : {}) })
      if (f.kind === "enum") {
        check(t, `${t}_${c}_one_of`, `${ident(c)} IN (${quoteList(f.values ?? [])})`)
        enforced.push({ rule: `${entity}.${f.name} oneOf`, as: "CHECK" })
      }
      if (f.min !== undefined) check(t, `${t}_${c}_min`, `${ident(c)} >= ${f.min}`)
      if (f.max !== undefined) check(t, `${t}_${c}_max`, `${ident(c)} <= ${f.max}`)
      if (f.kind === "ref") {
        const name = `${t}_${c}_fk`
        constraints.push({
          name,
          table: t,
          create: `ALTER TABLE ${ident(t)} ADD CONSTRAINT ${ident(name)} FOREIGN KEY (${ident(c)}) REFERENCES ${ident(tableName(f.target!))}(id) DEFERRABLE INITIALLY DEFERRED;`,
          drop: `ALTER TABLE ${ident(t)} DROP CONSTRAINT IF EXISTS ${ident(name)};`,
          references: tableName(f.target!)
        })
        enforced.push({ rule: `${entity}.${f.name} → ${f.target} (functional)`, as: f.optional ? "FOREIGN KEY" : "FOREIGN KEY + NOT NULL" })
      }
    }
    // Append-only rows are never rewritten: each remembers the spec version it was written under (upcast on read).
    if (def.appendOnly) columns.push({ name: "spec_version", type: "integer", notNull: true, default: String(o.version) })
    tables.push({ entity, name: t, columns, appendOnly: def.appendOnly })
    if (def.appendOnly) {
      constraints.push({
        name: `${t}_append_only`,
        table: t,
        trigger: true,
        create: `CREATE TRIGGER ${ident(`${t}_append_only`)} BEFORE UPDATE OR DELETE ON ${ident(t)} FOR EACH ROW EXECUTE FUNCTION ${n.appendOnlyFunction}();`,
        drop: `DROP TRIGGER IF EXISTS ${ident(`${t}_append_only`)} ON ${ident(t)};`
      })
      enforced.push({ rule: `${entity} appendOnly`, as: "TRIGGER" })
    }
  }

  for (const c of o.constraints) {
    const t = tableName(c.entity)
    // Index-backed rules (unique, no-overlap) have schema-wide names: they carry the storage prefix.
    const name = c.kind === "unique" || c.kind === "noOverlap" ? n.indexName(snake(c.name)) : snake(c.name)
    const where = "whenStates" in c && c.whenStates ? ` WHERE state IN (${quoteList(c.whenStates)})` : ""
    switch (c.kind) {
      case "unique":
        // An exclusion constraint with `=`, not a unique index: it can be deferred to commit, so rows written
        // in any order within a transaction (each step legal) are accepted. Missing values never collide.
        constraints.push({
          name,
          table: t,
          index: true,
          mark: `COMMENT ON CONSTRAINT ${ident(name)} ON ${ident(t)} IS '${n.ruleMark}';`,
          create: `ALTER TABLE ${ident(t)} ADD CONSTRAINT ${ident(name)} EXCLUDE USING btree (${c.fields.map((f) => `${ident(columnName(f))} WITH =`).join(", ")})${where.replace(" WHERE", " WHERE (")}${where ? ")" : ""} DEFERRABLE INITIALLY DEFERRED;`,
          drop: `ALTER TABLE ${ident(t)} DROP CONSTRAINT IF EXISTS ${ident(name)};`
        })
        enforced.push({ rule: c.name, as: "EXCLUDE USING btree (deferred)" })
        break
      case "ordered":
        constraints.push({
          name,
          table: t,
          create: `ALTER TABLE ${ident(t)} ADD CONSTRAINT ${ident(name)} CHECK ((${ident(columnName(c.before))} < ${ident(columnName(c.after))}) IS TRUE);`,
          drop: `ALTER TABLE ${ident(t)} DROP CONSTRAINT IF EXISTS ${ident(name)};`
        })
        enforced.push({ rule: c.name, as: "CHECK" })
        break
      case "noOverlap":
        if (c.key.length === 1) {
          constraints.push({
            name,
            table: t,
            index: true,
            mark: `COMMENT ON CONSTRAINT ${ident(name)} ON ${ident(t)} IS '${n.ruleMark}';`,
            create: `ALTER TABLE ${ident(t)} ADD CONSTRAINT ${ident(name)} EXCLUDE USING gist (${ident(columnName(c.key[0]!))} WITH =, tstzrange(${ident(columnName(c.start))}, ${ident(columnName(c.end))}) WITH &&)${where.replace(" WHERE", " WHERE (")}${where ? ")" : ""} DEFERRABLE INITIALLY DEFERRED;`,
            drop: `ALTER TABLE ${ident(t)} DROP CONSTRAINT IF EXISTS ${ident(name)};`
          })
          enforced.push({ rule: c.name, as: "EXCLUDE USING gist (deferred)" })
        } else runtimeOnly.push({ rule: c.name, why: "the key is a path across tables" })
        break
      case "disjoint":
        runtimeOnly.push({ rule: c.name, why: "compares values reached through other tables" })
        break
    }
  }
  for (const inv of o.invariants) runtimeOnly.push({ rule: inv.name, why: "layer 5 rule over the whole world" })
  return { name: o.name, version: o.version, tables, constraints, enforced, runtimeOnly }
}

/** Postgres keeps identifiers up to 63 bytes and silently truncates longer ones. */
const MAX_IDENTIFIER = 63
const bytes = (s: string) => new TextEncoder().encode(s).length

/**
 * What would make the generated SQL wrong: names that are not plain
 * identifiers, tables, columns or schema-wide names (indexes, the tables
 * Ontic owns) that collide after normalisation, and names Postgres would
 * truncate. Empty when the spec's schema can be created as generated.
 */
export const sqlFindings = (spec: SpecShape, n: Names = names()): Array<string> => {
  const schema = schemaOf(spec, n)
  const out: Array<string> = []
  const plain = (what: string, name: string, from: string) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) out.push(`${what} ${name} (from ${from}) is not a plain lower-case identifier`)
    if (bytes(name) > MAX_IDENTIFIER) out.push(`${what} ${name} (from ${from}) is longer than ${MAX_IDENTIFIER} bytes: Postgres would truncate it`)
  }
  // Schema-wide: tables (and their primary key indexes), Ontic's own tables, index-backed rules.
  const wide = new Map<string, string>([[n.meta, `Ontic's ${n.meta}`], [n.timers, `Ontic's ${n.timers}`], [n.outbox, `Ontic's ${n.outbox}`], [n.rowSequence, `Ontic's ${n.rowSequence}`]])
  const claim = (name: string, owner: string) => {
    const other = wide.get(name)
    if (other !== undefined && other !== owner) out.push(`${name} is the name of both ${other} and ${owner}`)
    else wide.set(name, owner)
  }
  for (const t of schema.tables) {
    plain("table", t.name, `entity ${t.entity}`)
    claim(t.name, `entity ${t.entity}`)
    claim(`${t.name}_pkey`, `entity ${t.entity}'s primary key`)
    const columns = new Map<string, string>()
    for (const c of t.columns) {
      const from = c.field ? `${t.entity}.${c.field}` : `the bookkeeping column ${c.name}`
      plain("column", c.name, from)
      const other = columns.get(c.name)
      if (other !== undefined) out.push(`column ${t.name}.${c.name} would hold both ${other} and ${from}`)
      else columns.set(c.name, from)
    }
  }
  const perTable = new Map<string, string>()
  for (const c of schema.constraints) {
    plain("rule", c.name, `${c.table}`)
    if (c.index) claim(c.name, `the rule ${c.name} on ${c.table}`)
    else {
      const key = `${c.table}.${c.name}`
      if (perTable.has(key)) out.push(`rule ${c.name} on ${c.table} is generated twice`)
      perTable.set(key, c.name)
    }
  }
  return out
}

const refuseFindings = (spec: SpecShape, n: Names) => {
  const found = sqlFindings(spec, n)
  if (found.length) throw new Error(`The ${shapeOf(spec).name} v${shapeOf(spec).version} schema cannot be generated: ${found.join("; ")}`)
}

/** Shared by every version: the meta table and the append-only trigger function. */
export const prelude = (n: Names = names()): ReadonlyArray<string> => [
  `CREATE EXTENSION IF NOT EXISTS btree_gist;`,
  `CREATE TABLE IF NOT EXISTS ${n.meta} (key text PRIMARY KEY, value text NOT NULL);`,
  `CREATE SEQUENCE IF NOT EXISTS ${n.rowSequence};`,
  `CREATE OR REPLACE FUNCTION ${n.appendOnlyFunction}() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;`
]

export const columnSql = (c: ColumnDef) => `${ident(c.name)} ${c.type}${c.notNull ? " NOT NULL" : ""}${c.default !== undefined ? ` DEFAULT ${c.default}` : ""}`

export const createTableSql = (schema: DbSchema, table: TableDef) => {
  const inline = schema.constraints.filter((c) => c.table === table.name && c.inline).map((c) => `  ${c.inline}`)
  return `CREATE TABLE ${ident(table.name)} (\n${[...table.columns.map((c) => `  ${columnSql(c)}`), ...inline].join(",\n")}\n);`
}

export interface DdlReport {
  readonly sql: string
  /** The same statements, in order (no comments). */
  readonly statements: ReadonlyArray<string>
  readonly enforced: ReadonlyArray<{ readonly rule: string; readonly as: string }>
  readonly runtimeOnly: ReadonlyArray<{ readonly rule: string; readonly why: string }>
}

/** The whole schema of a fresh database at this version. */
export const ddl = (spec: SpecShape, n: Names = names()): DdlReport => {
  refuseFindings(spec, n)
  const schema = schemaOf(spec, n)
  const statements: Array<string> = [...prelude(n)]
  const separate = schema.constraints.filter((c) => !c.inline)
  for (const table of schema.tables) {
    statements.push(createTableSql(schema, table))
    const trigger = separate.find((c) => c.trigger === true && c.table === table.name)
    if (trigger) statements.push(trigger.create)
  }
  // Foreign keys first (they only need the tables), then indexes and table-level rules in declaration order.
  // Classified by what they are, never by name: a rule may be called `dedupe_fk`.
  for (const c of separate) if (c.references !== undefined) statements.push(c.create, ...(c.mark ? [c.mark] : []))
  for (const c of separate) if (c.references === undefined && c.trigger !== true) statements.push(c.create, ...(c.mark ? [c.mark] : []))
  return {
    sql: [`-- Generated from the ${schema.name} ontology (version ${schema.version}). Do not edit.`, ...statements].join("\n\n") + "\n",
    statements,
    enforced: schema.enforced,
    runtimeOnly: schema.runtimeOnly
  }
}

/** Drizzle table definitions as TypeScript source, for typed queries and drizzle-kit. */
export const drizzleSource = (o: Ontology): string => {
  const lines: Array<string> = [
    `// Generated from the ${o.name} ontology. Do not edit.`,
    `import { boolean, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core"`,
    ``
  ]
  for (const [entity, def] of Object.entries(o.entities)) {
    const cols = [
      `  id: text("id").primaryKey()`,
      `  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull()`,
      `  state: text("state")${def.states.length ? `.$type<${def.states.map((s) => JSON.stringify(s)).join(" | ")}>()` : ""}.notNull()`,
      `  stateEnteredAt: timestamp("state_entered_at", { withTimezone: true, mode: "date" }).notNull()`
    ]
    for (const [name, schema] of Object.entries(def.fields)) {
      const f = fieldInfo(schema)
      const col = columnName(name)
      const base = ((): string => {
        switch (f.kind) {
          case "text":
          case "ref":
            return `text("${col}")`
          case "enum":
            return `text("${col}").$type<${(f.values ?? []).map((v) => JSON.stringify(v)).join(" | ")}>()`
          case "int":
          case "money":
            return `integer("${col}")`
          case "time":
            return `timestamp("${col}", { withTimezone: true, mode: "date" })`
          case "bool":
            return `boolean("${col}")`
        }
      })()
      cols.push(`  ${name}: ${base}${f.optional ? "" : ".notNull()"}`)
    }
    lines.push(`export const ${entity[0]!.toLowerCase()}${entity.slice(1)} = pgTable("${tableName(entity)}", {\n${cols.join(",\n")}\n})`, ``)
  }
  return lines.join("\n")
}
