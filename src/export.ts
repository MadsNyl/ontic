// @effect-diagnostics globalDate:off
/**
 * The ontology in the standard formats the talk names, plus docs for people
 * and coding agents. Everything here is derived; nothing is maintained by hand.
 *
 *   SKOS (Turtle)   layers 1–2: concepts, labels, synonyms, broader
 *   RDFS + OWL      layers 3–4: classes, properties, domain/range, functional, oneOf
 *   SHACL           layers 3–5: node shapes, sh:in, sh:maxCount, sh:lessThan, and
 *                   SPARQL-based shapes for what plain SHACL cannot say
 *   GLOSSARY.md     for coding agents (the convention Effect's own repos use)
 *   Mermaid         one state diagram per entity
 */
import type { Ontology } from "./define.ts"
import { fieldInfo } from "./fields.ts"

const local = (name: string) => `:${name}`
const literal = (s: string, lang = "en") => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"@${lang}`
const xsd: Record<string, string> = { text: "xsd:string", ref: "", int: "xsd:integer", money: "xsd:integer", time: "xsd:dateTime", bool: "xsd:boolean", enum: "xsd:string" }

const prefixes = (o: Ontology) => [
  `@prefix : <${o.namespace}> .`,
  `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .`,
  `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .`,
  `@prefix owl: <http://www.w3.org/2002/07/owl#> .`,
  `@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .`,
  `@prefix skos: <http://www.w3.org/2004/02/skos/core#> .`,
  `@prefix sh: <http://www.w3.org/ns/shacl#> .`,
  `@prefix schema: <https://schema.org/> .`,
  ``
]

export const toTurtle = (o: Ontology): string => {
  const out = prefixes(o)
  out.push(`${local("Scheme")} a skos:ConceptScheme ; skos:prefLabel ${literal(o.name)} .`, ``)
  // Layers 1–2: SKOS
  for (const [name, t] of Object.entries(o.glossary)) {
    const lines = [`${local(name)} a skos:Concept`, `  skos:inScheme :Scheme`, `  skos:prefLabel ${literal(t.labels?.en ?? name)}`, `  skos:definition ${literal(t.definition)}`]
    for (const [lang, label] of Object.entries(t.labels ?? {})) if (lang !== "en") lines.push(`  skos:prefLabel ${literal(label, lang)}`)
    for (const s of t.synonyms ?? []) lines.push(`  skos:altLabel ${literal(s)}`)
    const broader = o.taxonomy[name]
    if (broader && broader !== "Thing") lines.push(`  skos:broader ${local(broader)}`)
    if (t.vocab) lines.push(`  skos:closeMatch ${t.vocab}`)
    out.push(lines.join(" ;\n") + " .", ``)
  }
  // Layer 3: RDFS classes and properties; layer 4: OWL characteristics
  for (const [entity, def] of Object.entries(o.entities)) {
    const broader = o.taxonomy[entity]
    out.push(`${local(entity)} a owl:Class${broader && o.entities[broader] ? ` ; rdfs:subClassOf ${local(broader)}` : ""} .`)
    if (def.states.length > 0) {
      out.push(`${local(`${entity}State`)} a owl:Class ; owl:oneOf ( ${def.states.map((s) => local(`${entity}_${s}`)).join(" ")} ) .`)
      out.push(`${local(`${entity}.state`)} a owl:ObjectProperty, owl:FunctionalProperty ; rdfs:domain ${local(entity)} ; rdfs:range ${local(`${entity}State`)} .`)
    }
    for (const [field, schema] of Object.entries(def.fields)) {
      const f = fieldInfo(schema)
      const p = local(`${entity}.${field}`)
      if (f.kind === "ref") {
        out.push(`${p} a owl:ObjectProperty${f.optional ? "" : ", owl:FunctionalProperty"} ; rdfs:domain ${local(entity)} ; rdfs:range ${local(f.target!)} .`)
      } else {
        out.push(`${p} a owl:DatatypeProperty, owl:FunctionalProperty ; rdfs:domain ${local(entity)} ; rdfs:range ${xsd[f.kind]} .`)
      }
    }
    out.push(``)
  }
  return out.join("\n")
}

const path = (entity: string, steps: ReadonlyArray<string>) =>
  steps.length === 1 ? local(`${entity}.${steps[0]}`) : `( ${steps.map((s, i) => local(`${i === 0 ? entity : "?"}.${s}`)).join(" ")} )`

export const toShacl = (o: Ontology): string => {
  const out = prefixes(o)
  for (const [entity, def] of Object.entries(o.entities)) {
    const props: Array<string> = []
    if (def.states.length) props.push(`  sh:property [ sh:path ${local(`${entity}.state`)} ; sh:minCount 1 ; sh:maxCount 1 ; sh:in ( ${def.states.map((s) => local(`${entity}_${s}`)).join(" ")} ) ]`)
    for (const [field, schema] of Object.entries(def.fields)) {
      const f = fieldInfo(schema)
      const parts = [`sh:path ${local(`${entity}.${field}`)}`, `sh:maxCount 1`]
      if (!f.optional) parts.push(`sh:minCount 1`)
      if (f.kind === "ref") parts.push(`sh:class ${local(f.target!)}`)
      else parts.push(`sh:datatype ${xsd[f.kind]}`)
      if (f.kind === "enum") parts.push(`sh:in ( ${(f.values ?? []).map((v) => `"${v}"^^xsd:string`).join(" ")} )`)
      if (f.min !== undefined) parts.push(`sh:minInclusive ${f.min}`)
      if (f.max !== undefined) parts.push(`sh:maxInclusive ${f.max}`)
      props.push(`  sh:property [ ${parts.join(" ; ")} ]`)
    }
    for (const c of o.constraints.filter((c) => c.entity === entity)) {
      if (c.kind === "ordered") props.push(`  sh:property [ sh:path ${local(`${entity}.${c.before}`)} ; sh:lessThan ${local(`${entity}.${c.after}`)} ; sh:message ${literal(c.message)} ]`)
    }
    out.push(`${local(`${entity}Shape`)} a sh:NodeShape ;\n  sh:targetClass ${local(entity)} ;\n${props.join(" ;\n")} .`, ``)
  }
  // What plain SHACL cannot say becomes SPARQL-based constraints (sh:select).
  const iri = (name: string) => `<${o.namespace}${name}>`
  const pathOf = (entity: string, steps: ReadonlyArray<string>) => {
    let current = entity
    return steps.map((step) => {
      const p = iri(`${current}.${step}`)
      const f = o.entities[current]?.fields[step]
      current = (f ? fieldInfo(f).target : undefined) ?? current
      return p
    }).join("/")
  }
  const stateFilter = (entity: string, v: string, states?: ReadonlyArray<string>) =>
    states ? `${v} ${iri(`${entity}.state`)} ?${v.slice(1)}State . FILTER(?${v.slice(1)}State IN (${states.map((s) => iri(`${entity}_${s}`)).join(", ")})) ` : ""
  const sparql = (name: string, entity: string, message: string, select: string) =>
    `${local(`${name}Shape`)} a sh:NodeShape ;\n  sh:targetClass ${local(entity)} ;\n  sh:sparql [ sh:message ${literal(message)} ; sh:select """${select}""" ] .`
  for (const c of o.constraints) {
    const when = "whenStates" in c ? c.whenStates : undefined
    if (c.kind === "unique") {
      const same = c.fields.map((f, i) => `$this ${iri(`${c.entity}.${f}`)} ?v${i} . ?other ${iri(`${c.entity}.${f}`)} ?v${i} .`).join(" ")
      out.push(sparql(c.name, c.entity, c.message, `SELECT $this WHERE { ?other a ${iri(c.entity)} . ${same} ${stateFilter(c.entity, "$this", when)}${stateFilter(c.entity, "?other", when)}FILTER(?other != $this) }`), ``)
    } else if (c.kind === "noOverlap") {
      const key = pathOf(c.entity, c.key)
      const s = iri(`${c.entity}.${c.start}`), e = iri(`${c.entity}.${c.end}`)
      out.push(sparql(c.name, c.entity, c.message, `SELECT $this WHERE { ?other a ${iri(c.entity)} . $this ${key} ?k . ?other ${key} ?k . $this ${s} ?s1 ; ${e} ?e1 . ?other ${s} ?s2 ; ${e} ?e2 . ${stateFilter(c.entity, "$this", when)}${stateFilter(c.entity, "?other", when)}FILTER(?other != $this && ?s1 < ?e2 && ?s2 < ?e1) }`), ``)
    } else if (c.kind === "disjoint") {
      out.push(sparql(c.name, c.entity, c.message, `SELECT $this WHERE { $this ${pathOf(c.entity, c.left)} ?x . $this ${pathOf(c.entity, c.right)} ?x . ${stateFilter(c.entity, "$this", when)}}`), ``)
    }
  }
  // Layer 5 invariants are executable TypeScript; they are listed, not encoded.
  for (const inv of o.invariants) {
    out.push(`${local(`${inv.name}Rule`)} a rdfs:Resource ; rdfs:label "${inv.name}" ; rdfs:comment ${literal(`Layer 5 invariant over ${inv.over}: ${inv.description}`)} .`, ``)
  }
  return out.join("\n")
}

const PLURAL: Record<string, string> = { entity: "Entities", concept: "Concepts", role: "Roles", state: "States", action: "Actions", attribute: "Attributes" }
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ")

/**
 * The glossary as Markdown, for people and coding agents: every term by kind,
 * with its definition, broader term, synonyms and labels in every language;
 * actions with the roles that may run them and their states; states with the
 * entities that have them.
 */
export const toGlossaryMarkdown = (o: Ontology): string => {
  const lines = [`# ${o.name} glossary`, ``, `Generated from the ontology (layers 1 and 2). Do not edit; change the spec's glossary.`, ``]
  const labels = (name: string) => Object.entries(o.glossary[name]?.labels ?? {}).map(([lang, label]) => `${lang}: ${label}`).join(", ")
  const owners = (state: string) => Object.entries(o.entities).filter(([, e]) => e.states.includes(state)).map(([n]) => n).join(", ")
  const moves = (name: string) => {
    const a = o.actions[name]
    if (!a) return ""
    const from = a.creates ? "new" : a.from ? a.from.join(", ") : "any state"
    const to = a.to ?? (a.creates ? (o.entities[a.entity]?.initial ?? "") : "")
    return `${a.entity}: ${to ? `${from} → ${to}` : from}`
  }
  const roles = (name: string) => {
    const a = o.actions[name]
    return !a ? "" : a.internal ? "System (internal)" : a.by.join(", ")
  }
  const kinds = ["entity", "concept", "role", "state", "action", "attribute"] as const
  for (const kind of kinds) {
    const terms = Object.entries(o.glossary).filter(([, t]) => t.kind === kind)
    if (!terms.length) continue
    lines.push(`## ${PLURAL[kind]}`, ``)
    if (kind === "action") {
      lines.push(`| Term | Definition | Run by | States | Also called | Labels |`, `|---|---|---|---|---|---|`)
      for (const [name, t] of terms) lines.push(`| **${name}** | ${cell(t.definition)} | ${roles(name)} | ${moves(name)} | ${(t.synonyms ?? []).join(", ")} | ${labels(name)} |`)
    } else if (kind === "state") {
      lines.push(`| Term | Definition | Of | Also called | Labels |`, `|---|---|---|---|---|`)
      for (const [name, t] of terms) lines.push(`| **${name}** | ${cell(t.definition)} | ${owners(name)} | ${(t.synonyms ?? []).join(", ")} | ${labels(name)} |`)
    } else {
      lines.push(`| Term | Definition | Broader | Also called | Labels |`, `|---|---|---|---|---|`)
      for (const [name, t] of terms) lines.push(`| **${name}** | ${cell(t.definition)} | ${o.taxonomy[name] ?? ""} | ${(t.synonyms ?? []).join(", ")} | ${labels(name)} |`)
    }
    lines.push(``)
  }
  return lines.join("\n")
}

/**
 * One state diagram per entity. Plain edges are what the spec states: an
 * action's from-states (every state it can leave, when it names none) to its
 * `to`, and a same-state edge for an action that keeps its target's state (an
 * edit). Edges labelled "(may write)" are states an effect may write
 * (`writes`): which rows it moves, and from which state, is the effect's
 * decision, so they are possible destinations, not certain transitions. One
 * is left out only where the action's own plain edge already draws it.
 */
export const toMermaid = (o: Ontology): string => {
  const out: Array<string> = [`# ${o.name} state machines`, ``, `Generated from layer 6. Edges are actions (⏱ internal: timers and cascades); "(may write)" marks a state an effect may write.`, ``]
  for (const [entity, def] of Object.entries(o.entities)) {
    if (def.states.length === 0) continue
    const open = def.states.filter((s) => !(def.final ?? []).includes(s))
    const edges = new Set<string>()
    out.push(`## ${entity}`, ``, "```mermaid", "stateDiagram-v2", `  [*] --> ${def.initial}`)
    for (const [name, a] of Object.entries(o.actions)) {
      const label = `${a.internal ? "⏱ " : ""}${name}`
      const moves = a.entity === entity && !a.creates ? a.from ?? (a.to ? def.states.filter((s) => s !== a.to && !(def.final ?? []).includes(s)) : def.states) : []
      for (const from of moves) edges.add(`  ${from} --> ${a.to ?? from}: ${label}`)
      for (const st of a.writes?.[entity] ?? []) {
        // The effect may write any row of the entity, not only its target: from every open state (and the target's),
        // except where the plain edge of the action's own move already says it.
        const froms = a.entity === entity && !a.creates ? [...new Set([...open, ...(a.from ?? [])])] : open
        for (const from of froms) if (from !== st && !(a.to === st && moves.includes(from))) edges.add(`  ${from} --> ${st}: ${label} (may write)`)
      }
    }
    out.push(...edges)
    for (const s of def.final ?? []) out.push(`  ${s} --> [*]`)
    out.push("```", ``)
  }
  return out.join("\n")
}

/** A world as RDF instance data, so standard SHACL tools can validate it. */
export const worldToTurtle = (o: Ontology, store: { readonly tables: ReadonlyMap<string, ReadonlyMap<string, Record<string, unknown>>> }): string => {
  const out = prefixes(o)
  const iso = (ms: number) => `"${new Date(ms).toISOString()}"^^xsd:dateTime`
  for (const [entity, rows] of store.tables) {
    const def = o.entities[entity]!
    for (const row of rows.values()) {
      const lines = [`${local(`r_${row["id"]}`)} a ${local(entity)}`]
      if (def.states.length) lines.push(`  ${local(`${entity}.state`)} ${local(`${entity}_${row["state"]}`)}`)
      for (const [field, schema] of Object.entries(def.fields)) {
        const f = fieldInfo(schema)
        const v = row[field]
        if (v === undefined || v === null) continue
        const value =
          f.kind === "ref" ? local(`r_${v}`) :
          f.kind === "time" ? iso(v as number) :
          f.kind === "int" || f.kind === "money" ? `"${v}"^^xsd:integer` :
          f.kind === "bool" ? `"${v}"^^xsd:boolean` :
          `"${String(v).replace(/"/g, '\\"')}"^^xsd:string`
        lines.push(`  ${local(`${entity}.${field}`)} ${value}`)
      }
      out.push(lines.join(" ;\n") + " .")
    }
  }
  return out.join("\n")
}
