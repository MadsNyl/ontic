/**
 * Ported from Rally's refusals.test.ts (review F88): what guards return, what
 * they declare, and what people read, on the library example.
 *
 * Not ported: Rally's "UI copy fits the action that was refused" (it tests
 * `refusalText` in @rally/ui-logic, Rally's UI package; Ontic has no UI copy).
 */
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  buildSeed,
  builders,
  entity,
  execute,
  f,
  Interpreter,
  type Ontology,
  refusal,
  refusalData,
  refusalsOf,
  Refused,
  rowSchema,
  type Store,
  System,
  viewOf
} from "./lib.ts"
import { library } from "./support.ts"
import { CopyNotAvailable, LoanLimitReached, NotForOthers } from "../examples/library/src/06-refusals.ts"
import { T0 } from "../examples/library/src/07-scenarios.ts"

const seed = library.seeds["small"]!
const built = buildSeed(library, seed)
const ids = built.names
const Librarian = { role: "Librarian" }
const patron = (id: string) => ({ role: "Patron", id })

const run = (store: Store, req: Omit<Parameters<typeof execute>[2], "now">) => {
  const r = execute(library, store, { ...req, now: T0 })
  if (!r.ok) throw new Error(`setup: ${JSON.stringify(r.violations)}`)
  return r
}

/** Ann has c1; Ben holds it. */
const heldByBen = () => {
  const lent = run(built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann } })
  const held = run(lent.store, { action: "placeHold", actor: patron(ids.ben!), input: { copy: ids.c1, member: ids.ben } })
  return { store: held.store, hold: held.subject!, loan: lent.subject! }
}

describe("typed refusals match their declarations (F88)", () => {
  it("cancelling someone else's hold refuses with NotForOthers, which cancelHold declares", () => {
    const { store, hold } = heldByBen()
    const r = execute(library, store, { action: "cancelHold", actor: patron(ids.ann!), target: hold, now: T0 })
    expect(!r.ok && r.violations[0]).toMatchObject({ layer: "guard", rule: "ownHold", tag: "NotForOthers", data: { member: ids.ben }, message: "Patrons act only for themselves" })
    const declared = library.actions["cancelHold"]!.guards.flatMap((g) => g.fails ?? []).map((c) => c.identifier)
    expect(declared).toContain("NotForOthers")
    expect(refusalsOf(library.actions["cancelHold"]!).map((c) => c.identifier)).toEqual(["NotForOthers"])
  })

  it("every guard that can return a typed refusal declares it (the model checker's runtime check finds the rest)", () => {
    const refusalNames = new Set(["CopyNotAvailable", "CopyOnShelf", "LoanLimitReached", "MemberSuspended", "NotForOthers", "OwnLoan"])
    let checked = 0
    for (const [name, a] of Object.entries(library.actions)) {
      for (const g of a.guards) {
        // `new X(` in the guard's source, whether or not the transform qualified the import.
        const built = [...g.check.toString().matchAll(/new\s+(?:[\w$]+\.)?([\w$]+)\s*\(/g)].map((m) => m[1]!).filter((n) => refusalNames.has(n))
        const declared = (g.fails ?? []).map((c) => c.identifier)
        for (const tag of built) {
          checked++
          expect(declared, `${name}.${g.name} returns ${tag}`).toContain(tag)
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  it("a guard returning a refusal it does not declare is a spec error, not a quiet refusal", async () => {
    const Nope = refusal("Nope", {}, () => "no")
    const entities = { Item: entity({ fields: { n: f.int() } }) }
    const { action } = builders<typeof entities>()
    const o: Ontology = {
      name: "T", namespace: "urn:t:", glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [],
      seeds: { s: { description: "", now: 0, build: (w) => ({ i: w.create("Item", { n: 1 }).id }) } },
      actions: { poke: action({ entity: "Item", creates: true, by: [], description: "", guards: [{ name: "undeclared", check: () => new Nope({}) }] }) }
    }
    const store = buildSeed(o, o.seeds["s"]!).store
    const r = execute(o, store, { action: "poke", actor: System, now: 0 })
    expect(!r.ok && r.violations.map((v) => v.rule)).toEqual(["undeclared", "undeclared.fails"])
    // Through the Effect API it is a hole in the spec (LedgerViolation), not an ordinary Refused.
    const error = await Effect.runPromise(Effect.flip(Interpreter.execute(o, store, { action: "poke", actor: System }).pipe(Interpreter.at(0))))
    expect(error._tag).toBe("LedgerViolation")
  })
})

describe("refusals carry tags, data and messages", () => {
  it("a refusal's message is built from its fields, and its data is the fields without the tag", () => {
    const r = new LoanLimitReached({ member: ids.ann as never, limit: 3 })
    expect(r._tag).toBe("LoanLimitReached")
    expect(r.message).toBe("The member already has 3 loans")
    expect(refusalData(r)).toEqual({ member: ids.ann, limit: 3 })
    expect(new CopyNotAvailable({ copy: ids.c1 as never, state: "Withdrawn" }).message).toBe("The copy is Withdrawn, not on the shelf")
  })

  it("the violation carries what the guard returned: tag, data and message", () => {
    let store = built.store
    for (const copy of [ids.c1, ids.c2, ids.c3]) store = run(store, { action: "checkOut", actor: Librarian, input: { copy, member: ids.ann } }).store
    const extra = run(store, { action: "addCopy", actor: Librarian, input: { book: ids.emma, barcode: "E-2", kind: "Audio" } })
    const r = execute(library, extra.store, { action: "checkOut", actor: Librarian, input: { copy: extra.subject, member: ids.ann }, now: T0 })
    expect(!r.ok && r.violations).toEqual([
      { layer: "guard", rule: "underLimit", entity: "Loan", tag: "LoanLimitReached", data: { member: ids.ann, limit: 3 }, message: "The member already has 3 loans" }
    ])
  })

  it("a guard answering with a sentence has no tag", () => {
    const { store } = heldByBen()
    const r = execute(library, store, { action: "placeHold", actor: patron(ids.ben!), input: { copy: ids.c1, member: ids.ben }, now: T0 })
    expect(!r.ok && r.violations).toEqual([{ layer: "guard", rule: "notHeldYet", entity: "Hold", message: "The member already holds this copy" }])
  })

  it("Refused carries the first typed refusal", async () => {
    const { store, hold } = heldByBen()
    const error = await Effect.runPromise(Effect.flip(Interpreter.execute(library, store, { action: "cancelHold", actor: patron(ids.ann!), target: hold }).pipe(Interpreter.at(T0))))
    expect(error).toBeInstanceOf(Refused)
    const refused = error as Refused
    expect(refused.refusal).toMatchObject({ tag: "NotForOthers", data: { member: ids.ben } })
    // The refusal Schema rebuilds the typed error from what the violation carries.
    const decoded = Schema.decodeUnknownSync(NotForOthers as unknown as Schema.Codec<unknown, unknown>)({ _tag: refused.refusal!.tag, ...refused.refusal!.data })
    expect(decoded).toBeInstanceOf(NotForOthers)
    expect((decoded as { message: string }).message).toBe(refused.refusal!.message)
  })
})

describe("optional values (F88)", () => {
  it("writing null for an optional field leaves no value, so the shape check and the row Schema agree", () => {
    const lent = run(built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann } })
    const o: Ontology = {
      ...library,
      actions: { ...library.actions, unlend: { entity: "Copy", by: [], description: "", input: {}, guards: [], effect: ({ world, target }) => world.update("Copy", target.id, { borrower: null } as never) } }
    }
    const r = execute(o, lent.store, { action: "unlend", actor: System, target: ids.c1, now: T0 }, { skipLedger: true })
    if (!r.ok) throw new Error(JSON.stringify(r.violations))
    const row = viewOf(o, r.store).must("Copy", ids.c1!)
    expect("borrower" in row).toBe(false)
    expect(Schema.is(rowSchema("Copy", library.entities.Copy) as Schema.Codec<unknown>)(row)).toBe(true)
  })
})
