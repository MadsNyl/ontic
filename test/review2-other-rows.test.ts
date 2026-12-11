/**
 * Confirming review, item 14: an effect may move another row of its own
 * entity. The diagram does not limit that write to the action's from-states
 * (the other row can be in any open state), and coverage counts it as a
 * write, never as the action's own move.
 */
import { describe, expect, it } from "vitest"
import { builders, entity, f, type Ontology, replay, toMermaid } from "./lib.ts"

const entities = { Recipe: entity({ fields: { title: f.text(), series: f.text() }, states: ["Draft", "Published", "Archived"], initial: "Draft", final: ["Archived"] }) }
const { action } = builders<typeof entities>()
const spec: Ontology = {
  name: "Recipes", namespace: "urn:recipes:", version: 1, glossary: {}, taxonomy: {}, roles: { Author: { description: "" } }, entities, constraints: [], invariants: [], timers: {}, scenarios: [],
  seeds: { two: { description: "", now: 0, build: (w) => ({ a: w.create("Recipe", { title: "A", series: "s" }).id, b: w.create("Recipe", { title: "B", series: "s" }).id }) } },
  actions: {
    // Publishing one recipe of a series publishes its drafts too.
    publish: action({
      entity: "Recipe", from: ["Draft"], to: "Published", by: ["Author"], description: "", writes: { Recipe: ["Published"] },
      effect: ({ world, target }) => {
        for (const r of world.where("Recipe", (x) => x.series === target.series && x.id !== target.id && x.state === "Draft")) world.update("Recipe", r.id, { state: "Published" })
      }
    }),
    // Retiring a published recipe archives the rest of its series, whatever state they are in.
    retire: action({
      entity: "Recipe", from: ["Published"], by: ["Author"], description: "", writes: { Recipe: ["Archived"] },
      effect: ({ world, target }) => {
        for (const r of world.where("Recipe", (x) => x.series === target.series && x.id !== target.id)) world.update("Recipe", r.id, { state: "Archived" })
      }
    })
  }
}

describe("writes to other rows of the same entity (review 2, item 14)", () => {
  it("the diagram draws them from every open state, not only the action's from-states", () => {
    const mermaid = toMermaid(spec)
    expect(mermaid).toContain("Draft --> Archived: retire (may write)")
    expect(mermaid).toContain("Published --> Archived: retire (may write)")
  })

  it("a write to the action's own to-state is drawn from the states outside its from (review 3, item 5)", () => {
    const states = { Doc: entity({ fields: { series: f.text() }, states: ["Draft", "Review", "Published"], initial: "Draft" }) }
    const a = builders<typeof states>().action
    const o: Ontology = {
      ...spec, entities: states, seeds: {},
      actions: {
        // Publishing a reviewed doc publishes the rest of its series, drafts included.
        publish: a({
          entity: "Doc", from: ["Review"], to: "Published", by: ["Author"], description: "", writes: { Doc: ["Published"] },
          effect: ({ world, target }) => {
            for (const r of world.where("Doc", (x) => x.series === target.series && x.id !== target.id)) world.update("Doc", r.id, { state: "Published" })
          }
        })
      }
    }
    const mermaid = toMermaid(o)
    expect(mermaid).toContain("Review --> Published: publish\n")
    expect(mermaid).toContain("Draft --> Published: publish (may write)")
    expect(mermaid).not.toContain("Review --> Published: publish (may write)")
  })

  it("coverage counts the target's transition as a move and the other row's as a write", () => {
    const r = replay(spec, { name: "t", seed: "two", steps: [{ kind: "act", action: "publish", actor: { role: "Author" }, target: "recipe-1" }] })
    expect(r.coverage.has("move:Recipe:Draft>Published")).toBe(true)
    expect(r.coverage.has("write:publish:Recipe>Published")).toBe(true)
  })
})
