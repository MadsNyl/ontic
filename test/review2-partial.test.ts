/**
 * Confirming review, High 4: on a partly loaded world the ledger reports
 * only what it can prove. noOverlap is skipped unless every entity on its
 * key path is complete; a key that does not resolve never groups rows (in
 * any world); disjoint keeps the violations it proves and reports the rows it
 * could not compare as partially checked. The Effect API returns both lists.
 */
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { checkLedger, entity, execute, f, Interpreter, type Ontology, worldFromRows } from "./lib.ts"

const T = 1_800_000_000_000
const H = 3_600_000
const entities = {
  Room: entity({ fields: { name: f.text() } }),
  Slot: entity({ fields: { room: f.ref("Room") } }),
  Booking: entity({ fields: { slot: f.ref("Slot").opt(), owner: f.ref("Person"), guest: f.ref("Person").opt(), start: f.time(), end: f.time() } }),
  Person: entity({ fields: { name: f.text() } })
}
const spec: Ontology = {
  name: "Rooms", namespace: "urn:rooms:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, invariants: [], timers: {}, scenarios: [], seeds: {},
  constraints: [
    { kind: "noOverlap", name: "roomsAreNotDoubleBooked", entity: "Booking", key: ["slot", "room"], start: "start", end: "end", message: "The room is taken" },
    { kind: "disjoint", name: "guestIsNotOwner", entity: "Booking", left: ["owner"], right: ["guest"], message: "A guest is not the owner" },
    { kind: "disjoint", name: "guestDoesNotHoldTheSlotsRoom", entity: "Booking", left: ["guest"], right: ["slot", "room"], message: "never true, but needs the slot" }
  ],
  actions: {}
}
const row = (id: string, data: Record<string, unknown>): Record<string, unknown> => ({ id, createdAt: T, state: "", ...data })
const bookings = [
  row("b1", { slot: "s1", owner: "p1", start: T, end: T + 2 * H }),
  row("b2", { slot: "s2", owner: "p2", start: T + H, end: T + 3 * H })
]

describe("noOverlap on a partial world (review 2, H4)", () => {
  it("is skipped, not refused, when an entity on its key path is not loaded", () => {
    const store = worldFromRows(spec, { Booking: bookings, Person: [row("p1", { name: "A" }), row("p2", { name: "B" })] })
    const r = checkLedger(spec, store, { complete: ["Booking", "Person"] })
    expect(r.violations.filter((v) => v.rule === "roomsAreNotDoubleBooked")).toEqual([])
    expect(r.skipped.find((s) => s.rule === "roomsAreNotDoubleBooked")?.reason).toMatch(/Slot is not completely loaded/)
  })

  it("never groups rows whose key does not resolve, in any world", () => {
    const unslotted = bookings.map(({ slot: _slot, ...b }) => b)
    const store = worldFromRows(spec, { Booking: unslotted, Person: [row("p1", { name: "A" }), row("p2", { name: "B" })] })
    expect(checkLedger(spec, store).violations).toEqual([])
  })

  it("still refuses a proven overlap when the whole key path is loaded", () => {
    const store = worldFromRows(spec, {
      Booking: bookings, Person: [row("p1", { name: "A" }), row("p2", { name: "B" })],
      Slot: [row("s1", { room: "r1" }), row("s2", { room: "r1" })], Room: [row("r1", { name: "Hall" })]
    })
    expect(checkLedger(spec, store, { complete: ["Booking", "Slot", "Room", "Person"] }).violations.map((v) => v.rule)).toEqual(["roomsAreNotDoubleBooked"])
  })
})

describe("disjoint on a partial world (review 2, H4)", () => {
  it("keeps a proven violation, and reports the rows it could not compare as partially checked", () => {
    const store = worldFromRows(spec, { Booking: [row("b1", { slot: "s1", owner: "p1", guest: "p1", start: T, end: T + H })], Person: [row("p1", { name: "A" })] })
    const r = checkLedger(spec, store, { complete: ["Booking", "Person"] })
    expect(r.violations.map((v) => v.rule)).toContain("guestIsNotOwner")
    expect(r.partial.find((p) => p.rule === "guestDoesNotHoldTheSlotsRoom")?.reason).toMatch(/b1.*Slot s1 is not loaded/)
  })

  it("the interpreter and its Effect API return skipped and partial on success", async () => {
    const store = worldFromRows(spec, { Booking: [row("b1", { slot: "s1", owner: "p1", start: T, end: T + H })], Person: [row("p1", { name: "A" }), row("p2", { name: "B" })] })
    const withGuest: Ontology = {
      ...spec,
      actions: { invite: { entity: "Booking", by: [], description: "", input: { guest: f.ref("Person") }, guards: [], effect: ({ world, target, input }) => world.update("Booking", target.id, { guest: input.guest }) } }
    }
    const pure = execute(withGuest, store, { action: "invite", actor: { role: "System" }, target: "b1", input: { guest: "p2" }, now: T }, { complete: ["Booking", "Person"] })
    expect(pure.ok && pure.partial?.map((p) => p.rule)).toEqual(["guestDoesNotHoldTheSlotsRoom"])
    const executed = await Effect.runPromise(Interpreter.execute(withGuest, store, { action: "invite", actor: { role: "System" }, target: "b1", input: { guest: "p2" } }, { complete: ["Booking", "Person"] }).pipe(Interpreter.at(T)))
    expect(executed.skipped?.map((s) => s.rule)).toContain("roomsAreNotDoubleBooked")
    expect(executed.partial?.map((p) => p.rule)).toEqual(["guestDoesNotHoldTheSlotsRoom"])
  })
})
