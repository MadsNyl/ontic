/**
 * QA round 6 (F142): a snapshot is validated against the whole snapshot
 * format (an Effect Schema), nested values included, before it is hashed or used.
 */
import { describe, expect, it } from "vitest"
import { entity, f, type Ontology, snapshot, snapshotFindings } from "./lib.ts"

const o: Ontology = {
  name: "Format", namespace: "urn:format:", version: 1, glossary: {}, taxonomy: {}, roles: {},
  entities: { Thing: entity({ fields: { label: f.text(), kind: f.enum(["a", "b"]) } }) },
  constraints: [{ kind: "unique", name: "oneLabel", entity: "Thing", fields: ["label"], message: "taken" }],
  invariants: [], actions: {}, timers: {}, scenarios: [], seeds: {}
}
const good = snapshot(o)

describe("the snapshot format (QA5 F129, QA6 F142)", () => {
  it("accepts a snapshot as written", () => {
    expect(snapshotFindings(JSON.parse(JSON.stringify(good)))).toEqual([])
  })

  for (const [what, edit] of [
    ["a field's values that are not a list", (s: any) => (s.entities[0].fields.find((x: any) => x.name === "kind").values = 42)],
    ["a field kind the format does not have", (s: any) => (s.entities[0].fields[0].kind = "blob")],
    ["a constraint's fields that are not a list", (s: any) => (s.constraints[0].fields = "label")],
    ["a parameter that is an object", (s: any) => (s.parameters = { p: { nested: true } })]
  ] as const) {
    it(`refuses ${what}, without throwing`, () => {
      const bad = JSON.parse(JSON.stringify(good))
      edit(bad)
      let findings: Array<string> = []
      expect(() => (findings = snapshotFindings(bad))).not.toThrow()
      expect(findings.join("; ")).toMatch(/v1 is malformed/)
    })
  }
})
