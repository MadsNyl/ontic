/**
 * An in-memory world: every row of every entity, plus a change log.
 *
 * The same interpreter runs on top of it in the model checker, in tests, and
 * on the server (which loads a snapshot inside a transaction, runs the action
 * here, and writes the change log back).
 */
import type { AnyRow, Ontology, Path, WorldView } from "./define.ts"
import { fieldInfo } from "./fields.ts"

export interface Store {
  readonly tables: ReadonlyMap<string, ReadonlyMap<string, AnyRow>>
  readonly seq: number
}

export type Change =
  | { readonly op: "create"; readonly entity: string; readonly row: AnyRow; readonly by?: string }
  | {
    readonly op: "update"
    readonly entity: string
    readonly id: string
    readonly before: AnyRow
    readonly after: AnyRow
    readonly by?: string
    /** The action's own transition (its `to`, on its target), not a write of its effect. */
    readonly own?: true
  }

export const emptyStore = (o: Ontology): Store => ({
  tables: new Map(Object.keys(o.entities).map((name) => [name, new Map()])),
  seq: 0
})

export const viewOf = (o: Ontology, store: Store): WorldView => {
  const table = (entity: string) => {
    const t = store.tables.get(entity)
    if (!t) throw new Error(`Unknown entity ${entity}`)
    return t
  }
  const view: WorldView = {
    get: (entity, id) => (id === undefined ? undefined : table(entity).get(id)) as any,
    must: (entity, id) => {
      const row = table(entity).get(id)
      if (!row) throw new Error(`${entity} ${id} does not exist`)
      return row as any
    },
    all: (entity) => [...table(entity).values()] as any,
    where: (entity, pred) => [...table(entity).values()].filter(pred as any) as any,
    follow: (entity, row, path) => follow(o, view, entity, row, path)
  }
  return view
}

/** Walk a path of reference fields. The last element may be a plain field. */
export const follow = (o: Ontology, view: WorldView, entity: string, row: AnyRow, path: Path): unknown => {
  let current: AnyRow | undefined = row
  let currentEntity = entity
  for (let i = 0; i < path.length; i++) {
    if (!current) return undefined
    const name = path[i]!
    const field = o.entities[currentEntity]?.fields[name]
    const value = name === "id" ? current.id : current[name]
    if (i === path.length - 1) return value
    const info = field ? fieldInfo(field) : undefined
    if (!info || info.kind !== "ref" || !info.target) {
      throw new Error(`Path ${path.join(".")} on ${entity}: ${name} is not a reference`)
    }
    currentEntity = info.target
    current = view.get(currentEntity, value as string | undefined) as AnyRow | undefined
  }
  return current?.id
}

/**
 * A row keeps only the values it has: an optional field set to null or
 * undefined is absent, as the row Schema and the database (NULL) see it.
 */
const present = (row: Record<string, unknown>): AnyRow => {
  for (const k of Object.keys(row)) if (row[k] === null || row[k] === undefined) delete row[k]
  return row as AnyRow
}

/** Mutable draft over an immutable store, copying each table on first write. */
export class Draft {
  private readonly tables: Map<string, ReadonlyMap<string, AnyRow>>
  private readonly copied = new Set<string>()
  seq: number
  readonly changes: Array<Change> = []
  /** Messages for services, delivered only if the whole action commits. */
  readonly outbox: Array<{ readonly service: string; readonly payload: unknown; readonly by?: string }> = []
  /** The action currently making changes (for attribution). */
  by: string | undefined

  private readonly newId: (entity: string, seq: number) => string

  constructor(base: Store, newId: (entity: string, seq: number) => string) {
    this.newId = newId
    this.tables = new Map(base.tables)
    this.seq = base.seq
  }

  private writable(entity: string): Map<string, AnyRow> {
    const t = this.tables.get(entity)
    if (!t) throw new Error(`Unknown entity ${entity}`)
    if (this.copied.has(entity)) return t as Map<string, AnyRow>
    const copy = new Map(t)
    this.tables.set(entity, copy)
    this.copied.add(entity)
    return copy
  }

  store(): Store {
    return { tables: this.tables, seq: this.seq }
  }

  create(entity: string, data: Record<string, unknown>, state: string, now: number): AnyRow {
    const table = this.writable(entity)
    const id: unknown = this.newId(entity, this.seq + 1)
    // An id is a non-empty string no row of the entity has: a repeated id would replace that row.
    if (typeof id !== "string" || id === "") throw new Error(`newId gave ${entity} the id ${JSON.stringify(id)}; ids are non-empty strings`)
    if (id.includes("\u0000")) throw new Error(`newId gave ${entity} an id holding U+0000, which Postgres text cannot store`)
    if (table.has(id)) throw new Error(`${entity} id ${id} is already taken: newId returned an id that exists`)
    this.seq += 1
    // Rows are frozen: effects must change the world through update(), so every change is logged and rolled back with the draft.
    const row: AnyRow = Object.freeze(present({ ...data, id, createdAt: now, state, stateEnteredAt: now }))
    table.set(row.id, row)
    this.changes.push({ op: "create", entity, row, ...(this.by ? { by: this.by } : {}) })
    return row
  }

  update(entity: string, id: string, patch: Record<string, unknown>, own = false): AnyRow {
    const t = this.writable(entity)
    const before = t.get(id)
    if (!before) throw new Error(`${entity} ${id} does not exist`)
    const after: AnyRow = Object.freeze(present({ ...before, ...patch, id }))
    t.set(id, after)
    this.changes.push({ op: "update", entity, id, before, after, ...(this.by ? { by: this.by } : {}), ...(own ? { own: true as const } : {}) })
    return after
  }
}

export const defaultIds = (entity: string, seq: number) => `${entity.toLowerCase()}-${seq}`

/** A stable string for a store, ignoring creation order. Used to deduplicate states. */
export const fingerprint = (store: Store, now: number): string => {
  const parts: Array<string> = [String(now), String(store.seq)]
  for (const [entity, rows] of [...store.tables].sort(([a], [b]) => a.localeCompare(b))) {
    const ids = [...rows.keys()].sort()
    parts.push(entity)
    for (const id of ids) parts.push(JSON.stringify(rows.get(id), Object.keys(rows.get(id)!).sort()))
  }
  return parts.join("|")
}

const BOOKKEEPING_TIMES = ["createdAt", "stateEnteredAt"]

/**
 * A world from an application's own rows, by entity name: for checking the
 * spec's rules over an existing database (see the adoption guide). Each row
 * needs `id`, `createdAt` and, for entities with states, `state`
 * (`stateEnteredAt` defaults to `createdAt`); times may be Dates or epoch
 * ms; null and undefined fields are absent. Every entity of the spec gets a
 * table (empty when not given). The id counter is the largest of `seq` and
 * every numeric id suffix, so default ids made in this world never repeat
 * one. Refuses unknown entities, duplicate ids and rows without what a row needs.
 */
export const worldFromRows = (
  o: Ontology,
  rows: Readonly<Record<string, ReadonlyArray<Readonly<Record<string, unknown>>>>>,
  options: { readonly seq?: number } = {}
): Store => {
  const tables = new Map<string, Map<string, AnyRow>>(Object.keys(o.entities).map((e) => [e, new Map()]))
  if (options.seq !== undefined && !(Number.isSafeInteger(options.seq) && options.seq >= 0)) throw new Error(`worldFromRows: seq ${String(options.seq)} is not a whole number of at least 0`)
  let seq = options.seq ?? 0
  // Whole epoch milliseconds (an Invalid Date becomes NaN and is refused).
  const time = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v)
  for (const [entity, list] of Object.entries(rows)) {
    const def = o.entities[entity]
    if (!def) throw new Error(`worldFromRows: ${entity} is not an entity of ${o.name}`)
    const times = new Set([...BOOKKEEPING_TIMES, ...Object.entries(def.fields).filter(([, f]) => fieldInfo(f).kind === "time").map(([n]) => n)])
    const table = tables.get(entity)!
    for (const raw of list) {
      const row: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(raw)) {
        if (v === null || v === undefined) continue
        row[k] = times.has(k) && v instanceof Date ? v.getTime() : v
      }
      const id = row["id"]
      if (typeof id !== "string" || id === "") throw new Error(`worldFromRows: a ${entity} row has no id`)
      if (id.includes("\u0000")) throw new Error(`worldFromRows: ${entity} id ${JSON.stringify(id)} holds U+0000, which Postgres text cannot store`)
      if (row["createdAt"] === undefined) throw new Error(`worldFromRows: ${entity} ${id} has no createdAt (a Date or epoch ms)`)
      for (const k of BOOKKEEPING_TIMES) {
        if (row[k] !== undefined && !time(row[k])) throw new Error(`worldFromRows: ${entity} ${id}'s ${k} ${String(raw[k])} is not a valid time (a Date or whole epoch milliseconds)`)
      }
      if (row["state"] !== undefined && typeof row["state"] !== "string") throw new Error(`worldFromRows: ${entity} ${id}'s state ${String(raw["state"])} is not text`)
      if (def.states.length && row["state"] === undefined) throw new Error(`worldFromRows: ${entity} ${id} has no state`)
      row["state"] ??= ""
      row["stateEnteredAt"] ??= row["createdAt"]
      if (table.has(id)) throw new Error(`worldFromRows: ${entity} ${id} is given twice`)
      table.set(id, Object.freeze(row) as AnyRow)
      const suffix = Number(/(\d+)$/.exec(id)?.[1] ?? 0)
      if (Number.isSafeInteger(suffix)) seq = Math.max(seq, suffix)
    }
  }
  return { tables, seq }
}
