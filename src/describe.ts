/**
 * The ontology as plain JSON: what the UIs, the agent and the docs read.
 * Fields are read off their Effect Schemas (`fieldInfo`); functions (guards,
 * effects, invariants) are reduced to their names and descriptions; the
 * server keeps the executable versions.
 */
import type { Constraint, Ontology, ScenarioStep } from "./define.ts"
import { type Field, type FieldKind, fieldInfo } from "./fields.ts"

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

/** A guard as data: its name, whether it reads the form's input, and the tags of the typed refusals it may return. */
export interface GuardJson {
  readonly name: string
  readonly usesInput: boolean
  readonly fails: ReadonlyArray<string>
}

/** A scenario step as data. A step whose target is found by a function has no `target`. */
export interface ScenarioStepJson {
  readonly action: string
  readonly role?: string
  readonly actor?: string
  readonly target?: string
  readonly input?: Readonly<Record<string, unknown>>
  readonly after?: number
  readonly expect: NonNullable<ScenarioStep["expect"]>
  readonly save?: string
}

export interface OntologyJson {
  readonly name: string
  readonly namespace: string
  readonly version?: number
  readonly glossary: Ontology["glossary"]
  readonly taxonomy: Ontology["taxonomy"]
  readonly entities: ReadonlyArray<{
    readonly name: string
    readonly title?: string
    readonly fields: ReadonlyArray<FieldJson>
    readonly states: ReadonlyArray<string>
    readonly initial?: string
    readonly final: ReadonlyArray<string>
    readonly appendOnly: boolean
  }>
  readonly roles: ReadonlyArray<{ readonly name: string; readonly description: string; readonly identity?: string }>
  readonly actions: ReadonlyArray<{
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
    /** The guards in the order they run, with what each may refuse. */
    readonly checks: ReadonlyArray<GuardJson>
    readonly emits: ReadonlyArray<string>
    readonly ui?: { readonly label: string; readonly surfaces?: ReadonlyArray<string>; readonly tone?: string; readonly confirm?: string }
    readonly internal: boolean
  }>
  /** Each constraint with all its data: fields, key, paths, bounds and `whenStates`. */
  readonly constraints: ReadonlyArray<Constraint>
  readonly invariants: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly over: string
    readonly whenStates?: ReadonlyArray<string>
    readonly uses?: ReadonlyArray<string>
  }>
  readonly timers: ReadonlyArray<{
    readonly name: string
    readonly entity: string
    readonly state: string
    readonly description: string
    readonly actions: ReadonlyArray<string>
    readonly priority?: number
    readonly uses?: ReadonlyArray<string>
  }>
  readonly parameters: Readonly<Record<string, number | string | boolean>>
  readonly seeds: ReadonlyArray<{ readonly name: string; readonly description: string }>
  readonly scenarios: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly seed: string
    readonly steps: ReadonlyArray<ScenarioStepJson>
    readonly then: ReadonlyArray<string>
    readonly covers: ReadonlyArray<string>
  }>
}

const field = (name: string, schema: Field<any, any>): FieldJson => {
  const f = fieldInfo(schema)
  return {
    name,
    kind: f.kind,
    optional: f.optional,
    ...(f.target ? { target: f.target } : {}),
    ...(f.values ? { values: f.values } : {}),
    ...(f.min !== undefined ? { min: f.min } : {}),
    ...(f.max !== undefined ? { max: f.max } : {}),
    ...(f.doc ? { doc: f.doc } : {})
  }
}

const step = (s: ScenarioStep): ScenarioStepJson => ({
  action: s.action,
  ...(s.as ? { role: s.as.role } : {}),
  ...(s.as?.id ? { actor: s.as.id } : {}),
  ...(typeof s.target === "string" ? { target: s.target } : {}),
  ...(s.input ? { input: s.input } : {}),
  ...(s.after ? { after: s.after } : {}),
  expect: s.expect ?? "ok",
  ...(s.save ? { save: s.save } : {})
})

export const describe = (o: Ontology): OntologyJson => ({
  name: o.name,
  namespace: o.namespace,
  ...(o.version !== undefined ? { version: o.version } : {}),
  glossary: o.glossary,
  taxonomy: o.taxonomy,
  entities: Object.entries(o.entities).map(([name, e]) => ({
    name,
    ...(e.title ? { title: e.title } : {}),
    fields: Object.entries(e.fields).map(([n, f]) => field(n, f)),
    states: e.states,
    ...(e.initial ? { initial: e.initial } : {}),
    final: e.final ?? [],
    appendOnly: !!e.appendOnly
  })),
  roles: Object.entries(o.roles).map(([name, r]) => ({ name, description: r.description, ...(r.identity ? { identity: r.identity } : {}) })),
  actions: Object.entries(o.actions).map(([name, a]) => ({
    name,
    entity: a.entity,
    creates: !!a.creates,
    from: a.from ?? [],
    ...(a.to ? { to: a.to } : {}),
    writes: a.writes ?? {},
    by: a.by,
    description: a.description,
    input: Object.entries(a.input).map(([n, f]) => field(n, f)),
    guards: a.guards.map((g) => g.name),
    checks: a.guards.map((g) => ({ name: g.name, usesInput: !!g.usesInput, fails: (g.fails ?? []).map((r) => r.identifier) })),
    emits: a.emits ?? [],
    ...(a.ui ? { ui: a.ui } : {}),
    internal: !!a.internal
  })),
  constraints: o.constraints.map((c) => ({ ...c })),
  invariants: o.invariants.map((i) => ({
    name: i.name,
    description: i.description,
    over: i.over,
    ...(i.whenStates ? { whenStates: i.whenStates } : {}),
    ...(i.uses ? { uses: i.uses } : {})
  })),
  timers: Object.entries(o.timers).map(([name, t]) => ({
    name,
    entity: t.entity,
    state: t.state,
    description: t.description,
    actions: t.actions,
    ...(t.priority !== undefined ? { priority: t.priority } : {}),
    ...(t.uses ? { uses: t.uses } : {})
  })),
  parameters: o.parameters ?? {},
  seeds: Object.entries(o.seeds).map(([name, s]) => ({ name, description: s.description })),
  scenarios: o.scenarios.map((s) => ({
    name: s.name,
    description: s.description,
    seed: s.seed,
    steps: s.steps.map(step),
    then: (s.then ?? []).map((t) => t.name),
    covers: s.covers
  }))
})
