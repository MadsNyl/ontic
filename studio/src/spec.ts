/**
 * The JSON the studio reads (scripts/fixtures.ts writes it): Ontic's
 * `describe(spec)` plus the `studio` extras, and the indexes the views use.
 * Nothing here knows a particular spec.
 */
export type FieldKind = "text" | "int" | "money" | "time" | "bool" | "ref" | "enum"

export interface FieldJson {
  readonly name: string
  readonly kind: FieldKind
  readonly optional: boolean
  readonly target?: string
  readonly values?: ReadonlyArray<string>
  readonly min?: number
  readonly max?: number
  readonly doc?: string
}

export interface EntityJson {
  readonly name: string
  readonly title?: string
  readonly fields: ReadonlyArray<FieldJson>
  readonly states: ReadonlyArray<string>
  readonly initial?: string
  readonly final: ReadonlyArray<string>
  readonly appendOnly: boolean
}

export interface GuardJson {
  readonly name: string
  readonly usesInput: boolean
  readonly fails: ReadonlyArray<string>
}

export interface ActionJson {
  readonly name: string
  readonly entity: string
  readonly creates: boolean
  readonly from: ReadonlyArray<string>
  readonly to?: string
  readonly writes: Readonly<Record<string, ReadonlyArray<string>>>
  readonly by: ReadonlyArray<string>
  readonly description: string
  readonly input: ReadonlyArray<FieldJson>
  readonly guards: ReadonlyArray<string>
  readonly checks?: ReadonlyArray<GuardJson>
  readonly emits?: ReadonlyArray<string>
  readonly internal: boolean
}

export interface ConstraintJson {
  readonly name: string
  readonly kind: "unique" | "noOverlap" | "disjoint" | "ordered" | string
  readonly entity: string
  readonly message: string
  readonly fields?: ReadonlyArray<string>
  readonly key?: ReadonlyArray<string>
  readonly left?: ReadonlyArray<string>
  readonly right?: ReadonlyArray<string>
  readonly start?: string
  readonly end?: string
  readonly before?: string
  readonly after?: string
  readonly whenStates?: ReadonlyArray<string>
}

export interface InvariantJson {
  readonly name: string
  readonly description: string
  readonly over: string
  readonly whenStates?: ReadonlyArray<string>
}

export interface TimerJson {
  readonly name: string
  readonly entity: string
  readonly state: string
  readonly description: string
  readonly actions: ReadonlyArray<string>
}

export interface ChangeJson {
  readonly entity: string
  readonly row: string
  readonly from?: string
  readonly to: string
  readonly created?: boolean
  readonly by?: string
}

export interface RefusedJson {
  readonly layer: string
  readonly rule: string
  readonly tag?: string
}

export interface StepJson {
  readonly action: string
  readonly entity?: string
  readonly role?: string
  readonly actor?: string
  readonly subject?: string
  readonly from?: string
  readonly to?: string
  readonly ok: boolean
  readonly expected: "ok" | { readonly rejectedBy: string }
  readonly passed: boolean
  readonly after?: number
  readonly fired: ReadonlyArray<{ readonly timer?: string; readonly action?: string; readonly row?: string; readonly change?: ChangeJson }>
  readonly changes: ReadonlyArray<ChangeJson>
  readonly refused: ReadonlyArray<RefusedJson>
}

export interface TraceJson {
  readonly scenario: string
  readonly seed: string
  readonly passed: boolean
  readonly steps: ReadonlyArray<StepJson>
}

export interface SpecJson {
  readonly name: string
  readonly namespace: string
  readonly version?: number
  readonly glossary: Readonly<Record<string, { readonly kind: string; readonly definition: string; readonly synonyms?: ReadonlyArray<string> }>>
  readonly taxonomy: Readonly<Record<string, string>>
  readonly entities: ReadonlyArray<EntityJson>
  readonly roles: ReadonlyArray<{ readonly name: string; readonly description: string; readonly identity?: string }>
  readonly actions: ReadonlyArray<ActionJson>
  readonly constraints: ReadonlyArray<ConstraintJson>
  readonly invariants: ReadonlyArray<InvariantJson>
  readonly timers: ReadonlyArray<TimerJson>
  readonly scenarios?: ReadonlyArray<{ readonly name: string; readonly description: string; readonly covers: ReadonlyArray<string> }>
  readonly studio?: {
    readonly invariants?: Readonly<Record<string, ReadonlyArray<string>>>
    readonly guards?: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>
    readonly effects?: Readonly<Record<string, { readonly creates: ReadonlyArray<string>; readonly updates: ReadonlyArray<string>; readonly runs: ReadonlyArray<string> }>>
    readonly traces?: ReadonlyArray<TraceJson>
  }
}

/** A spec with the lookups every view needs, built once. */
export interface Spec extends SpecJson {
  readonly id: string
  readonly entity: ReadonlyMap<string, EntityJson>
  readonly action: ReadonlyMap<string, ActionJson>
  readonly actionsOf: ReadonlyMap<string, ReadonlyArray<ActionJson>>
  /** The taxonomy concept that groups an entity: its nearest broader term that is not an entity. */
  readonly group: ReadonlyMap<string, string>
  /** Entities an invariant reads: the one it is over and every one its code names. */
  readonly invariantReads: ReadonlyMap<string, ReadonlyArray<string>>
  readonly writesOf: ReadonlyMap<string, { readonly creates: ReadonlyArray<string>; readonly updates: ReadonlyArray<string>; readonly runs: ReadonlyArray<string> }>
  readonly checksOf: (action: ActionJson) => ReadonlyArray<GuardJson>
  readonly roleIndex: ReadonlyMap<string, number>
}

export const index = (id: string, json: SpecJson): Spec => {
  const entity = new Map(json.entities.map((e) => [e.name, e]))
  const action = new Map(json.actions.map((a) => [a.name, a]))
  const actionsOf = new Map<string, Array<ActionJson>>(json.entities.map((e) => [e.name, []]))
  for (const a of json.actions) actionsOf.get(a.entity)?.push(a)
  const group = new Map<string, string>()
  for (const e of json.entities) {
    let at = json.taxonomy[e.name]
    const seen = new Set<string>()
    while (at !== undefined && entity.has(at) && !seen.has(at)) {
      seen.add(at)
      at = json.taxonomy[at]
    }
    group.set(e.name, at ?? "Thing")
  }
  const invariantReads = new Map(
    json.invariants.map((i) => [i.name, [...new Set([i.over, ...(json.studio?.invariants?.[i.name] ?? [])])].filter((e) => entity.has(e))])
  )
  const writesOf = new Map(
    json.actions.map((a) => {
      const fx = json.studio?.effects?.[a.name]
      const updates = [...new Set([...(fx?.updates ?? []), ...Object.keys(a.writes)])]
      return [a.name, { creates: fx?.creates ?? [], updates, runs: fx?.runs ?? [] }]
    })
  )
  const checksOf = (a: ActionJson) => a.checks ?? a.guards.map((name) => ({ name, usesInput: false, fails: [] }))
  const roleIndex = new Map(json.roles.map((r, i) => [r.name, i]))
  return { ...json, id, entity, action, actionsOf, group, invariantReads, writesOf, checksOf, roleIndex }
}

/**
 * The fixtures the studio can show: whatever JSON is in fixtures/. Only the
 * library example is committed; Snaddr and Rally are generated locally.
 */
const files = import.meta.glob<{ default: unknown }>("../fixtures/*.json")
const ORDER = ["snaddr", "library", "rally"]
const rank = (id: string) => (ORDER.indexOf(id) + ORDER.length + 1) % (ORDER.length + 1)

export const fixtureIds: ReadonlyArray<string> = Object.keys(files)
  .map((path) => path.replace(/^.*\/(.*)\.json$/, "$1"))
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))

const loaded = new Map<string, Spec>()

export const loadSpec = async (id: string): Promise<Spec> => {
  const hit = loaded.get(id)
  if (hit) return hit
  const load = files[`../fixtures/${id}.json`]
  if (!load) throw new Error(`No fixture ${id}`)
  const json = (await load()).default as SpecJson
  const spec = index(id, json)
  loaded.set(id, spec)
  return spec
}

export const specOf = (id: string): Spec | undefined => loaded.get(id)
