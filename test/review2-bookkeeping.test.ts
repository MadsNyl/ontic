/**
 * Confirming review, item 12: worldFromRows refuses bookkeeping it cannot
 * use (an Invalid Date, a stateEnteredAt that is not a time, a bad seq), the
 * ledger checks every row's bookkeeping too, and the lint refuses a field
 * whose column would be one Ontic keeps for itself.
 */
// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vitest"
import { checkLedger, entity, f, lint, type Ontology, worldFromRows } from "./lib.ts"
import { library } from "./support.ts"

const member = { id: "m1", createdAt: 0, state: "Active", name: "Ann", email: "a@example.com", tier: "Standard" }

describe("bookkeeping (review 2, item 12)", () => {
  it("worldFromRows refuses an Invalid Date, a non-time stateEnteredAt and a bad seq", () => {
    expect(() => worldFromRows(library, { Member: [{ ...member, createdAt: new Date("nope") }] })).toThrow(/m1.*createdAt.*not a valid time/)
    expect(() => worldFromRows(library, { Member: [{ ...member, stateEnteredAt: "yesterday" }] })).toThrow(/m1.*stateEnteredAt.*not a valid time/)
    expect(() => worldFromRows(library, { Member: [{ ...member, createdAt: 1.5 }] })).toThrow(/createdAt/)
    for (const seq of [Number.NaN, -1, 2 ** 60, 1.5]) expect(() => worldFromRows(library, { Member: [member] }, { seq })).toThrow(/seq/)
  })

  it("the ledger checks every row's bookkeeping", () => {
    const store = worldFromRows(library, { Member: [member] })
    const broken = { ...store, tables: new Map([...store.tables].map(([e, rows]) => [e, e === "Member" ? new Map([["m1", { ...rows.get("m1")!, createdAt: Number.NaN, state: 3 }]]) : rows])) } as never
    const rules = checkLedger(library, broken).violations.map((v) => v.rule)
    expect(rules).toContain("Member.createdAt")
    expect(rules).toContain("Member.state")
  })

  it("lint refuses fields stored in a column Ontic keeps for itself", () => {
    const o: Ontology = { ...library, entities: { ...library.entities, Book: entity({ fields: { title: f.text(), createdSeq: f.int(), specVersion: f.int().opt() } }) } }
    const found = lint(o).filter((x) => x.rule === "reservedColumn").map((x) => x.message)
    expect(found.join("\n")).toMatch(/Book\.createdSeq.*created_seq/)
    expect(found.join("\n")).toMatch(/Book\.specVersion.*spec_version/)
    expect(lint(library).filter((x) => x.rule === "reservedColumn")).toEqual([])
  })
})
