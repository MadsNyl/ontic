/**
 * Migrations: changing a spec that already has data.
 *
 *   1. `diffSpecs(old, new)` compares two snapshots (version.ts) and sorts
 *      every change: additive (nothing to do), needs-data (existing rows
 *      must be given or lose something), needs-repair (existing rows may break
 *      a new or stricter rule) or ambiguous (a rename, or a removal and an
 *      addition?).
 *   2. A `migration({ from, to, ... })` declaration says what to do: renames,
 *      state mappings, backfills, acknowledged drops, repairs.
 *      `lintMigration` makes every needs-data and ambiguous change an error
 *      until the declaration covers it.
 *   3. `migrateWorld` applies a declaration to a world in memory: rows are
 *      renamed, mapped and backfilled, repairs run as System actions of the
 *      new spec, and then the new spec's shape, constraints and invariants
 *      are checked on the whole world (gate 2) before anything is kept.
 *
 * Append-only rows are never rewritten in storage. They keep the version
 * they were written under, and `upcastRow` brings them to the current spec
 * when they are read.
 */
import type { AnyRow, Constraint, Ontology, WorldView } from "./define.ts"
import { System } from "./define.ts"
import { advance, dueTimers, execute, type Due, type OutboxMessage, type Violation } from "./interpreter.ts"
import { checkConstraints, checkInvariants, checkShape } from "./rules.ts"
import type { EntitySnapshot, FieldSnapshot, SpecSnapshot } from "./version.ts"
import { canonicalConstraint, canonicalInvariant, canonicalTimer, sameCanonical, snapshot } from "./version.ts"
import { defaultIds, viewOf, type Store } from "./world.ts"

// ---------------------------------------------------------------- declarations

export interface Migration {
  readonly from: number
  readonly to: number
  readonly description: string
  /** Entities renamed: old name → new name. */
  readonly renameEntities?: Readonly<Record<string, string>>
  /** Fields renamed, by entity (new name): old field → new field. */
  readonly rename?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** States renamed or merged, by entity: old state → new state. */
  readonly mapStates?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /**
   * Values existing rows get for a field (a new required field, a changed
   * type): by entity, then field. Computed for every existing row, on the
   * world after renames and state mappings.
   */
  readonly backfill?: Readonly<Record<string, Readonly<Record<string, (row: AnyRow, world: WorldView) => unknown>>>>
  /** Data the new version no longer keeps, acknowledged: entity → its dropped fields, or "*" for the whole entity. */
  readonly drop?: Readonly<Record<string, ReadonlyArray<string> | "*">>
  /** For each row breaking this rule under the new spec, run this action (as System) on that row. */
  readonly repair?: Readonly<Record<string, string>>
}

export const migration = (m: Migration): Migration => m

/**
 * What a backfill returns when the data does not say what the value should
 * be. The row is reported and the migration refused, rather than guessed.
 */
export interface Unresolved {
  readonly _tag: "Unresolved"
  readonly reason: string
}
export const unresolved = (reason: string): Unresolved => ({ _tag: "Unresolved", reason })
export const isUnresolved = (u: unknown): u is Unresolved => typeof u === "object" && u !== null && (u as Unresolved)._tag === "Unresolved"

/** Every snapshot and migration a spec has had (committed under its migrations/ folder). */
export interface SpecHistory {
  readonly snapshots: ReadonlyArray<SpecSnapshot>
  readonly migrations: ReadonlyArray<Migration>
}

/** The migrations from `from` to `to`, in order, or undefined when there is no path. */
export const migrationPath = (migrations: ReadonlyArray<Migration>, from: number, to: number): ReadonlyArray<Migration> | undefined => {
  const path: Array<Migration> = []
  let at = from
  while (at !== to) {
    const next = migrations.find((m) => m.from === at)
    if (!next || next.to <= at) return undefined
    path.push(next)
    at = next.to
  }
  return path
}

// ---------------------------------------------------------------- diff

export type ChangeClass = "additive" | "needs-data" | "needs-repair" | "ambiguous"

export interface SpecChange {
  readonly class: ChangeClass
  readonly kind: string
  /** What changed: `Entity`, `Entity.field`, `Entity.State`, a rule or a timer. */
  readonly subject: string
  readonly detail: string
}

const byName = <T extends { readonly name: string }>(xs: ReadonlyArray<T>) => new Map(xs.map((x) => [x.name, x]))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const sameType = (a: FieldSnapshot, b: FieldSnapshot) => a.kind === b.kind && a.target === b.target

/** Bring an old snapshot's names in line with a migration's renames, so the diff shows what really changed. */
export const renameSnapshot = (old: SpecSnapshot, m: Migration | undefined): SpecSnapshot => {
  if (!m) return old
  const entity = (e: string) => m.renameEntities?.[e] ?? e
  const field = (e: string, f: string) => m.rename?.[entity(e)]?.[f] ?? f
  const state = (e: string, s: string) => m.mapStates?.[entity(e)]?.[s] ?? s
  const states = (e: string, ss: ReadonlyArray<string> | undefined) => (ss ? [...new Set(ss.map((s) => state(e, s)))] : undefined)
  const fieldsByEntity = new Map(old.entities.map((e) => [e.name, new Map(e.fields.map((f) => [f.name, f]))]))
  const path = (e: string, p: ReadonlyArray<string>) => {
    let current = e
    return p.map((step) => {
      const out = field(current, step)
      current = fieldsByEntity.get(current)?.get(step)?.target ?? current
      return out
    })
  }
  const constraint = (c: Constraint): Constraint => {
    const base = { ...c, entity: entity(c.entity) }
    const when = "whenStates" in c && c.whenStates ? { whenStates: states(c.entity, c.whenStates)! } : {}
    switch (c.kind) {
      case "unique":
        return { ...base, ...when, fields: c.fields.map((f) => field(c.entity, f)) } as Constraint
      case "noOverlap":
        return { ...base, ...when, key: path(c.entity, c.key), start: field(c.entity, c.start), end: field(c.entity, c.end) } as Constraint
      case "disjoint":
        return { ...base, ...when, left: path(c.entity, c.left), right: path(c.entity, c.right) } as Constraint
      case "ordered":
        return { ...base, before: field(c.entity, c.before), after: field(c.entity, c.after) } as Constraint
    }
  }
  return {
    ...old,
    entities: old.entities.map((e) => ({
      ...e,
      name: entity(e.name),
      fields: e.fields.map((f) => ({ ...f, name: field(e.name, f.name), ...(f.target ? { target: entity(f.target) } : {}) })),
      states: states(e.name, e.states)!,
      ...(e.initial ? { initial: state(e.name, e.initial) } : {}),
      final: states(e.name, e.final)!
    })),
    constraints: old.constraints.map(constraint),
    invariants: old.invariants.map((i) => ({ ...i, over: entity(i.over), ...(i.whenStates ? { whenStates: states(i.over, i.whenStates)! } : {}) })),
    timers: old.timers.map((t) => ({ ...t, entity: entity(t.entity), state: state(t.entity, t.state) }))
  }
}

/** Every difference between two snapshots, classified. Pass the migration to see changes after its renames. */
export const diffSpecs = (oldSpec: SpecSnapshot, newSpec: SpecSnapshot, m?: Migration): ReadonlyArray<SpecChange> => {
  const a = renameSnapshot(oldSpec, m)
  const b = newSpec
  const out: Array<SpecChange> = []
  const add = (cls: ChangeClass, kind: string, subject: string, detail: string) => out.push({ class: cls, kind, subject, detail })
  const oldE = byName(a.entities)
  const newE = byName(b.entities)
  const shape = (e: EntitySnapshot) => JSON.stringify(e.fields.map((f) => [f.kind, f.target ?? ""]).sort())

  const removedEntities = [...oldE.values()].filter((e) => !newE.has(e.name))
  const addedEntities = [...newE.values()].filter((e) => !oldE.has(e.name))
  for (const e of removedEntities) {
    const twin = addedEntities.find((n) => shape(n) === shape(e))
    if (twin) add("ambiguous", "entity.renamedOrReplaced", e.name, `${e.name} is gone and ${twin.name} has the same fields: a rename (renameEntities) or a removal (drop)?`)
    else add("needs-data", "entity.removed", e.name, `${e.name} and its rows are gone (drop it to acknowledge)`)
  }
  for (const e of addedEntities) add("additive", "entity.added", e.name, `New entity ${e.name}`)

  for (const [name, ne] of newE) {
    const oe = oldE.get(name)
    if (!oe) continue
    const of = byName(oe.fields)
    const nf = byName(ne.fields)
    const removed = [...of.values()].filter((f) => !nf.has(f.name))
    const added = [...nf.values()].filter((f) => !of.has(f.name))
    for (const f of removed) {
      const twin = added.find((x) => sameType(x, f))
      if (twin) add("ambiguous", "field.renamedOrReplaced", `${name}.${f.name}`, `${name}.${f.name} is gone and ${name}.${twin.name} is new with the same type: a rename, or a removal and an addition?`)
      else add("needs-data", "field.removed", `${name}.${f.name}`, `${name}.${f.name} is gone; its values are lost (drop it to acknowledge)`)
    }
    for (const f of added) {
      if (f.optional) add("additive", "field.added", `${name}.${f.name}`, `New optional field ${name}.${f.name}`)
      else add("needs-data", "field.addedRequired", `${name}.${f.name}`, `New required field ${name}.${f.name}: existing rows need a value (backfill)`)
    }
    for (const [field, n] of nf) {
      const o = of.get(field)
      if (!o) continue
      const subject = `${name}.${field}`
      if (!sameType(o, n)) add("needs-data", "field.typeChanged", subject, `${subject} was ${o.kind}${o.target ? `→${o.target}` : ""}, is ${n.kind}${n.target ? `→${n.target}` : ""} (backfill converts it)`)
      if (o.optional && !n.optional) add("needs-data", "field.nowRequired", subject, `${subject} becomes required: rows without one need a value (backfill)`)
      if (!o.optional && n.optional) add("additive", "field.nowOptional", subject, `${subject} becomes optional`)
      const lost = (o.values ?? []).filter((v) => !(n.values ?? []).includes(v))
      const gained = (n.values ?? []).filter((v) => !(o.values ?? []).includes(v))
      if (lost.length) add("needs-data", "field.valuesRemoved", subject, `${subject} no longer allows ${lost.join(", ")} (backfill maps them)`)
      if (gained.length) add("additive", "field.valuesAdded", subject, `${subject} also allows ${gained.join(", ")}`)
      const stricter = (n.min !== undefined && (o.min === undefined || n.min > o.min)) || (n.max !== undefined && (o.max === undefined || n.max < o.max))
      const looser = (o.min !== undefined && (n.min === undefined || n.min < o.min)) || (o.max !== undefined && (n.max === undefined || n.max > o.max))
      if (stricter) add("needs-repair", "field.rangeNarrowed", subject, `${subject} range ${o.min ?? "-∞"}..${o.max ?? "∞"} → ${n.min ?? "-∞"}..${n.max ?? "∞"}: existing values may fall outside`)
      else if (looser) add("additive", "field.rangeWidened", subject, `${subject} range widens`)
      if (o.default !== n.default) add("additive", "field.defaultChanged", subject, `${subject} default ${String(o.default)} → ${String(n.default)} (new rows only)`)
    }
    const goneStates = oe.states.filter((s) => !ne.states.includes(s))
    const newStates = ne.states.filter((s) => !oe.states.includes(s))
    for (const s of goneStates) {
      if (newStates.length) add("ambiguous", "state.renamedOrReplaced", `${name}.${s}`, `${name}.${s} is gone and ${newStates.join(", ")} ${newStates.length > 1 ? "are" : "is"} new: map rows in ${s} (mapStates)`)
      else add("needs-data", "state.removed", `${name}.${s}`, `${name}.${s} is gone: rows in it need a new state (mapStates)`)
    }
    for (const s of newStates) add("additive", "state.added", `${name}.${s}`, `New state ${name}.${s}`)
    if (oe.initial !== ne.initial) add("additive", "state.initialChanged", name, `New ${name} rows start in ${ne.initial} (was ${oe.initial})`)
    if (!same([...oe.final].sort(), [...ne.final].sort())) add("additive", "state.finalChanged", name, `Final states of ${name}: ${ne.final.join(", ")}`)
    if (oe.appendOnly !== ne.appendOnly) add("additive", "entity.appendOnly", name, `${name} is ${ne.appendOnly ? "now" : "no longer"} append-only`)
  }

  const oldC = byName(a.constraints)
  const newC = byName(b.constraints)
  for (const [n, c] of newC) {
    const o = oldC.get(n)
    if (!o) add("needs-repair", "constraint.added", n, `New ${c.kind} constraint ${n} on ${c.entity}: existing rows may break it`)
    else if (!sameCanonical(canonicalConstraint(o), canonicalConstraint(c))) add("needs-repair", "constraint.changed", n, `Constraint ${n} changed: existing rows may break it`)
  }
  for (const n of oldC.keys()) if (!newC.has(n)) add("additive", "constraint.removed", n, `Constraint ${n} is gone`)

  // Policy parameters that changed; a rule or timer reading one is reported once, naming them (below, or with its own change).
  const op = a.parameters ?? {}
  const np = b.parameters ?? {}
  const changedParams = [...new Set([...Object.keys(op), ...Object.keys(np)])].sort().filter((k) => !same(op[k], np[k]))
  const reads = (uses: ReadonlyArray<string> | undefined) => changedParams.filter((k) => uses?.includes(k))
  const andReads = (uses: ReadonlyArray<string> | undefined) => {
    const ks = reads(uses)
    return ks.length ? ` and reads ${ks.join(", ")}, which changed` : ""
  }

  const oldI = byName(a.invariants)
  const newI = byName(b.invariants)
  for (const [n, i] of newI) {
    const o = oldI.get(n)
    if (!o) add("needs-repair", "invariant.added", n, `New invariant ${n} over ${i.over}: existing rows may break it`)
    else if (!sameCanonical(canonicalInvariant(o), canonicalInvariant(i))) add("needs-repair", "invariant.changed", n, `Invariant ${n} changed${andReads(i.uses)}: existing rows may break it`)
  }
  for (const n of oldI.keys()) if (!newI.has(n)) add("additive", "invariant.removed", n, `Invariant ${n} is gone`)

  const oldT = byName(a.timers)
  const newT = byName(b.timers)
  for (const [n, t] of newT) {
    const o = oldT.get(n)
    if (!o) add("additive", "timer.added", n, `New timer ${n} on ${t.entity}.${t.state}: pending rows are scheduled`)
    else if (!sameCanonical(canonicalTimer(o), canonicalTimer(t))) add("additive", "timer.changed", n, `Timer ${n} changed${andReads(t.uses)}: pending deadlines may move`)
  }
  for (const n of oldT.keys()) if (!newT.has(n)) add("additive", "timer.removed", n, `Timer ${n} is gone: pending occurrences are dropped`)

  // Policy parameters, and the rules and timers that read them (each reader reported once, naming every changed parameter it reads).
  for (const k of changedParams) {
    const readers = [...newI.values()].filter((i) => i.uses?.includes(k))
    const timers = [...newT.values()].filter((t) => t.uses?.includes(k))
    const by = [...readers.map((i) => i.name), ...timers.map((t) => t.name)]
    add(
      readers.length ? "needs-repair" : "additive",
      k in np ? (k in op ? "parameter.changed" : "parameter.added") : "parameter.removed",
      k,
      `Parameter ${k}: ${String(op[k] ?? "—")} → ${String(np[k] ?? "—")}${by.length ? ` (read by ${by.join(", ")})` : ""}`
    )
  }
  // By kind and name: an invariant and a timer may share a name.
  const reported = new Set(out.map((c) => `${c.kind.split(".")[0]}:${c.subject}`))
  for (const i of newI.values()) {
    const ks = reads(i.uses)
    if (ks.length && !reported.has(`invariant:${i.name}`)) add("needs-repair", "invariant.changed", i.name, `Invariant ${i.name} reads ${ks.join(", ")}, which changed: existing rows may break it`)
  }
  for (const t of newT.values()) {
    const ks = reads(t.uses)
    if (ks.length && !reported.has(`timer:${t.name}`)) add("additive", "timer.changed", t.name, `Timer ${t.name} reads ${ks.join(", ")}, which changed: pending deadlines may move`)
  }
  return out
}

// ---------------------------------------------------------------- lint

export interface MigrationFinding {
  readonly severity: "error" | "warning"
  readonly subject: string
  readonly message: string
}

/**
 * A migration must cover every needs-data and ambiguous change between the
 * two snapshots, and may only name things that exist. Needs-repair changes
 * without a repair are warnings: the dry run says whether the data breaks them.
 */
export const lintMigration = (oldSpec: SpecSnapshot, newSpec: SpecSnapshot, m: Migration, target?: Ontology): Array<MigrationFinding> => {
  const out: Array<MigrationFinding> = []
  const err = (subject: string, message: string) => out.push({ severity: "error", subject, message })
  const warn = (subject: string, message: string) => out.push({ severity: "warning", subject, message })
  if (m.from !== oldSpec.version || m.to !== newSpec.version) err(`${m.from}→${m.to}`, `The migration is ${m.from}→${m.to} but the snapshots are ${oldSpec.version}→${newSpec.version}`)

  const oldE = byName(oldSpec.entities)
  const newE = byName(newSpec.entities)
  for (const [from, to] of Object.entries(m.renameEntities ?? {})) {
    if (!oldE.has(from)) err(from, `renameEntities: ${oldSpec.name} v${oldSpec.version} has no entity ${from}`)
    if (!newE.has(to)) err(to, `renameEntities: v${newSpec.version} has no entity ${to}`)
  }
  const oldName = (e: string) => Object.entries(m.renameEntities ?? {}).find(([, to]) => to === e)?.[0] ?? e
  // Two things renamed to one name, or a rename onto a name that is still in use, would merge data.
  const entityTargets = Object.entries(m.renameEntities ?? {})
  for (const [from, to] of entityTargets) {
    if (entityTargets.filter(([, t]) => t === to).length > 1) err(to, `renameEntities: more than one entity is renamed to ${to}`)
    if (oldE.has(to) && !(to in (m.renameEntities ?? {}))) err(to, `renameEntities: ${from} → ${to}, but v${oldSpec.version} already has an entity ${to}`)
  }
  for (const [entity, fields] of Object.entries(m.rename ?? {})) {
    const targets = Object.values(fields)
    const had = new Set(oldE.get(oldName(entity))?.fields.map((f) => f.name) ?? [])
    for (const [from, to] of Object.entries(fields)) {
      if (targets.filter((t) => t === to).length > 1) err(`${entity}.${to}`, `rename: more than one field of ${entity} is renamed to ${to}`)
      else if (had.has(to) && !(to in fields) && to !== from) err(`${entity}.${to}`, `rename: ${entity}.${from} → ${to}, but v${oldSpec.version} ${entity} already has a field ${to}`)
    }
    for (const [from, to] of Object.entries(fields)) {
      if (!oldE.get(oldName(entity))?.fields.some((f) => f.name === from)) err(`${entity}.${from}`, `rename: v${oldSpec.version} ${entity} has no field ${from}`)
      if (!newE.get(entity)?.fields.some((f) => f.name === to)) err(`${entity}.${to}`, `rename: v${newSpec.version} ${entity} has no field ${to}`)
    }
  }
  for (const [entity, states] of Object.entries(m.mapStates ?? {})) {
    for (const [from, to] of Object.entries(states)) {
      if (!oldE.get(oldName(entity))?.states.includes(from)) err(`${entity}.${from}`, `mapStates: v${oldSpec.version} ${entity} has no state ${from}`)
      if (!newE.get(entity)?.states.includes(to)) err(`${entity}.${to}`, `mapStates: v${newSpec.version} ${entity} has no state ${to}`)
    }
  }
  for (const [entity, fields] of Object.entries(m.backfill ?? {})) {
    for (const field of Object.keys(fields)) if (!newE.get(entity)?.fields.some((f) => f.name === field)) err(`${entity}.${field}`, `backfill: v${newSpec.version} ${entity} has no field ${field}`)
  }
  for (const [rule, action] of Object.entries(m.repair ?? {})) {
    const inv = newSpec.invariants.find((i) => i.name === rule)
    const con = newSpec.constraints.find((c) => c.name === rule)
    if (!inv && !con) err(rule, `repair: v${newSpec.version} has no rule ${rule}`)
    const a = target?.actions[action]
    if (target && !a) err(rule, `repair: v${newSpec.version} has no action ${action}`)
    else if (a && a.entity !== (inv?.over ?? con?.entity)) err(rule, `repair: ${action} acts on ${a.entity}, but ${rule} is about ${inv?.over ?? con?.entity}`)
  }

  const dropped = (entity: string, field?: string) => {
    const d = m.drop?.[entity]
    return d === "*" || (field !== undefined && Array.isArray(d) && d.includes(field))
  }
  const backfilled = (subject: string) => {
    const [entity, field] = subject.split(".") as [string, string]
    return m.backfill?.[entity]?.[field] !== undefined
  }
  for (const c of diffSpecs(oldSpec, newSpec, m)) {
    const [entity, field] = c.subject.split(".") as [string, string | undefined]
    let covered = true
    // Stored append-only rows are never rewritten, so a value cannot be converted in place.
    if (c.kind === "field.typeChanged" && newE.get(entity)?.appendOnly) {
      err(c.subject, `${c.detail}, but ${entity} is append-only: its stored rows are never rewritten, so their values cannot be converted. Add a new field instead`)
      continue
    }
    switch (c.kind) {
      case "entity.removed":
      case "entity.renamedOrReplaced":
        covered = dropped(entity)
        break
      case "field.removed":
        covered = dropped(entity, field)
        break
      case "field.renamedOrReplaced": {
        // Not renamed (renames are applied before the diff): acknowledged as a removal and an addition.
        covered = dropped(entity, field)
        break
      }
      case "field.addedRequired":
      case "field.typeChanged":
      case "field.nowRequired":
      case "field.valuesRemoved":
        covered = backfilled(c.subject)
        break
      case "state.removed":
      case "state.renamedOrReplaced":
        covered = false // mapStates renames before the diff, so a state still reported here is unmapped
        break
      default:
        if (c.class === "needs-repair") {
          const rule = c.subject
          if ((c.kind.startsWith("invariant") || c.kind.startsWith("constraint")) && !m.repair?.[rule]) {
            warn(rule, `${c.detail}; no repair declared (the dry run shows whether any row breaks it)`)
          } else if (c.kind === "field.rangeNarrowed" && !backfilled(c.subject)) {
            warn(c.subject, `${c.detail}; no backfill declared`)
          }
        }
    }
    if (!covered) err(c.subject, `${c.detail} — not covered by the ${m.from}→${m.to} migration`)
  }
  return out
}

// ---------------------------------------------------------------- applying a migration to a world

/**
 * The history as a whole: every older version has a migration path to the
 * current one, every migration has its snapshots, and a version bump comes
 * with a migration.
 */
export const lintHistory = (history: SpecHistory, current: SpecSnapshot): Array<MigrationFinding> => {
  const out: Array<MigrationFinding> = [...appendOnlySourceFindings(history.migrations, [...history.snapshots, current])]
  const versions = new Set(history.snapshots.map((s) => s.version))
  for (const m of history.migrations) {
    if (!versions.has(m.from) && m.from !== current.version) out.push({ severity: "error", subject: `${m.from}→${m.to}`, message: `Migration ${m.from}→${m.to} has no snapshot of v${m.from}` })
    if (!versions.has(m.to) && m.to !== current.version) out.push({ severity: "error", subject: `${m.from}→${m.to}`, message: `Migration ${m.from}→${m.to} has no snapshot of v${m.to}` })
  }
  for (const v of versions) {
    if (v < current.version && !migrationPath(history.migrations, v, current.version)) {
      out.push({ severity: "error", subject: `v${v}`, message: `v${v} has no migration path to v${current.version}: a version bump needs a migration` })
    }
  }
  return out
}

/**
 * Stored append-only rows are upcast on every read through every later
 * migration's backfills, which are code and may read any field of the row.
 * So a field of an append-only entity cannot be dropped once an earlier
 * migration backfills that entity: its stored values are still an input.
 */
export const appendOnlySourceFindings = (migrations: ReadonlyArray<Migration>, snapshots: ReadonlyArray<SpecSnapshot>): Array<MigrationFinding> => {
  const out: Array<MigrationFinding> = []
  const ordered = [...migrations].sort((a, b) => a.from - b.from)
  ordered.forEach((m, k) => {
    for (const [entity, dropped] of Object.entries(m.drop ?? {})) {
      const before = snapshots.find((s) => s.version === m.from)?.entities.find((e) => e.name === entity)
      if (!before?.appendOnly) continue
      const fields = dropped === "*" ? before.fields.map((f) => f.name) : dropped
      // The entity's name in each earlier migration, walking back through entity renames.
      let name = entity
      for (let j = k - 1; j >= 0; j--) {
        const earlier = ordered[j]!
        if (Object.keys(earlier.backfill?.[name] ?? {}).length) {
          for (const field of fields) {
            out.push({
              severity: "error",
              subject: `${entity}.${field}`,
              message: `${entity}.${field} cannot be dropped by ${m.from}→${m.to}: ${entity} is append-only and the ${earlier.from}→${earlier.to} backfill of ${name} may read it from stored rows on every upcast; keep it (optional) instead`
            })
          }
        }
        name = Object.entries(earlier.renameEntities ?? {}).find(([, to]) => to === name)?.[0] ?? name
      }
    }
  })
  return out
}

export interface MigrationReport {
  readonly from: number
  readonly to: number
  /** Rows changed, by entity (new names), counting renames, state mappings and backfills. */
  readonly rewritten: Readonly<Record<string, number>>
  /** Append-only rows whose stored form stays as written and is upcast on read. */
  readonly upcast: Readonly<Record<string, number>>
  readonly repairs: ReadonlyArray<{ readonly rule: string; readonly action: string; readonly id: string; readonly ok: boolean; readonly message?: string }>
  /** Rules of the new spec the migrated world still breaks. A migration with any is not applied. */
  readonly problems: ReadonlyArray<Violation>
  /** Pending timers whose deadline is different under the new spec (or that appear or disappear). */
  readonly timers: ReadonlyArray<{ readonly timer: string; readonly id: string; readonly before?: number; readonly after?: number }>
  /** Timers already due under the new spec at the stored clock, fired as part of the migration. */
  readonly fired: ReadonlyArray<{ readonly timer: string; readonly id: string; readonly action: string; readonly at: number }>
  /** What repairs and fired timers emitted: delivered after the migration commits. */
  readonly outbox: ReadonlyArray<OutboxMessage>
  /** Rows a backfill could not decide for (they are also problems). */
  readonly unresolved: ReadonlyArray<{ readonly entity: string; readonly field: string; readonly id: string; readonly reason: string }>
}

/** Rename, map and drop one stored row of `oldEntity` into the new spec's terms (no backfill). */
export const renameRow = (m: Migration, oldEntity: string, row: AnyRow, keep: ReadonlySet<string>): AnyRow => {
  const entity = m.renameEntities?.[oldEntity] ?? oldEntity
  const renames = m.rename?.[entity] ?? {}
  const out: Record<string, unknown> = { id: row.id, createdAt: row.createdAt, state: m.mapStates?.[entity]?.[row.state] ?? row.state, stateEnteredAt: row.stateEnteredAt }
  for (const [k, v] of Object.entries(row)) {
    if (k === "id" || k === "createdAt" || k === "state" || k === "stateEnteredAt") continue
    const name = renames[k] ?? k
    if (keep.has(name)) out[name] = v
  }
  return out as AnyRow
}

const fieldNames = (e: EntitySnapshot | undefined) => new Set((e?.fields ?? []).map((f) => f.name))

/** A row keeps only the values it has (as action writes and storage do): null and undefined are absent. */
export const presentOnly = (row: Record<string, unknown>): AnyRow => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) if (v !== null && v !== undefined) out[k] = v
  return out as AnyRow
}

/**
 * A read-only view of a world as a snapshot describes it: what backfills and
 * upcasts see. `follow` walks references using the snapshot's field targets.
 */
export const snapshotView = (spec: SpecSnapshot, store: Store): WorldView => {
  const fields = new Map(spec.entities.map((e) => [e.name, new Map(e.fields.map((f) => [f.name, f]))]))
  const table = (entity: string) => {
    const t = store.tables.get(entity)
    if (!t) throw new Error(`Unknown entity ${entity}`)
    return t
  }
  const view: WorldView = {
    get: (entity, id) => (id === undefined ? undefined : table(entity).get(id)) as never,
    must: (entity, id) => {
      const row = table(entity).get(id)
      if (!row) throw new Error(`${entity} ${id} does not exist`)
      return row as never
    },
    all: (entity) => [...table(entity).values()] as never,
    where: (entity, pred) => [...table(entity).values()].filter(pred as never) as never,
    follow: (entity, row, path) => {
      let current: AnyRow | undefined = row
      let at = entity
      for (let i = 0; i < path.length; i++) {
        if (!current) return undefined
        const name = path[i]!
        const value: unknown = name === "id" ? current.id : current[name]
        if (i === path.length - 1) return value
        const f = fields.get(at)?.get(name)
        if (!f || f.kind !== "ref" || !f.target) throw new Error(`Path ${path.join(".")} on ${entity}: ${name} is not a reference`)
        at = f.target
        current = store.tables.get(at)?.get(value as string)
      }
      return current?.id
    }
  }
  return view
}

/**
 * Bring a world written under `m.from` to `m.to`: renames, state mappings and
 * drops, then backfills (seeing the renamed world). Returns the world and the
 * entities whose rows changed.
 */
export const transformWorld = (oldSpec: SpecSnapshot, newSpec: SpecSnapshot, m: Migration, store: Store): Store => transformWorldReporting(oldSpec, newSpec, m, store).store

export const transformWorldReporting = (
  oldSpec: SpecSnapshot,
  newSpec: SpecSnapshot,
  m: Migration,
  store: Store
): { readonly store: Store; readonly unresolved: MigrationReport["unresolved"] } => {
  const unresolvedRows: Array<MigrationReport["unresolved"][number]> = []
  const newE = byName(newSpec.entities)
  const tables = new Map<string, Map<string, AnyRow>>()
  for (const e of newSpec.entities) tables.set(e.name, new Map())
  for (const [oldEntity, rows] of store.tables) {
    const entity = m.renameEntities?.[oldEntity] ?? oldEntity
    const target = tables.get(entity)
    if (!target) continue // dropped entity
    const keep = fieldNames(newE.get(entity))
    for (const row of rows.values()) target.set(row.id, presentOnly(renameRow(m, oldEntity, row, keep)))
  }
  // Every backfill of the step reads one fixed view: the renamed and mapped world before any backfill
  // ran (a copy of the table map, so entities filled earlier in this loop do not show through).
  const renamed: Store = { tables: new Map(tables), seq: store.seq }
  const view = snapshotView(newSpec, renamed)
  for (const [entity, fields] of Object.entries(m.backfill ?? {})) {
    const rows = tables.get(entity)
    if (!rows) continue
    const filled = new Map<string, AnyRow>()
    for (const row of rows.values()) {
      const patch: Record<string, unknown> = {}
      for (const [field, fn] of Object.entries(fields)) {
        const value = fn(row, view)
        if (isUnresolved(value)) unresolvedRows.push({ entity, field, id: row.id, reason: value.reason })
        else patch[field] = value
      }
      filled.set(row.id, presentOnly({ ...row, ...patch }))
    }
    tables.set(entity, filled)
  }
  void oldSpec
  for (const rows of tables.values()) for (const [id, row] of rows) rows.set(id, Object.freeze(row))
  return { store: { tables, seq: store.seq }, unresolved: unresolvedRows }
}

const timerSchedule = (o: Ontology, store: Store): Map<string, number> => {
  const out = new Map<string, number>()
  for (const d of dueTimers(o, store, Number.MAX_SAFE_INTEGER)) out.set(`${d.timer}:${d.id}`, d.at)
  return out
}

/**
 * Apply a migration in memory and check the result against the new spec.
 * `before` is the schedule of pending timers under the old spec (the engine
 * keeps it); deadlines that differ are reported. Nothing outside the
 * returned value changes.
 */
export const migrateWorld = (
  oldSpec: SpecSnapshot,
  target: Ontology,
  m: Migration,
  store: Store,
  options: { readonly now: number; readonly before?: ReadonlyArray<Due>; readonly newId?: (entity: string, seq: number) => string }
): { readonly store: Store; readonly report: MigrationReport } => {
  const newSpec = snapshot(target)
  const transformed = transformWorldReporting(oldSpec, newSpec, m, store)
  let current = transformed.store
  const outbox: Array<OutboxMessage> = []
  const repairs: Array<MigrationReport["repairs"][number]> = []
  for (const [rule, action] of Object.entries(m.repair ?? {})) {
    const broken = [...checkConstraints(target, viewOf(target, current)), ...checkInvariants(target, viewOf(target, current))].filter((v) => v.rule === rule && v.id)
    for (const id of [...new Set(broken.map((v) => v.id!))]) {
      // Each repair is an ordinary action of the new spec, so guards, effects and cascades apply; the ledger is checked once at the end.
      const r = execute(target, current, { action, actor: System, target: id, now: options.now }, { skipLedger: true, newId: options.newId ?? defaultIds })
      if (r.ok) {
        current = r.store
        outbox.push(...r.outbox)
      }
      repairs.push({ rule, action, id, ok: r.ok, ...(r.ok ? {} : { message: r.violations.map((v) => v.message).join("; ") }) })
    }
  }
  // Deadlines the new spec puts at or before the stored clock fire now, at that clock, as the engine
  // would on its next advance: an offer v2 has already expired is expired, not left claimable.
  // Like repairs, each firing skips the per-action ledger (one firing alone may leave a rule broken
  // that the next one fixes); the whole world is judged once, below. Progress checks still apply.
  const due = advance(target, current, options.now, { from: options.now, skipLedger: true, newId: options.newId ?? defaultIds })
  current = due.store
  outbox.push(...due.outbox)
  const view = viewOf(target, current)
  const problems: Array<Violation> = [
    ...transformed.unresolved.map((u): Violation => ({ layer: "migration", rule: `backfill:${u.entity}.${u.field}`, message: `${u.entity} ${u.id}: ${u.reason}`, entity: u.entity, id: u.id })),
    ...due.report.stuck.flatMap((s) => s.violations),
    ...checkShape(target, view),
    ...checkConstraints(target, view),
    ...checkInvariants(target, view)
  ]

  const rewritten: Record<string, number> = {}
  const upcast: Record<string, number> = {}
  for (const [oldEntity, rows] of store.tables) {
    const entity = m.renameEntities?.[oldEntity] ?? oldEntity
    const after = current.tables.get(entity)
    if (!after) continue
    let changed = 0
    for (const row of rows.values()) {
      const next = after.get(row.id)
      if (next && JSON.stringify(stripKeys(next)) !== JSON.stringify(stripKeys(renameRow(m, oldEntity, row, fieldNames(newSpec.entities.find((e) => e.name === entity)))))) changed++
      else if (next && (m.mapStates?.[entity]?.[row.state] !== undefined || Object.keys(m.rename?.[entity] ?? {}).length)) changed++
    }
    if (target.entities[entity]?.appendOnly) upcast[entity] = changed
    else rewritten[entity] = changed
  }

  const timers: Array<MigrationReport["timers"][number]> = []
  if (options.before) {
    const old = new Map(options.before.map((d) => [`${d.timer}:${d.id}`, d.at]))
    const now = timerSchedule(target, current)
    for (const [key, at] of now) if (old.get(key) !== at) timers.push({ timer: key.split(":")[0]!, id: key.slice(key.indexOf(":") + 1), ...(old.has(key) ? { before: old.get(key)! } : {}), after: at })
    for (const [key, at] of old) if (!now.has(key)) timers.push({ timer: key.split(":")[0]!, id: key.slice(key.indexOf(":") + 1), before: at })
  }
  return {
    store: current,
    report: { from: m.from, to: m.to, rewritten, upcast, repairs, problems, timers, fired: due.report.fired, outbox, unresolved: transformed.unresolved }
  }
}

const stripKeys = (row: AnyRow) => Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)))

/** Rename a row's keys all at once (so a swap a ↔ b works). */
const renameKeys = (row: Record<string, unknown>, renames: Readonly<Record<string, string>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) out[renames[k] ?? k] = v
  return out
}
const invert = (renames: Readonly<Record<string, string>> | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(renames ?? {}).map(([from, to]) => [to, from]))

const BOOKKEEPING = new Set(["id", "createdAt", "state", "stateEnteredAt"])

/**
 * One step back: the entity's name before migration `m`, or undefined when
 * the entity is new in `m.to` (nothing before it had that name).
 */
const entityBefore = (m: Migration, before: SpecSnapshot | undefined, entity: string): string | undefined => {
  const renamedFrom = Object.entries(m.renameEntities ?? {}).find(([, to]) => to === entity)?.[0]
  if (renamedFrom) return renamedFrom
  if (!before) return entity
  const renamedAway = entity in (m.renameEntities ?? {})
  return before.entities.some((e) => e.name === entity) && !renamedAway ? entity : undefined
}

/**
 * One step back for a row: its fields under the names they had before `m`.
 * A field `m` added is dropped, even when it reuses a name an older field had
 * before being renamed away: that older field's values come back from its
 * new name instead, so a reused name never shadows history.
 */
const fieldsBefore = (m: Migration, before: SpecSnapshot | undefined, after: string, prior: string, row: Record<string, unknown>): Record<string, unknown> => {
  const renames = m.rename?.[after] ?? {}
  const inverse = invert(renames)
  const had = before?.entities.find((e) => e.name === prior)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (BOOKKEEPING.has(k)) out[k] = v
    else if (k in inverse) out[inverse[k]!] = v
    else if (!had || (had.fields.some((f) => f.name === k) && !(k in renames))) out[k] = v
  }
  return out
}

/**
 * A world under the names it had after `path[index]`: the given world (under
 * the names after the whole path) taken back through the later steps, each
 * projected through its source snapshot (`snapshotOf`). Values and states
 * are today's; only the names go back, and what later steps added is left out.
 */
export const renameWorldBack = (
  store: Store,
  path: ReadonlyArray<Migration>,
  index: number,
  snapshotOf: (version: number) => SpecSnapshot | undefined = () => undefined
): Store => {
  let tables = new Map(store.tables)
  for (let j = path.length - 1; j > index; j--) {
    const m = path[j]!
    const before = snapshotOf(m.from)
    const next = new Map<string, ReadonlyMap<string, AnyRow>>()
    for (const [name, rows] of tables) {
      const prior = entityBefore(m, before, name)
      if (prior === undefined) continue
      next.set(prior, new Map([...rows].map(([id, r]) => [id, fieldsBefore(m, before, name, prior, r) as AnyRow])))
    }
    tables = next
  }
  return { tables, seq: store.seq }
}

/**
 * Upcast one append-only row stored under an older version. `path` is the
 * migrations from the version it was written under to the current one and
 * `entity` its current entity name. Columns are renamed in storage, so the
 * row is first taken back to the names it was written with (projected through
 * each step's source snapshot), then each step renames, maps states and
 * backfills under that step's own names.
 *
 * The semantics are the planner's (transformWorld): a step's backfills all
 * see the row as that step found it (renamed and mapped, before any of the
 * step's own backfills), never each other's results, and `world(i)`: the
 * world under the names after `path[i]`, as step i saw it (see upcastWorld).
 * `through` stops after step `through`'s renames and mappings, before its
 * backfills (what step `through`'s world holds of this row).
 */
export const upcastRow = (
  path: ReadonlyArray<Migration>,
  entity: string,
  row: AnyRow,
  world: WorldView | ((stepIndex: number) => WorldView),
  snapshotOf: (version: number) => SpecSnapshot | undefined = () => undefined,
  options: { readonly through?: number } = {}
): AnyRow => {
  const viewAt = typeof world === "function" ? world : () => world
  const through = options.through ?? path.length
  // The entity's name after each step (names[i] = its name at path[i].to), and before the first.
  const names: Array<string> = new Array(path.length)
  let name = entity
  for (let i = path.length - 1; i >= 0; i--) {
    names[i] = name
    name = Object.entries(path[i]!.renameEntities ?? {}).find(([, to]) => to === name)?.[0] ?? name
  }
  const nameBefore = (i: number) => (i === 0 ? name : names[i - 1]!)
  let out: Record<string, unknown> = { ...row }
  for (let i = path.length - 1; i >= 0; i--) out = fieldsBefore(path[i]!, snapshotOf(path[i]!.from), names[i]!, nameBefore(i), out)
  for (let i = 0; i < path.length && i <= through; i++) {
    const m = path[i]!
    const at = names[i]!
    out = renameKeys(out, m.rename?.[at] ?? {})
    const state = m.mapStates?.[at]?.[out["state"] as string]
    if (state) out["state"] = state
    const backfills = Object.entries(m.backfill?.[at] ?? {})
    if (backfills.length && i < through) {
      const view = viewAt(i)
      const found = Object.freeze({ ...out }) as AnyRow
      const patch: Record<string, unknown> = {}
      for (const [field, fn] of backfills) {
        const value = fn(found, view)
        if (!isUnresolved(value)) patch[field] = value
      }
      out = { ...out, ...patch }
    }
  }
  return Object.freeze(presentOnly(out))
}

/**
 * Upcast every append-only row stored under an older version (`older`), with
 * the views the planner had: step k's backfills see the world under the names
 * after step k, where every older append-only row is itself brought to step k
 * (earlier steps' backfills applied, step k's not). Rows are computed once
 * each, so the result does not depend on the order rows or entities are read in.
 *
 * A historical view holds only rows that existed when its step ran:
 * append-only rows written under a version at or before the step's source
 * (never rows written later), and the mutable rows `existed` says were there
 * (the engine decides by the order rows were created in; without it, every
 * mutable row). Mutable rows carry today's values (renamed back): their
 * history is not kept.
 */
export const upcastWorld = (
  stored: Store,
  older: ReadonlyArray<{ readonly entity: string; readonly id: string; readonly version: number }>,
  migrations: ReadonlyArray<Migration>,
  current: SpecSnapshot,
  snapshotOf: (version: number) => SpecSnapshot | undefined,
  options: {
    /** Whether a mutable row (by its current entity name) existed when step `m` ran. Default: always. */
    readonly existed?: (m: Migration, entity: string, row: AnyRow) => boolean
  } = {}
): Store => {
  if (!older.length) return stored
  const lowest = Math.min(...older.map((o) => o.version))
  const full = migrationPath(migrations, lowest, current.version)
  if (!full) throw new Error(`No migration path from v${lowest} to v${current.version}`)
  const stepOf = (version: number) => full.findIndex((m) => m.from === version)
  // The entity's name after step k, from its current name.
  const nameAfter = (entity: string, k: number) => {
    let name = entity
    for (let j = full.length - 1; j > k; j--) name = Object.entries(full[j]!.renameEntities ?? {}).find(([, to]) => to === name)?.[0] ?? name
    return name
  }
  const rowAt = new Map<string, AnyRow>()
  const views = new Map<number, WorldView>()
  const brought = (o: (typeof older)[number], k: number): AnyRow => {
    const key = `${o.entity}:${o.id}:${k}`
    let row = rowAt.get(key)
    if (!row) {
      const first = stepOf(o.version)
      row = upcastRow(full.slice(first), o.entity, stored.tables.get(o.entity)!.get(o.id)!, (i) => view(first + i), snapshotOf, { through: k - first })
      rowAt.set(key, row)
    }
    return row
  }
  const appendOnly = new Set(current.entities.filter((e) => e.appendOnly).map((e) => e.name))
  const olderStep = new Map(older.map((o) => [`${o.entity}:${o.id}`, stepOf(o.version)]))
  const view = (k: number): WorldView => {
    let v = views.get(k)
    if (!v) {
      const back = renameWorldBack(stored, full, k, snapshotOf)
      // Which current entity each name after step k is, to tell append-only and mutable rows apart.
      const currentName = new Map(current.entities.map((e) => [nameAfter(e.name, k), e.name]))
      const existed = (entity: string, row: AnyRow) => {
        const now = currentName.get(entity) ?? entity
        if (appendOnly.has(now)) {
          const step = olderStep.get(`${now}:${row.id}`)
          return step !== undefined && step <= k
        }
        return options.existed?.(full[k]!, now, row) ?? true
      }
      const tables = new Map([...back.tables].map(([e, rows]) => [e, new Map([...rows].filter(([, r]) => existed(e, r)))]))
      for (const o of older) {
        if (stepOf(o.version) > k) continue
        tables.get(nameAfter(o.entity, k))?.set(o.id, brought(o, k))
      }
      views.set(k, v = snapshotView(snapshotOf(full[k]!.to) ?? current, { tables, seq: stored.seq }))
    }
    return v
  }
  const tables = new Map([...stored.tables].map(([e, rows]) => [e, new Map(rows)]))
  for (const o of older) tables.get(o.entity)!.set(o.id, brought(o, full.length))
  return { tables, seq: stored.seq }
}

