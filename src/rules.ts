/**
 * Layers 3–5 checked against a whole world (closed world, like SHACL):
 * shape (fields, references, oneOf), constraints (layer 4), invariants (layer 5).
 */
import type { AnyRow, EntityDef, Ontology, WorldView } from "./define.ts"
import { type FieldInfo, fieldInfo, MAX_TIME, MIN_TIME } from "./fields.ts"
import type { Violation } from "./interpreter.ts"
import { viewOf } from "./world.ts"

/** Each entity's fields as read off their Schemas, once per entity declaration. */
const plans = new WeakMap<EntityDef, ReadonlyArray<readonly [string, FieldInfo]>>()
export const fieldsOf = (def: EntityDef): ReadonlyArray<readonly [string, FieldInfo]> => {
  let plan = plans.get(def)
  if (!plan) plans.set(def, plan = Object.entries(def.fields).map(([name, f]) => [name, fieldInfo(f)] as const))
  return plan
}

/** A rule the ledger did not check on a partly loaded world, and why. */
export interface SkippedRule {
  readonly rule: string
  readonly reason: string
}

/**
 * What the ledger may decide on a partly loaded world: `complete` names the
 * entities whose every row is in it. Rules that need all rows of another
 * entity are skipped and listed in `skipped`.
 */
export interface LedgerScope {
  readonly complete: ReadonlySet<string>
  readonly skipped: Array<SkippedRule>
  /** Rules checked where they could be, but not on every row: a row they need was not loaded. */
  readonly partial: Array<SkippedRule>
}

/** The entities a path of references passes through from `entity` (the last step is a field and is not entered). */
const pathEntities = (o: Ontology, entity: string, path: ReadonlyArray<string>): Array<string> => {
  const out = [entity]
  let at = entity
  for (const step of path.slice(0, -1)) {
    const field = o.entities[at]?.fields[step]
    const target = field ? fieldInfo(field).target : undefined
    if (!target) break
    out.push(target)
    at = target
  }
  return out
}

/** Follow a path on a partial world: the value, or `unknown` with the row that was not loaded. */
const followKnown = (o: Ontology, view: WorldView, scope: LedgerScope, entity: string, row: AnyRow, path: ReadonlyArray<string>): { readonly value: unknown } | { readonly unknown: string } => {
  let current: AnyRow | undefined = row
  let at = entity
  for (let i = 0; i < path.length; i++) {
    const name = path[i]!
    const value: unknown = name === "id" ? current!.id : current![name]
    if (i === path.length - 1 || value === undefined || value === null) return { value }
    const field = o.entities[at]?.fields[name]
    const target = field ? fieldInfo(field).target : undefined
    if (!target) return { value: undefined }
    const next = view.get(target, value as string) as AnyRow | undefined
    if (!next) return scope.complete.has(target) ? { value: undefined } : { unknown: `${target} ${String(value)} is not loaded` }
    current = next
    at = target
  }
  return { value: current?.id }
}

const skip = (scope: LedgerScope, rule: string, entity: string) => {
  if (!scope.skipped.some((s) => s.rule === rule)) scope.skipped.push({ rule, reason: `${entity} is not completely loaded` })
}

export const checkShape = (o: Ontology, view: WorldView, scope?: LedgerScope): Array<Violation> => {
  const out: Array<Violation> = []
  for (const [entity, def] of Object.entries(o.entities)) {
    const fields = fieldsOf(def)
    for (const row of view.all(entity) as ReadonlyArray<AnyRow>) {
      // Every row's bookkeeping: what the world itself relies on.
      for (const k of ["createdAt", "stateEnteredAt"] as const) {
        const v: unknown = row[k]
        if (typeof v !== "number" || !Number.isSafeInteger(v)) {
          out.push({ layer: "shape", rule: `${entity}.${k}`, message: `${entity} ${String(row.id)}: ${k}=${String(v)} is not a valid time`, entity, id: row.id })
        }
      }
      if (typeof row.state !== "string") {
        out.push({ layer: "shape", rule: `${entity}.state`, message: `${entity} ${String(row.id)}: its state ${String(row.state)} is not text`, entity, id: row.id })
      }
      if (def.states.length > 0 && !def.states.includes(row.state)) {
        out.push({ layer: "shape", rule: `${entity}.state`, message: `${entity} ${row.id} has unknown state ${row.state}`, entity, id: row.id })
      }
      for (const [name, field] of fields) {
        const value = row[name]
        if (value === undefined || value === null) {
          if (!field.optional) out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id} has no ${name}`, entity, id: row.id })
          continue
        }
        if (field.kind === "ref" && field.target && scope && !scope.complete.has(field.target)) skip(scope, `${entity}.${name}`, field.target)
        else if (field.kind === "ref" && field.target && !view.get(field.target, value as string)) {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name} points to missing ${field.target} ${String(value)}`, entity, id: row.id })
        }
        if (field.kind === "enum" && !field.values?.includes(value as string)) {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name}=${String(value)} is not one of ${field.values?.join(", ")}`, entity, id: row.id })
        }
        if ((field.kind === "text" || field.kind === "ref" || field.kind === "enum") && typeof value !== "string") {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name} must be text`, entity, id: row.id })
        } else if (typeof value === "string" && value.includes("\u0000")) {
          // Postgres text cannot store U+0000: refused here, so the engine never fails where the interpreter succeeded.
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name} contains the character U+0000, which cannot be stored`, entity, id: row.id })
        }
        if (field.kind === "bool" && typeof value !== "boolean") {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name} must be true or false`, entity, id: row.id })
        }
        if (field.kind === "time" && typeof value === "number" && (value < MIN_TIME || value > MAX_TIME)) {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name} is outside the supported dates`, entity, id: row.id })
        }
        if ((field.kind === "int" || field.kind === "money" || field.kind === "time") && !Number.isInteger(value)) {
          out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name}=${String(value)} is not a whole number`, entity, id: row.id })
        }
        if (typeof value === "number") {
          if (field.min !== undefined && value < field.min) {
            out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name}=${value} is below ${field.min}`, entity, id: row.id })
          }
          if (field.max !== undefined && value > field.max) {
            out.push({ layer: "shape", rule: `${entity}.${name}`, message: `${entity} ${row.id}: ${name}=${value} is above ${field.max}`, entity, id: row.id })
          }
        }
      }
    }
  }
  return out
}

const inStates = (row: AnyRow, states: ReadonlyArray<string> | undefined) => !states || states.includes(row.state)

export const checkConstraints = (o: Ontology, view: WorldView, scope?: LedgerScope): Array<Violation> => {
  const out: Array<Violation> = []
  for (const c of o.constraints) {
    // Unique and no-overlap compare rows with each other: they need every row of the entity, and no-overlap
    // every row of each entity its key passes through.
    if (scope && (c.kind === "unique" || c.kind === "noOverlap")) {
      const needed = c.kind === "noOverlap" ? pathEntities(o, c.entity, c.key) : [c.entity]
      const missing = needed.find((e) => !scope.complete.has(e))
      if (missing) {
        skip(scope, c.name, missing)
        continue
      }
    }
    const rows = (view.all(c.entity) as ReadonlyArray<AnyRow>).filter((r) => c.kind === "ordered" || inStates(r, c.whenStates))
    switch (c.kind) {
      case "unique": {
        const seen = new Map<string, AnyRow>()
        for (const row of rows) {
          // Like SQL, a missing value never collides with anything.
          if (c.fields.some((f) => row[f] === undefined || row[f] === null)) continue
          const key = JSON.stringify(c.fields.map((f) => row[f]))
          const other = seen.get(key)
          if (other) out.push({ layer: "constraint", rule: c.name, message: `${c.message} (${other.id}, ${row.id})`, entity: c.entity, id: row.id })
          else seen.set(key, row)
        }
        break
      }
      case "noOverlap": {
        const groups = new Map<string, Array<AnyRow>>()
        for (const row of rows) {
          // A key that does not resolve (a missing reference, an empty field) is unknown: like NULL in SQL, it collides with nothing.
          const resolved = view.follow(c.entity, row, c.key)
          if (resolved === undefined || resolved === null) continue
          const key = JSON.stringify(resolved)
          groups.set(key, [...(groups.get(key) ?? []), row])
        }
        for (const group of groups.values()) {
          const sorted = [...group].sort((a, b) => (a[c.start] as number) - (b[c.start] as number))
          for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1]!
            const cur = sorted[i]!
            if ((cur[c.start] as number) < (prev[c.end] as number)) {
              out.push({ layer: "constraint", rule: c.name, message: `${c.message} (${prev.id}, ${cur.id})`, entity: c.entity, id: cur.id })
            }
          }
        }
        break
      }
      case "disjoint": {
        for (const row of rows) {
          if (scope) {
            // On a partial world: a proven violation is reported; a comparison an unloaded row prevents is "partial".
            const left = followKnown(o, view, scope, c.entity, row, c.left)
            const right = followKnown(o, view, scope, c.entity, row, c.right)
            if ("unknown" in left || "unknown" in right) {
              const why = "unknown" in left ? left.unknown : (right as { unknown: string }).unknown
              const seen = scope.partial.find((p) => p.rule === c.name)
              if (!seen) scope.partial.push({ rule: c.name, reason: `${c.entity} ${row.id}: ${why}` })
              continue
            }
            if (left.value !== undefined && left.value !== null && left.value === right.value) {
              out.push({ layer: "constraint", rule: c.name, message: `${c.message} (${row.id})`, entity: c.entity, id: row.id })
            }
            continue
          }
          const left = view.follow(c.entity, row, c.left)
          const right = view.follow(c.entity, row, c.right)
          if (left !== undefined && left === right) {
            out.push({ layer: "constraint", rule: c.name, message: `${c.message} (${row.id})`, entity: c.entity, id: row.id })
          }
        }
        break
      }
      case "ordered": {
        for (const row of rows) {
          const before = row[c.before]
          const after = row[c.after]
          if (before == null || after == null || !((before as number) < (after as number))) {
            out.push({ layer: "constraint", rule: c.name, message: `${c.message} (${row.id})`, entity: c.entity, id: row.id })
          }
        }
        break
      }
    }
  }
  return out
}

export const checkInvariants = (o: Ontology, view: WorldView, scope?: LedgerScope): Array<Violation> => {
  const out: Array<Violation> = []
  for (const inv of o.invariants) {
    // Only over an entity whose every row is loaded; what else the rule reads must be loaded too.
    if (scope && !scope.complete.has(inv.over)) {
      skip(scope, inv.name, inv.over)
      continue
    }
    for (const row of view.all(inv.over) as ReadonlyArray<AnyRow>) {
      if (!inStates(row, inv.whenStates)) continue
      let result: true | string
      try {
        result = inv.holds(row, view)
      } catch (e) {
        result = `could not be checked (${(e as Error).message})`
      }
      if (result !== true) out.push({ layer: "invariant", rule: inv.name, message: result, entity: inv.over, id: row.id })
    }
  }
  return out
}

/**
 * The ledger (layers 3–5) on a world, with typed results. With `complete`
 * (the entities whose every row is in the world, for a world built from part
 * of an application's data), it checks only what that world can decide:
 * references only into complete entities, unique and no-overlap rules only
 * over complete entities, invariants only over complete entities (an
 * invariant that reads other entities must have their rows loaded too), and
 * every row's own fields, ordered and disjoint rules. Whatever it could not
 * check is in `skipped`, with the reason.
 */
/** The id counter default ids are made from must be a whole number of at least 0 (layer `shape`, rule `seq`). */
const seqViolations = (seq: number): Array<Violation> =>
  Number.isSafeInteger(seq) && seq >= 0 ? [] : [{ layer: "shape", rule: "seq", message: `The world's id counter ${String(seq)} is not a whole number of at least 0` }]

export const checkLedger = (
  o: Ontology,
  world: WorldView | { readonly tables: ReadonlyMap<string, ReadonlyMap<string, AnyRow>>; readonly seq: number },
  options: { readonly complete?: ReadonlyArray<string> } = {}
): { readonly violations: ReadonlyArray<Violation>; readonly skipped: ReadonlyArray<SkippedRule>; readonly partial: ReadonlyArray<SkippedRule> } => {
  const view = "tables" in world ? viewOf(o, world) : world
  const scope: LedgerScope | undefined = options.complete ? { complete: new Set(options.complete), skipped: [], partial: [] } : undefined
  // A store given directly: its id counter is what the next default id is made from.
  const seq = "tables" in world ? seqViolations(world.seq) : []
  const violations = [...seq, ...checkShape(o, view, scope), ...checkConstraints(o, view, scope), ...checkInvariants(o, view, scope)]
  return { violations, skipped: scope?.skipped ?? [], partial: scope?.partial ?? [] }
}
