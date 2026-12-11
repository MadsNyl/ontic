/**
 * Ported from Rally's effect-native.test.ts, on the library example: fields
 * are Schemas, guards refuse with typed errors, actions run as Effects on
 * `Clock` (TestClock or a pinned instant), errors are typed (Refused,
 * LedgerViolation, ActionCrashed), and side effects leave through the outbox.
 *
 * Rally's `deliver` wrapper and its Notifier service layer are Rally's own
 * plumbing; here the library's handlers go straight to Interpreter.deliver
 * with its ServiceHistory.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Ref, Schema } from "effect"
import { TestClock } from "effect/testing"
import {
  buildSeed,
  days,
  entitySchemas,
  execute,
  fieldCandidates,
  fieldInfo,
  inputSchema,
  Interpreter,
  LedgerViolation,
  movesFor,
  type Ontology,
  type OutboxMessage,
  Refused,
  type Store,
  viewOf
} from "./lib.ts"
import { library } from "./support.ts"
import { CopyNotAvailable } from "../examples/library/src/06-refusals.ts"
import { serviceHistory } from "../examples/library/src/06-services.ts"
import { T0 } from "../examples/library/src/07-scenarios.ts"

const seed = library.seeds["small"]!
const built = buildSeed(library, seed)
const ids = built.names
const Librarian = { role: "Librarian" }
const patron = (id: string) => ({ role: "Patron", id })

/** Ann has c1 out; Ben queues for it. */
const lentAndHeld = (): { readonly store: Store; readonly loan: string; readonly hold: string } => {
  const lent = execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann }, now: T0 })
  if (!lent.ok) throw new Error(JSON.stringify(lent.violations))
  const held = execute(library, lent.store, { action: "placeHold", actor: patron(ids.ben!), input: { copy: ids.c1, member: ids.ben }, now: T0 })
  if (!held.ok) throw new Error(JSON.stringify(held.violations))
  return { store: held.store, loan: lent.subject!, hold: held.subject! }
}

describe("fields are Effect Schemas", () => {
  it("exporters read kind, range, reference, optionality and defaults off the Schema AST", () => {
    const E = library.entities
    expect(fieldInfo(E.Fine.fields.amount)).toEqual({ kind: "money", optional: false, min: 1 })
    expect(fieldInfo(E.Copy.fields.borrower)).toEqual({ kind: "ref", optional: true, target: "Member", doc: "Who has it, while it is on loan." })
    expect(fieldInfo(E.Loan.fields.copy)).toEqual({ kind: "ref", optional: false, target: "Copy" })
    expect(fieldInfo(E.Copy.fields.kind)).toMatchObject({ kind: "enum", values: ["Print", "Audio"] })
    expect(fieldInfo(E.Member.fields.tier)).toMatchObject({ kind: "enum", values: ["Standard", "Plus"], default: "Standard" })
    expect(fieldInfo(E.Loan.fields.start)).toEqual({ kind: "time", optional: false })
  })

  it("every seeded row decodes with its entity's derived row Schema, and a broken one does not", () => {
    const schemas = entitySchemas(library)
    for (const [entity, rows] of built.store.tables) {
      for (const row of rows.values()) expect(Schema.is(schemas[entity] as Schema.Codec<unknown>)(row), entity).toBe(true)
    }
    const copy = [...built.store.tables.get("Copy")!.values()][0]!
    expect(Schema.is(schemas["Copy"] as Schema.Codec<unknown>)({ ...copy, kind: "Vinyl" })).toBe(false)
    const member = [...built.store.tables.get("Member")!.values()][0]!
    expect(Schema.is(schemas["Member"] as Schema.Codec<unknown>)({ ...member, tier: "Gold" })).toBe(false)
    const fine = { id: "fine-1", createdAt: T0, state: "", stateEnteredAt: T0, member: ids.ann, loan: "loan-1", amount: 200, reason: "Overdue" }
    expect(Schema.is(schemas["Fine"] as Schema.Codec<unknown>)(fine)).toBe(true)
    expect(Schema.is(schemas["Fine"] as Schema.Codec<unknown>)({ ...fine, amount: 0 })).toBe(false)
  })

  it("action inputs decode with the action's input Schema", () => {
    const schema = inputSchema(library.actions["addCopy"]!) as Schema.Codec<unknown>
    expect(Schema.is(schema)({ book: ids.dune, barcode: "D-3", kind: "Print" })).toBe(true)
    expect(Schema.is(schema)({ book: ids.dune, barcode: "D-3", kind: "Vinyl" })).toBe(false)
    expect(Schema.is(schema)({ book: ids.dune, kind: "Print" })).toBe(false)
  })
})

describe("guards refuse with typed errors", () => {
  it("a lent copy refuses with CopyNotAvailable, carrying the copy and its state, and keeps the sentence", () => {
    const { store } = lentAndHeld()
    const r = execute(library, store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.cy }, now: T0 })
    expect(r.ok).toBe(false)
    const v = !r.ok ? r.violations.find((x) => x.rule === "copyOnShelf") : undefined
    expect(v).toMatchObject({ layer: "guard", tag: "CopyNotAvailable", data: { copy: ids.c1, state: "OnLoan" }, message: "The copy is OnLoan, not on the shelf" })
  })

  it("the refusal is a Schema: it encodes for the wire and decodes back to the same tagged error", () => {
    const e = new CopyNotAvailable({ copy: ids.c1 as never, state: "OnLoan" })
    const codec = CopyNotAvailable as unknown as Schema.Codec<unknown, unknown>
    const encoded = Schema.encodeSync(codec)(e)
    expect(encoded).toEqual({ _tag: "CopyNotAvailable", copy: ids.c1, state: "OnLoan" })
    expect(Schema.decodeUnknownSync(codec)(encoded)).toBeInstanceOf(CopyNotAvailable)
  })

  it("every failing guard is reported with its own typed refusal", () => {
    const { store } = lentAndHeld()
    const suspended = execute(library, store, { action: "suspendMember", actor: Librarian, target: ids.cy, now: T0 })
    if (!suspended.ok) throw new Error(JSON.stringify(suspended.violations))
    const r = execute(library, suspended.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.cy }, now: T0 })
    expect(!r.ok && r.violations.map((v) => v.tag).filter(Boolean)).toEqual(["CopyNotAvailable", "MemberSuspended"])
  })
})

describe("running actions as Effects", () => {
  it.effect("time comes from the Clock: TestClock decides when the action runs", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const lent = yield* Interpreter.execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann } })
      expect(lent.now).toBe(T0)
      const loan = lent.store.tables.get("Loan")!.get(lent.subject!)!
      expect(loan.createdAt).toBe(T0)
      expect(loan["start"]).toBe(T0)
      expect(loan["dueAt"]).toBe(T0 + days(library.parameters!["loanDays"] as number))
    }))

  it.effect("Interpreter.at pins the clock at one instant", () =>
    Effect.gen(function*() {
      const at = T0 + days(2)
      const lent = yield* Interpreter.execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann } }).pipe(Interpreter.at(at))
      expect(lent.now).toBe(at)
      expect(lent.store.tables.get("Loan")!.get(lent.subject!)!["start"]).toBe(at)
    }))

  it.effect("refusals are typed: Refused with the guard's tagged refusal inside", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const { store } = lentAndHeld()
      const error = yield* Effect.flip(Interpreter.execute(library, store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.cy } }))
      expect(error._tag).toBe("Refused")
      expect(error).toBeInstanceOf(Refused)
      expect(error._tag === "Refused" && error.refusal?.tag).toBe("CopyNotAvailable")
      // Refused by role, state or input is a Refused too, without a typed refusal.
      const wrongRole = yield* Effect.flip(Interpreter.execute(library, built.store, { action: "addBook", actor: patron(ids.ann!), input: { title: "x", author: "y" } }))
      expect(wrongRole._tag).toBe("Refused")
      expect(wrongRole._tag === "Refused" && wrongRole.refusal).toBeUndefined()
    }))

  it.effect("the guards allowing what the ledger forbids is a LedgerViolation", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      // Without its limit guard, checkOut lets a fourth loan through; the loanLimit invariant refuses the result.
      const checkOut = library.actions["checkOut"]!
      const unguarded: Ontology = { ...library, actions: { ...library.actions, checkOut: { ...checkOut, guards: checkOut.guards.filter((g) => g.name !== "underLimit") } } }
      let store = built.store
      for (const copy of [ids.c1, ids.c2, ids.c3]) store = (yield* Interpreter.execute(unguarded, store, { action: "checkOut", actor: Librarian, input: { copy, member: ids.ann } })).store
      const extra = yield* Interpreter.execute(unguarded, store, { action: "addCopy", actor: Librarian, input: { book: ids.emma, barcode: "E-2", kind: "Audio" } })
      const error = yield* Effect.flip(Interpreter.execute(unguarded, extra.store, { action: "checkOut", actor: Librarian, input: { copy: extra.subject, member: ids.ann } }))
      expect(error).toBeInstanceOf(LedgerViolation)
      expect(error._tag === "LedgerViolation" && error.violations.map((v) => `${v.layer} ${v.rule}`)).toEqual(["invariant loanLimit"])
    }))

  it.effect("an effect that throws is ActionCrashed", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const broken: Ontology = { ...library, actions: { ...library.actions, addBook: { ...library.actions["addBook"]!, effect: () => { throw new Error("the catalogue is offline") } } } }
      const error = yield* Effect.flip(Interpreter.execute(broken, built.store, { action: "addBook", actor: Librarian, input: { title: "x", author: "y" } }))
      expect(error._tag).toBe("ActionCrashed")
      expect(error._tag === "ActionCrashed" && error.message).toMatch(/the catalogue is offline/)
    }))

  it.effect("TestClock drives timers: a loan not returned goes overdue when the clock passes its due date", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const lent = yield* Interpreter.execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c3, member: ids.cy } })
      yield* TestClock.adjust("13 days")
      const early = yield* Interpreter.advance(library, lent.store, T0)
      expect(early.report.fired).toEqual([])
      yield* TestClock.adjust("2 days")
      const later = yield* Interpreter.advance(library, early.store, early.now)
      expect(later.now).toBe(T0 + days(15))
      expect(later.report.fired.map((f) => `${f.timer} ${f.action}`)).toEqual(["loanDue markOverdue"])
      expect(later.store.tables.get("Loan")!.get(lent.subject!)!.state).toBe("Overdue")
      expect([...later.store.tables.get("Fine")!.values()]).toMatchObject([{ member: ids.cy, loan: lent.subject, amount: 200, reason: "Overdue" }])
    }))

  it.effect("TestClock drives hold lapses: an uncollected ready hold lapses after holdDays", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const { store, loan, hold } = lentAndHeld()
      const returned = yield* Interpreter.execute(library, store, { action: "returnCopy", actor: Librarian, target: loan })
      expect(returned.store.tables.get("Hold")!.get(hold)!.state).toBe("Ready")
      yield* TestClock.adjust("4 days")
      const later = yield* Interpreter.advance(library, returned.store, T0)
      expect(later.report.fired.map((f) => f.timer)).toContain("holdLapses")
      expect(later.store.tables.get("Hold")!.get(hold)!.state).toBe("Lapsed")
      expect(later.store.tables.get("Copy")!.get(ids.c1!)!.state).toBe("Available")
    }))
})

describe("services: the outbox", () => {
  it.effect("a ready hold notifies the member after commit, through the Notice service", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const lent = yield* Interpreter.execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.ann } })
      const held = yield* Interpreter.execute(library, lent.store, { action: "placeHold", actor: patron(ids.ben!), input: { copy: ids.c1, member: ids.ben } })
      expect(held.outbox).toEqual([])
      const returned = yield* Interpreter.execute(library, held.store, { action: "returnCopy", actor: Librarian, target: lent.subject })
      // The cascade (readyHold) emitted it; it leaves with the outer action's commit.
      expect(returned.ran).toEqual(["returnCopy", "readyHold"])
      expect(returned.outbox).toEqual([{ service: "Notice", by: "readyHold", payload: { member: ids.ben, text: "Your hold is ready to collect" } }])
      const sent = yield* Ref.make<ReadonlyArray<{ readonly member: string; readonly text: string }>>([])
      const handlers = { Notice: (n: { readonly member: string; readonly text: string }) => Ref.update(sent, (xs) => [...xs, n]) }
      yield* Interpreter.deliver(library, returned.outbox, handlers, serviceHistory)
      expect((yield* Ref.get(sent)).map((n) => n.member)).toEqual([ids.ben])
    }))

  it.effect("a timer's action emits too: an overdue loan tells the member", () =>
    Effect.gen(function*() {
      yield* TestClock.setTime(T0)
      const lent = yield* Interpreter.execute(library, built.store, { action: "checkOut", actor: Librarian, input: { copy: ids.c3, member: ids.cy } })
      yield* TestClock.adjust("15 days")
      const later = yield* Interpreter.advance(library, lent.store, T0)
      expect(later.outbox).toMatchObject([{ service: "Notice", by: "markOverdue", payload: { member: ids.cy } }])
    }))

  it.effect("a stored message is decoded with its version's Schema; one its Schema rejects fails delivery", () =>
    Effect.gen(function*() {
      const got: Array<unknown> = []
      const handlers = { Notice: (n: unknown) => Effect.sync(() => void got.push(n)) }
      const stored: Array<OutboxMessage> = [{ service: "Notice", payload: { member: ids.ann, text: "hi" }, by: "markOverdue", specVersion: 1 }]
      yield* Interpreter.deliver(library, stored, handlers, serviceHistory)
      expect(got).toEqual([{ member: ids.ann, text: "hi" }])
      const bad = yield* Effect.flip(Interpreter.deliver(library, [{ service: "Notice", payload: { member: ids.ann }, specVersion: 2 }], handlers, serviceHistory))
      expect(bad._tag).toBe("SchemaError")
    }))

  it("a refused action sends nothing, and an undeclared emit is refused", () => {
    const { store } = lentAndHeld()
    const r = execute(library, store, { action: "checkOut", actor: Librarian, input: { copy: ids.c1, member: ids.cy }, now: T0 })
    expect(r.ok).toBe(false)
    expect("outbox" in r).toBe(false)
    const rogue: Ontology = {
      ...library,
      actions: { ...library.actions, registerMember: { ...library.actions["registerMember"]!, effect: ({ world }) => world.emit("Notice", { member: ids.ben, text: "hi" }) } }
    }
    const out = execute(rogue, built.store, { action: "registerMember", actor: Librarian, input: { name: "Hugo", email: "hugo@example.com" }, now: T0 })
    expect(!out.ok && out.violations[0]!.rule).toBe("registerMember.emits")
  })
})

describe("Schema-driven input candidates", () => {
  it("references range over rows that exist; enums over their literals", () => {
    const view = viewOf(library, built.store)
    expect(fieldCandidates(library.actions["checkOut"]!.input["copy"]!, "checkOut.copy", view, T0)).toEqual([...built.store.tables.get("Copy")!.keys()])
    expect(fieldCandidates(library.entities.Copy.fields.kind, "x", view, T0)).toEqual(["Print", "Audio"])
  })

  it("open domains are sampled from the Schema's Arbitrary, seeded and within the Schema", () => {
    const view = viewOf(library, built.store)
    const amount = library.entities.Fine.fields.amount
    const a = fieldCandidates(amount, "Fine.amount", view, T0, { samples: 5, rng: 3 })!
    const b = fieldCandidates(amount, "Fine.amount", view, T0, { samples: 5, rng: 3 })!
    expect(a).toEqual(b)
    expect(a.length).toBeGreaterThan(0)
    for (const v of a) expect(Schema.is(amount.schema as Schema.Codec<unknown>)(v)).toBe(true)
    const times = fieldCandidates(library.entities.Loan.fields.start, "Loan.start", view, T0, { samples: 5 })!
    expect(times.length).toBeGreaterThan(0)
    for (const t of times) expect(Math.abs((t as number) - T0)).toBeLessThanOrEqual(4 * 86_400_000)
    // Without sampling, an action needing an open-domain value is not tried; with it, it is.
    const without = movesFor(library, "small", view, T0).filter((m) => m.action === "registerMember")
    const withSamples = movesFor(library, "small", view, T0, undefined, false, { samples: 2 }).filter((m) => m.action === "registerMember")
    expect(without).toEqual([])
    expect(withSamples.length).toBeGreaterThan(0)
  })
})
