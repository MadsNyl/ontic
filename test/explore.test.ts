/**
 * QA round 5 (F137): the model checker tries every legal move unless the
 * spec opts into pruning. A tiny generic spec, nothing of Rally's.
 */
import { describe, expect, it } from "vitest"
import { builders, entity, explore, f, type Ontology } from "../src/index.ts"

const entities = {
  Member: entity({ fields: { name: f.text(), gifts: f.int() } }),
  Gift: entity({ fields: { from: f.ref("Member"), member: f.ref("Member") } })
}
const { action } = builders<typeof entities>()

const spec = (extra: Partial<Ontology> = {}): Ontology => ({
  name: "Gifts",
  namespace: "urn:gifts:",
  version: 1,
  glossary: {},
  taxonomy: {},
  roles: { Member: { description: "", identity: "Member" } },
  entities,
  constraints: [],
  // The bug the checker must find: nobody may receive a gift from someone else.
  invariants: [{ name: "onlySelfGifts", description: "", over: "Gift", holds: (g: { from: string; member: string }) => g.from === g.member || "a gift from someone else" }],
  actions: {
    // Legal for a Member to give to any member: no guard ties `member` to the actor.
    give: action({ entity: "Gift", creates: true, by: ["Member"], description: "", input: { member: f.ref("Member") }, effect: ({ world, actor, input }) => world.create("Gift", { from: actor.id!, member: input.member }) })
  },
  timers: {},
  scenarios: [],
  seeds: {
    two: { description: "", now: 0, build: (w) => ({ a: w.create("Member", { name: "a", gifts: 0 }).id, b: w.create("Member", { name: "b", gifts: 0 }).id }) }
  },
  ...extra
})

describe("the model checker explores cross-member moves (QA5 F137)", () => {
  it("finds a gift to another member when no pruning is declared", () => {
    const report = explore(spec(), "two", { depth: 1 })
    expect(report.counterexamples.map((c) => c.rule)).toContain("onlySelfGifts")
  })

  it("skips them only when the spec declares that a role acts for itself through an input", () => {
    const report = explore(spec({ explore: { selfInputs: { Member: "member" } } }), "two", { depth: 1 })
    expect(report.counterexamples).toEqual([])
  })
})
