/**
 * Issue #9: a rule no scenario can break (only setup data could) is declared
 * in `uncovered` with the reason, instead of a scenario written to silence
 * the coverage warning. The declaration stays honest: a reason is required,
 * the rule must exist, and one a scenario does cover is reported as stale.
 */
import { describe, expect, it } from "vitest"
import { entity, f, lint, type Ontology } from "../src/index.ts"

const spec = (extra: Partial<Ontology> = {}): Ontology => ({
  name: "Products",
  namespace: "urn:products:",
  version: 1,
  glossary: {},
  taxonomy: {},
  roles: {},
  entities: { Product: entity({ fields: { key: f.text() } }) },
  constraints: [{ kind: "unique", name: "uniqueKeys", entity: "Product", fields: ["key"], message: "Keys are unique" }],
  invariants: [],
  actions: {},
  timers: {},
  seeds: { none: { description: "", now: 0, build: () => ({}) } },
  scenarios: [],
  ...extra
})

const coverage = (o: Ontology) => lint(o).filter((x) => x.layer === 7).map((x) => `${x.severity} ${x.rule}: ${x.message}`)

describe("uncovered rules (#9)", () => {
  it("warns about a rule no scenario covers", () => {
    expect(coverage(spec())).toEqual(["warning uncovered: No scenario covers uniqueKeys"])
  })

  it("accepts a rule declared uncovered, with the reason", () => {
    expect(coverage(spec({ uncovered: { uniqueKeys: "Products are set up from configuration; no action writes a key" } }))).toEqual([])
  })

  it("needs a reason, and a rule that exists", () => {
    expect(coverage(spec({ uncovered: { uniqueKeys: " ", noSuchRule: "because" } }))).toEqual([
      "error uncovered: uncovered.uniqueKeys gives no reason",
      "error uncovered: uncovered names unknown rule noSuchRule"
    ])
  })

  it("reports a declaration a scenario makes stale", () => {
    const covered = spec({ uncovered: { uniqueKeys: "set up from configuration" }, scenarios: [{ name: "Keys", description: "", seed: "none", steps: [], covers: ["uniqueKeys"] }] })
    expect(coverage(covered)).toEqual(["warning uncovered: uniqueKeys is declared uncovered, but scenario \"Keys\" covers it: remove it from uncovered"])
  })
})
