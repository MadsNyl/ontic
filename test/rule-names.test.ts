/**
 * Adoption feedback F (Snaddr): the rule names the interpreter's own checks
 * use are exported (BuiltInRule) and are what refusals carry, so an
 * application can map them without string literals.
 */
import { describe, expect, it } from "vitest"
import { BuiltInRule, buildSeed, builders, entity, execute, f, type Ontology, System } from "./lib.ts"

const entities = {
  Box: entity({ fields: { owner: f.ref("Person"), items: f.int({ min: 0 }) }, states: ["Open", "Closed"], initial: "Open" }),
  Person: entity({ fields: { name: f.text() } })
}
const { action } = builders<typeof entities>()
const spec: Ontology = {
  name: "Boxes", namespace: "urn:boxes:", version: 1, glossary: {}, taxonomy: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [],
  roles: { Owner: { description: "", identity: "Person" }, Clerk: { description: "" } },
  seeds: { s: { description: "", now: 0, build: (w) => {
    const p = w.create("Person", { name: "Ann" })
    return { person: p.id, box: w.create("Box", { owner: p.id, items: 0 }).id, closed: w.create("Box", { owner: p.id, items: 0 }, { state: "Closed" }).id }
  } } },
  actions: {
    put: action({ entity: "Box", from: ["Open"], by: ["Owner"], description: "", input: { count: f.int({ min: 1 }) } }),
    seal: action({ entity: "Box", from: ["Open"], to: "Closed", by: [], internal: true, description: "" }),
    stray: action({ entity: "Box", from: ["Open"], by: ["Clerk"], description: "", effect: ({ world, target }) => world.update("Box", target.id, { state: "Closed" }) }),
    boom: action({ entity: "Box", by: ["Clerk"], description: "", effect: () => { throw new Error("boom") } })
  }
}
const { store, names } = buildSeed(spec, spec.seeds["s"]!)
const rules = (action: string, actor: { readonly role: string; readonly id?: string }, target?: string, input?: Record<string, unknown>) => {
  const r = execute(spec, store, { action, actor, target, input, now: 0 })
  return r.ok ? [] : r.violations.map((v) => `${v.layer}:${v.rule}`)
}

describe("built-in rule names (feedback F)", () => {
  it("are what the interpreter's own refusals carry", () => {
    expect(rules("nothing", System)).toEqual([`action:${BuiltInRule.unknownAction}`])
    expect(rules("put", { role: "Clerk" }, names["box"], { count: 1 })).toContain(`role:${BuiltInRule.by}`)
    expect(rules("seal", { role: "Clerk" }, names["box"])).toContain(`role:${BuiltInRule.internal}`)
    expect(rules("put", { role: "Owner", id: "nobody" }, names["box"], { count: 1 })).toContain(`role:${BuiltInRule.identity}`)
    expect(rules("put", { role: "Owner", id: names["person"]! }, undefined, { count: 1 })).toContain(`input:${BuiltInRule.target}`)
    expect(rules("put", { role: "Owner", id: names["person"]! }, names["closed"], { count: 1 })).toEqual([`state:${BuiltInRule.state("Box", "Closed")}`])
    expect(rules("put", { role: "Owner", id: names["person"]! }, names["box"], { count: 0 })).toEqual([`input:${BuiltInRule.input("count")}`])
    expect(rules("stray", { role: "Clerk" }, names["box"])).toEqual([`action:${BuiltInRule.writes("stray")}`])
    expect(rules("boom", { role: "Clerk" }, names["box"])).toEqual([`action:${BuiltInRule.crash}`])
  })
})
