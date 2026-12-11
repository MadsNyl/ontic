/**
 * Adoption feedback A and B (Snaddr): state diagrams draw only real
 * transitions (a state an effect may write is labelled so, same-state edits
 * are self-edges), and the glossary export is a usable reference.
 */
import { describe, expect, it } from "vitest"
import { builders, entity, f, type Ontology, toGlossaryMarkdown, toMermaid } from "./lib.ts"
import { library } from "./support.ts"

const entities = { Recipe: entity({ fields: { title: f.text() }, states: ["Draft", "Published", "Revising", "Archived"], initial: "Draft", final: ["Archived"] }) }
const { action } = builders<typeof entities>()
const recipes: Ontology = {
  name: "Recipes", namespace: "urn:recipes:", version: 1,
  glossary: {
    Recipe: { kind: "entity", definition: "A dish.", labels: { en: "Recipe", da: "Opskrift", de: "Rezept" } },
    Draft: { kind: "state", definition: "Being written." }, Published: { kind: "state", definition: "Public." },
    Revising: { kind: "state", definition: "Changed after publishing." }, Archived: { kind: "state", definition: "Gone." },
    Author: { kind: "role", definition: "Writes recipes." },
    edit: { kind: "action", definition: "Change a recipe." }, publish: { kind: "action", definition: "Make it public." }, archive: { kind: "action", definition: "Retire it." }
  },
  taxonomy: { Recipe: "Thing", Author: "Thing" },
  entities, roles: { Author: { description: "" } }, constraints: [], invariants: [], timers: {}, scenarios: [], seeds: {},
  actions: {
    // An edit keeps a draft a draft; editing a published recipe may move it to Revising (the effect decides).
    edit: action({ entity: "Recipe", from: ["Draft", "Published"], by: ["Author"], description: "", writes: { Recipe: ["Revising"] }, effect: ({ world, target }) => { if (target.state === "Published") world.update("Recipe", target.id, { state: "Revising" }) } }),
    publish: action({ entity: "Recipe", from: ["Draft", "Revising"], to: "Published", by: ["Author"], description: "" }),
    // No from-states: it can archive from anywhere.
    archive: action({ entity: "Recipe", to: "Archived", by: ["Author"], description: "" })
  }
}

describe("state diagrams (feedback A)", () => {
  const mermaid = toMermaid(recipes)
  it("draws same-state edits as self-edges", () => {
    expect(mermaid).toContain("Draft --> Draft: edit")
    expect(mermaid).toContain("Published --> Published: edit")
  })
  it("labels a state an effect may write, and does not draw it as a plain transition", () => {
    expect(mermaid).toContain("Published --> Revising: edit (may write)")
    expect(mermaid).not.toMatch(/Draft --> Revising: edit(?! \(may write\))/)
    expect(mermaid).not.toContain("(effect)")
  })
  it("draws an action without from-states from every state it can leave", () => {
    for (const s of ["Draft", "Published", "Revising"]) expect(mermaid).toContain(`${s} --> Archived: archive`)
  })
})

describe("the glossary export (feedback B)", () => {
  const md = toGlossaryMarkdown(recipes)
  it("pluralises its headings", () => {
    expect(md).toContain("## Entities")
    expect(md).not.toContain("Entitys")
    expect(md).toContain("## Actions")
  })
  it("shows actions' roles and states, states' entities, and every label", () => {
    expect(md).toMatch(/\*\*publish\*\*.*Author.*Draft, Revising → Published/)
    expect(md).toMatch(/\*\*archive\*\*.*any state → Archived/)
    expect(md).toMatch(/\*\*Revising\*\*.*Recipe/)
    expect(md).toMatch(/\*\*Recipe\*\*.*da: Opskrift.*de: Rezept/)
  })
  it("still covers the library", () => {
    expect(toGlossaryMarkdown(library)).toMatch(/\*\*checkOut\*\*.*Librarian/)
  })
})
