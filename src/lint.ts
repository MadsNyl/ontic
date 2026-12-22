/**
 * The ladder lint: each layer may only use what the layers below define.
 *
 *   1 Glossary → 2 Taxonomy → 3 Relations → 4 Constraints → 5 Invariants → 6 Behaviour
 *
 * Errors break the build. Warnings show gaps (uncovered invariants, dead ends).
 */
import type { Ontology, Path } from "./define.ts"
import { fieldInfo } from "./fields.ts"

export interface Finding {
  readonly layer: 1 | 2 | 3 | 4 | 5 | 6 | 7
  readonly severity: "error" | "warning"
  readonly rule: string
  readonly message: string
}

/** The bookkeeping columns every entity table has (spec_version: append-only tables). */
export const RESERVED_COLUMNS: ReadonlyArray<string> = ["id", "created_at", "state", "state_entered_at", "created_seq", "spec_version"]

export const LAYER_NAMES = ["", "Glossary", "Taxonomy", "Relations", "Constraints", "Invariants", "Behaviour", "Scenarios"] as const

export const lint = (o: Ontology): Array<Finding> => {
  const out: Array<Finding> = []
  const err = (layer: Finding["layer"], rule: string, message: string) => out.push({ layer, severity: "error", rule, message })
  const warn = (layer: Finding["layer"], rule: string, message: string) => out.push({ layer, severity: "warning", rule, message })
  const g = o.glossary
  const term = (name: string) => g[name]

  // ---- 1. glossary
  const synonymOwner = new Map<string, string>()
  for (const [name, t] of Object.entries(g)) {
    if (!t.definition.trim()) err(1, "definition", `${name} has no definition`)
    for (const s of t.synonyms ?? []) {
      const key = s.toLowerCase()
      const owner = synonymOwner.get(key)
      if (owner && owner !== name && g[owner]?.kind === t.kind) warn(1, "ambiguousSynonym", `"${s}" is a synonym of both ${owner} and ${name}`)
      synonymOwner.set(key, name)
    }
  }

  // ---- 2. taxonomy
  const broader = o.taxonomy
  for (const [narrow, broad] of Object.entries(broader)) {
    if (!term(narrow)) err(2, "undefinedTerm", `Taxonomy uses ${narrow}, which is not in the glossary`)
    if (broad !== "Thing" && !term(broad)) err(2, "undefinedTerm", `Taxonomy uses ${broad}, which is not in the glossary`)
  }
  const chain = (name: string): Array<string> => {
    const seen: Array<string> = [name]
    let current = name
    while (current !== "Thing") {
      const next = broader[current]
      if (!next) return seen
      if (seen.includes(next)) {
        err(2, "cycle", `Taxonomy has a cycle: ${[...seen, next].join(" → ")}`)
        return seen
      }
      seen.push(next)
      current = next
    }
    return seen
  }
  for (const name of Object.keys(broader)) {
    const c = chain(name)
    if (c[c.length - 1] !== "Thing") err(2, "rootless", `${name} does not reach Thing (${c.join(" → ")})`)
  }
  for (const name of Object.keys(o.entities)) if (!broader[name]) err(2, "unplaced", `Entity ${name} is not placed in the taxonomy`)
  for (const name of Object.keys(o.roles)) if (!broader[name]) err(2, "unplaced", `Role ${name} is not placed in the taxonomy`)
  for (const [entity, def] of Object.entries(o.entities)) {
    const kind = def.fields["kind"] ? fieldInfo(def.fields["kind"]) : undefined
    if (kind?.kind === "enum") {
      for (const v of kind.values ?? []) {
        const name = term(v) ? v : term(`${v}${entity}`) ? `${v}${entity}` : undefined
        if (!name) err(2, "unclassified", `${entity}.kind value ${v} is not a glossary term`)
        else if (!chain(name).includes(entity)) err(2, "misclassified", `${entity}.kind value ${v} is not narrower than ${entity} in the taxonomy`)
      }
    }
  }

  // ---- 3. relations
  for (const [name, def] of Object.entries(o.entities)) {
    const t = term(name)
    if (!t) err(3, "undefinedTerm", `Entity ${name} is not in the glossary`)
    else if (t.kind !== "entity") err(3, "wrongKind", `${name} is defined as a ${t.kind}, not an entity`)
    for (const [field, schema] of Object.entries(def.fields)) {
      const f = fieldInfo(schema)
      if (f.kind === "ref" && !o.entities[f.target ?? ""]) err(3, "danglingRef", `${name}.${field} points to unknown entity ${f.target}`)
      if (f.kind === "enum" && (f.values?.length ?? 0) === 0) err(3, "emptyEnum", `${name}.${field} has no values`)
    }
    if (def.title && !def.fields[def.title]) err(3, "title", `${name} title ${def.title} is not a field`)
    // Columns Ontic keeps for itself in every entity table (and append-only ones): a field cannot be stored there.
    for (const field of Object.keys(def.fields)) {
      const column = field.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
      if (RESERVED_COLUMNS.includes(column)) err(3, "reservedColumn", `${name}.${field} would be stored in ${column}, a column Ontic keeps for itself in every table; rename the field`)
    }
    for (const s of def.states) {
      if (!term(s)) err(3, "undefinedTerm", `State ${name}.${s} is not in the glossary`)
      else if (term(s)!.kind !== "state") err(3, "wrongKind", `${s} is defined as a ${term(s)!.kind}, not a state`)
    }
    if (def.states.length > 0 && (!def.initial || !def.states.includes(def.initial))) err(3, "initial", `${name} has no valid initial state`)
    for (const s of def.final ?? []) if (!def.states.includes(s)) err(3, "final", `${name} final state ${s} is not a state`)
  }

  const checkPath = (layer: 4 | 5, entity: string, path: Path, what: string) => {
    let current = entity
    path.forEach((step, i) => {
      const schema = o.entities[current]?.fields[step]
      const f = schema ? fieldInfo(schema) : undefined
      if (step === "id" && i === path.length - 1) return
      if (!f) return err(layer, "path", `${what}: ${current} has no field ${step}`)
      if (i < path.length - 1) {
        if (f.kind !== "ref") return err(layer, "path", `${what}: ${current}.${step} is not a reference`)
        current = f.target!
      }
    })
  }
  const checkStates = (layer: 4 | 5, entity: string, states: ReadonlyArray<string> | undefined, what: string) => {
    for (const s of states ?? []) if (!o.entities[entity]?.states.includes(s)) err(layer, "state", `${what}: ${entity} has no state ${s}`)
  }

  // ---- 4. constraints
  const names = new Set<string>()
  for (const c of o.constraints) {
    if (names.has(c.name)) err(4, "duplicate", `Constraint ${c.name} is defined twice`)
    names.add(c.name)
    if (!o.entities[c.entity]) {
      err(4, "entity", `Constraint ${c.name} is about unknown entity ${c.entity}`)
      continue
    }
    const fields = o.entities[c.entity]!.fields
    switch (c.kind) {
      case "unique":
        for (const f of c.fields) if (!fields[f]) err(4, "field", `${c.name}: ${c.entity} has no field ${f}`)
        checkStates(4, c.entity, c.whenStates, c.name)
        break
      case "noOverlap":
        checkPath(4, c.entity, c.key, c.name)
        for (const f of [c.start, c.end]) if (!fields[f] || fieldInfo(fields[f]).kind !== "time") err(4, "field", `${c.name}: ${c.entity}.${f} is not a time`)
        checkStates(4, c.entity, c.whenStates, c.name)
        break
      case "disjoint":
        checkPath(4, c.entity, c.left, c.name)
        checkPath(4, c.entity, c.right, c.name)
        checkStates(4, c.entity, c.whenStates, c.name)
        break
      case "ordered":
        for (const f of [c.before, c.after]) if (!fields[f]) err(4, "field", `${c.name}: ${c.entity} has no field ${f}`)
        break
    }
  }

  // ---- 5. invariants
  for (const inv of o.invariants) {
    if (names.has(inv.name)) err(5, "duplicate", `Rule ${inv.name} is defined twice`)
    names.add(inv.name)
    if (!o.entities[inv.over]) err(5, "entity", `Invariant ${inv.name} is over unknown entity ${inv.over}`)
    checkStates(5, inv.over, inv.whenStates, inv.name)
    if (!inv.description.trim()) err(5, "description", `Invariant ${inv.name} has no description`)
  }

  // Parameters a rule or timer says it reads must exist (a misspelt name would hide a change from the diff).
  const parameterNames = new Set(Object.keys(o.parameters ?? {}))
  for (const inv of o.invariants) for (const k of inv.uses ?? []) if (!parameterNames.has(k)) err(5, "uses", `Invariant ${inv.name} uses unknown parameter ${k}`)
  for (const [name, t] of Object.entries(o.timers)) for (const k of t.uses ?? []) if (!parameterNames.has(k)) err(6, "uses", `Timer ${name} uses unknown parameter ${k}`)

  // ---- 6. behaviour
  for (const [name, r] of Object.entries(o.roles)) {
    if (!term(name)) err(6, "undefinedTerm", `Role ${name} is not in the glossary`)
    if (r.identity && !o.entities[r.identity]) err(6, "identity", `Role ${name} identity ${r.identity} is not an entity`)
  }
  const labels = new Map<string, string>()
  const refusalTags = new Map<string, unknown>()
  const outgoing = new Map<string, Set<string>>()
  const incoming = new Map<string, Set<string>>()
  const mark = (m: Map<string, Set<string>>, k: string, v: string) => m.set(k, (m.get(k) ?? new Set()).add(v))
  for (const [name, a] of Object.entries(o.actions)) {
    const t = term(name)
    if (!t) err(6, "undefinedTerm", `Action ${name} is not in the glossary`)
    else if (t.kind !== "action") err(6, "wrongKind", `${name} is defined as a ${t.kind}, not an action`)
    const def = o.entities[a.entity]
    if (!def) {
      err(6, "entity", `Action ${name} acts on unknown entity ${a.entity}`)
      continue
    }
    for (const s of [...(a.from ?? []), ...(a.to ? [a.to] : [])]) if (!def.states.includes(s)) err(6, "state", `${name}: ${a.entity} has no state ${s}`)
    if (a.creates && a.from) err(6, "creates", `${name} creates a ${a.entity}, so it cannot have from-states`)
    for (const role of a.by) if (!o.roles[role]) err(6, "role", `${name} is allowed for unknown role ${role}`)
    if (!a.internal && a.by.length === 0) err(6, "nobody", `${name} is not internal but nobody may run it`)
    if (a.ui) {
      const key = `${a.entity}:${a.ui.label}`
      if (labels.has(key)) err(6, "label", `${name} and ${labels.get(key)} share the label "${a.ui.label}"`)
      labels.set(key, name)
    }
    for (const service of a.emits ?? []) if (!o.services?.[service]) err(6, "emits", `${name} emits to unknown service ${service}`)
    for (const g of a.guards) {
      for (const cls of g.fails ?? []) {
        const owner = refusalTags.get(cls.identifier)
        if (owner && owner !== cls) err(6, "refusal", `Two different refusals are tagged ${cls.identifier}`)
        refusalTags.set(cls.identifier, cls)
      }
    }
    for (const [field, schema] of Object.entries(a.input)) {
      const f = fieldInfo(schema)
      if (f.kind === "ref" && !o.entities[f.target ?? ""]) err(6, "input", `${name}.${field} points to unknown entity ${f.target}`)
    }
    for (const from of a.from ?? (a.creates ? [] : def.states)) mark(outgoing, `${a.entity}.${from}`, name)
    if (a.to) mark(incoming, `${a.entity}.${a.to}`, name)
    for (const [entity, states] of Object.entries(a.writes ?? {})) {
      const target = o.entities[entity]
      if (!target) {
        err(6, "writes", `${name} writes unknown entity ${entity}`)
        continue
      }
      for (const st of states) {
        if (!target.states.includes(st)) err(6, "writes", `${name} writes ${entity}.${st}, which is not a state`)
        mark(incoming, `${entity}.${st}`, name)
        for (const from of target.states) if (from !== st && !(target.final ?? []).includes(from)) mark(outgoing, `${entity}.${from}`, `writes:${name}`)
      }
    }
  }
  for (const [name, t] of Object.entries(o.timers)) {
    const def = o.entities[t.entity]
    if (!def) {
      err(6, "timer", `Timer ${name} is on unknown entity ${t.entity}`)
      continue
    }
    if (!def.states.includes(t.state)) err(6, "timer", `Timer ${name}: ${t.entity} has no state ${t.state}`)
    for (const an of t.actions) {
      const a = o.actions[an]
      if (!a) err(6, "timer", `Timer ${name} runs unknown action ${an}`)
      else if (a.entity !== t.entity) err(6, "timer", `Timer ${name} on ${t.entity} runs ${an}, which acts on ${a.entity}`)
      else if (a.from && !a.from.includes(t.state)) err(6, "timer", `Timer ${name} fires in ${t.state} but ${an} needs ${a.from.join("/")}`)
    }
    mark(outgoing, `${t.entity}.${t.state}`, `timer:${name}`)
  }
  for (const [entity, def] of Object.entries(o.entities)) {
    for (const s of def.states) {
      const isFinal = (def.final ?? []).includes(s)
      const outs = [...(outgoing.get(`${entity}.${s}`) ?? [])].filter((a) => a.startsWith("timer:") || a.startsWith("writes:") || !!o.actions[a]?.to)
      if (!isFinal && outs.length === 0) warn(6, "deadEnd", `${entity}.${s} is not final but nothing leads out of it`)
      if (isFinal && (outgoing.get(`${entity}.${s}`)?.size ?? 0) > 0) {
        const leaving = [...outgoing.get(`${entity}.${s}`)!].filter((a) => o.actions[a]?.to && o.actions[a]?.to !== s)
        if (leaving.length > 0) err(6, "finalLeaks", `${entity}.${s} is final but ${leaving.join(", ")} lead out of it`)
      }
    }
  }

  for (const [entity, def] of Object.entries(o.entities)) {
    for (const s of def.states) {
      if (s !== def.initial && !incoming.get(`${entity}.${s}`)) warn(6, "unreachable", `Nothing moves ${entity} into ${s}`)
    }
  }

  // ---- 7. scenarios and coverage
  const rules = new Set([...o.constraints.map((c) => c.name), ...o.invariants.map((i) => i.name)])
  const known = new Set([...rules, ...Object.keys(o.actions), ...Object.keys(o.timers)])
  const covered = new Map<string, string>()
  for (const s of o.scenarios) {
    if (!o.seeds[s.seed]) err(7, "seed", `Scenario "${s.name}" uses unknown seed ${s.seed}`)
    for (const step of s.steps) if (step.action !== "tick" && !o.actions[step.action]) err(7, "action", `Scenario "${s.name}" runs unknown action ${step.action}`)
    for (const c of s.covers) {
      if (!known.has(c)) err(7, "covers", `Scenario "${s.name}" claims to cover unknown rule ${c}`)
      if (!covered.has(c)) covered.set(c, s.name)
    }
  }
  const declared = o.uncovered ?? {}
  for (const [r, reason] of Object.entries(declared)) {
    if (!reason.trim()) err(7, "uncovered", `uncovered.${r} gives no reason`)
    if (!rules.has(r)) err(7, "uncovered", `uncovered names unknown rule ${r}`)
    else if (covered.has(r)) warn(7, "uncovered", `${r} is declared uncovered, but scenario "${covered.get(r)}" covers it: remove it from uncovered`)
  }
  for (const r of rules) if (!covered.has(r) && !(r in declared)) warn(7, "uncovered", `No scenario covers ${r}`)
  return out
}
