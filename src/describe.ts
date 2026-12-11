/**
 * The ontology as plain JSON: what the UIs, the agent and the docs read.
 * Fields are read off their Effect Schemas (`fieldInfo`); functions (guards,
 * effects, invariants) are reduced to their names and descriptions; the
 * server keeps the executable versions.
 */
import type { Ontology } from "./define.ts"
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

export interface OntologyJson {
  readonly name: string
  readonly namespace: string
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
    readonly ui?: { readonly label: string; readonly surfaces?: ReadonlyArray<string>; readonly tone?: string; readonly confirm?: string }
    readonly internal: boolean
  }>
  readonly constraints: ReadonlyArray<{ readonly name: string; readonly kind: string; readonly entity: string; readonly message: string }>
  readonly invariants: ReadonlyArray<{ readonly name: string; readonly description: string; readonly over: string }>
  readonly timers: ReadonlyArray<{ readonly name: string; readonly entity: string; readonly state: string; readonly description: string; readonly actions: ReadonlyArray<string> }>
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

export const describe = (o: Ontology): OntologyJson => ({
  name: o.name,
  namespace: o.namespace,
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
    ...(a.ui ? { ui: a.ui } : {}),
    internal: !!a.internal
  })),
  constraints: o.constraints.map((c) => ({ name: c.name, kind: c.kind, entity: c.entity, message: c.message })),
  invariants: o.invariants.map((i) => ({ name: i.name, description: i.description, over: i.over })),
  timers: Object.entries(o.timers).map(([name, t]) => ({ name, entity: t.entity, state: t.state, description: t.description, actions: t.actions }))
})
