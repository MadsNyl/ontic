/**
 * Second confirming review, item 4: worldFromRows refuses a state that is not
 * text on any entity, with states or without; the ledger refuses a store
 * given directly whose id counter is not a whole number of at least 0, so
 * `execute` never makes ids from it.
 */
import { describe, expect, it } from "vitest"
import { BuiltInRule, checkLedger, execute, worldFromRows } from "./lib.ts"
import { library } from "./support.ts"

const member = { id: "m1", createdAt: 0, state: "Active", name: "Ann", email: "a@example.com", tier: "Standard" }
const book = { id: "b1", createdAt: 0, title: "Dune", author: "Herbert" }

describe("the loader and the id counter (review 3, item 4)", () => {
  it("worldFromRows refuses a state that is not text, on an entity without states too", () => {
    for (const state of [3, true, {}, ["Active"]]) {
      expect(() => worldFromRows(library, { Member: [{ ...member, state }] })).toThrow(/Member m1.*state/)
      expect(() => worldFromRows(library, { Book: [{ ...book, state }] })).toThrow(/Book b1.*state.*not text/)
    }
    expect(worldFromRows(library, { Book: [book] }).tables.get("Book")!.get("b1")!.state).toBe("")
  })

  it("the ledger refuses a store whose id counter is not a whole number of at least 0", () => {
    const store = worldFromRows(library, { Member: [member] })
    expect(checkLedger(library, store).violations).toEqual([])
    for (const seq of [Number.NaN, -1, 1.5, 2 ** 60, Infinity]) {
      const v = checkLedger(library, { ...store, seq }).violations
      expect(v.map((x) => [x.layer, x.rule])).toContainEqual(["shape", BuiltInRule.seq])
    }
  })

  it("a store with seq -1 is refused before an action creates anything (final review)", () => {
    const store = { ...worldFromRows(library, { Member: [member] }), seq: -1 }
    const out = execute(library, store, { action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "dee@example.com" }, now: 0 })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.violations.map((x) => [x.layer, x.rule])).toEqual([["shape", BuiltInRule.seq]])
    const unsafe = execute(library, { ...store, seq: 2 ** 60 }, { action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "dee@example.com" }, now: 0 })
    expect(unsafe.ok).toBe(false)
  })

  it("execute refuses on such a store rather than make an id from it", () => {
    const store = { ...worldFromRows(library, { Member: [member] }), seq: Number.NaN }
    const out = execute(library, store, { action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "dee@example.com" }, now: 0 })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.violations.map((x) => x.rule)).toContain(BuiltInRule.seq)
  })
})
