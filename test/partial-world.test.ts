// Application rows carry Dates; that is what worldFromRows converts.
// @effect-diagnostics globalDate:off
/**
 * Adoption feedback H (Snaddr): checking rules over an existing application's
 * database. worldFromRows builds a world from the application's own rows
 * (times as Dates or epoch ms, the id counter above every id); with
 * `complete`, the ledger checks only what a partly loaded world can decide,
 * and says what it skipped.
 */
import { describe, expect, it } from "vitest"
import { checkLedger, execute, explain, worldFromRows } from "./lib.ts"
import { library } from "./support.ts"

const T0 = library.seeds["small"]!.now
const at = (ms: number) => new Date(ms)
// What the application loaded for "lend copy c1 to Ann": the member, the copy, and the member's running loans (none).
const rows = {
  Member: [{ id: "member-1", createdAt: at(T0 - 1), state: "Active", stateEnteredAt: at(T0 - 1), name: "Ann", email: "ann@example.com", tier: "Standard" }],
  Copy: [{ id: "copy-6", createdAt: T0 - 1, state: "Available", stateEnteredAt: T0 - 1, book: "book-4", barcode: "D-1", kind: "Print", borrower: null }]
}
const lend = { action: "checkOut", actor: { role: "Librarian" }, input: { copy: "copy-6", member: "member-1" }, now: T0 }

describe("worldFromRows (feedback H)", () => {
  it("builds a world from plain rows: Dates become epoch ms, null fields are absent, every entity has a table", () => {
    const store = worldFromRows(library, rows)
    expect(store.tables.get("Member")!.get("member-1")!.createdAt).toBe(T0 - 1)
    expect("borrower" in store.tables.get("Copy")!.get("copy-6")!).toBe(false)
    expect(store.tables.get("Loan")!.size).toBe(0)
  })

  it("sets the id counter above every numeric id suffix (and above a given seq)", () => {
    expect(worldFromRows(library, rows).seq).toBe(6)
    expect(worldFromRows(library, rows, { seq: 40 }).seq).toBe(40)
  })

  it("refuses unknown entities, duplicate ids and rows without bookkeeping fields", () => {
    expect(() => worldFromRows(library, { Recipe: [] })).toThrow(/Recipe/)
    expect(() => worldFromRows(library, { Member: [rows.Member[0]!, rows.Member[0]!] })).toThrow(/member-1.*twice/)
    expect(() => worldFromRows(library, { Member: [{ id: "m", name: "x" }] })).toThrow(/createdAt/)
  })
})

describe("a partly loaded world (feedback H)", () => {
  it("without `complete`, the ledger judges the whole world: a reference to a row not loaded is a violation", () => {
    const r = execute(library, worldFromRows(library, rows), lend)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.violations.map((v) => v.rule)).toContain("Copy.book")
  })

  it("with `complete`, rules a partial world cannot decide are skipped and reported", () => {
    const r = execute(library, worldFromRows(library, rows), lend, { complete: ["Member"] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const skipped = new Map(r.skipped!.map((s) => [s.rule, s.reason]))
    expect(skipped.get("barcodeIsUnique")).toMatch(/Copy is not completely loaded/)
    expect(skipped.get("lentCopyHasOneRunningLoan")).toMatch(/Copy is not completely loaded/)
    // Over Member, which is complete: checked, so not skipped.
    expect(skipped.has("loanLimit")).toBe(false)
  })

  it("guards still decide (explain), and checkLedger returns typed results", () => {
    const store = worldFromRows(library, rows)
    expect(explain(library, store, lend).allowed).toBe(true)
    const result = checkLedger(library, store, { complete: ["Member"] })
    expect(result.violations).toEqual([])
    expect(result.skipped.find((s) => s.rule === "Copy.book")?.reason).toMatch(/Book is not completely loaded/)
    expect(checkLedger(library, store).violations.map((v) => v.rule)).toContain("Copy.book")
  })
})
