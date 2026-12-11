/**
 * Ported from Rally's credit-backfill.test.ts (review F82). Rally's test is
 * about its own v1 → v2 step (CreditEntry.membership, attributed from
 * purchases and bookings); what it checks is generic, and is checked here on
 * the library's v1 → v2 migration, in memory:
 *
 *   - a backfill decides each row from the data, stably: not from the order
 *     rows are read in, nor from rows that have nothing to do with it;
 *   - every backfill of a step reads one fixed view, the world renamed and
 *     mapped before any backfill ran (Member.tier counts loans by their v2
 *     names; a backfill never sees another backfill's result);
 *   - append-only rows (Fine) are not rewritten: they get the backfilled
 *     value when read (upcastWorld), from the view the step had;
 *   - what the data cannot decide is reported (`unresolved(...)`) and the
 *     migration refused, never guessed.
 *
 * Not ported: Rally's fixture (v1-world-credits: packs bought and cancelled
 * at one instant) and its attribution rules are Rally's domain.
 */
import { describe, expect, it } from "vitest"
import {
  type AnyRow,
  type Migration,
  migrateWorld,
  snapshot,
  type SpecSnapshot,
  type Store,
  transformWorld,
  unresolved,
  upcastWorld
} from "./lib.ts"
import { library, libraryHistory, libraryMigrations, v1, v1World } from "./support.ts"

const v1to2 = libraryMigrations.find((m) => m.from === 1 && m.to === 2)!
const v2 = libraryHistory.snapshots.find((s) => s.version === 2)!
const snapshotOf = (version: number): SpecSnapshot | undefined => libraryHistory.snapshots.find((s) => s.version === version)

const load = () => {
  const w = v1World()
  const store: Store = { seq: w.seq, tables: new Map(Object.entries(w.tables).map(([e, rows]) => [e, new Map(rows.map((r) => [r.id, r]))])) }
  return { w, store }
}
const withRows = (store: Store, entity: string, rows: ReadonlyArray<AnyRow>): Store => {
  const tables = new Map(store.tables)
  tables.set(entity, new Map([...store.tables.get(entity)!, ...rows.map((r) => [r.id, r] as const)]))
  return { ...store, tables }
}
const tiers = (store: Store) => Object.fromEntries([...store.tables.get("Member")!.values()].map((m) => [m.id, m["tier"]]))
/** The library's migration with other backfills. */
const variant = (backfill: NonNullable<Migration["backfill"]>): Migration => ({ ...v1to2, backfill })

describe("the v1 → v2 backfills (F82)", () => {
  it("the committed v2 snapshot is the spec's", () => {
    expect(snapshot(library).hash).toBe(v2.hash)
  })

  it("a member with two or more loans is Plus, the rest Standard; the world is a valid v2 world", () => {
    const { w, store } = load()
    const r = migrateWorld(v1, library, v1to2, store, { now: w.now })
    expect(r.report.problems).toEqual([])
    expect(r.report.unresolved).toEqual([])
    expect(tiers(r.store)).toEqual({ [w.ids["ann"]!]: "Plus", [w.ids["ben"]!]: "Standard", [w.ids["cy"]!]: "Standard" })
    // The renames and state mappings ran before: loans say dueAt, the expired hold is lapsed.
    for (const loan of r.store.tables.get("Loan")!.values()) {
      expect(loan["dueAt"]).toBeTypeOf("number")
      expect("due" in loan).toBe(false)
    }
    expect(r.store.tables.get("Hold")!.get(w.ids["hold1"]!)!.state).toBe("Lapsed")
    // Fines are append-only: counted as upcast (read in the new form), not rewritten.
    expect(r.report.upcast).toEqual({ Fine: 1 })
    expect(r.report.rewritten["Member"]).toBe(3)
  })

  it("the tiers do not depend on the order rows are read in, nor on rows added later that hold no loans", () => {
    const { w, store } = load()
    const expected = tiers(migrateWorld(v1, library, v1to2, store, { now: w.now }).store)
    const reversed: Store = { ...store, tables: new Map([...store.tables].reverse().map(([e, rows]) => [e, new Map([...rows].reverse())])) }
    expect(tiers(migrateWorld(v1, library, v1to2, reversed, { now: w.now }).store)).toEqual(expected)
    const later: AnyRow = { id: "member-999", createdAt: w.now + 1, state: "Active", stateEnteredAt: w.now + 1, name: "Dee", email: "dee@example.com" }
    const r = migrateWorld(v1, library, v1to2, withRows(store, "Member", [later]), { now: w.now })
    expect(r.report.problems).toEqual([])
    expect(tiers(r.store)).toEqual({ ...expected, [later.id]: "Standard" })
  })

  it("every backfill of a step reads the world before any backfill ran, whatever order they are declared in", () => {
    const { w, store } = load()
    const seen: Array<unknown> = []
    // Fine.reason reads the member's tier: it must not see Member.tier's result, in either order.
    const reason = (f: AnyRow, world: Parameters<NonNullable<Migration["backfill"]>[string][string]>[1]) => {
      seen.push(world.must("Member", f["member"] as string)["tier"])
      return "Overdue"
    }
    const tier = v1to2.backfill!["Member"]!["tier"]!
    for (const backfill of [{ Member: { tier }, Fine: { reason } }, { Fine: { reason }, Member: { tier } }]) {
      const r = migrateWorld(v1, library, variant(backfill), store, { now: w.now })
      expect(r.report.problems).toEqual([])
    }
    expect(seen).toEqual([undefined, undefined])
    // transformWorld (what the engine plans with) gives the same rows.
    const planned = transformWorld(v1, v2, v1to2, store)
    expect(tiers(planned)).toEqual(tiers(migrateWorld(v1, library, v1to2, store, { now: w.now }).store))
  })
})

describe("append-only rows are upcast on read", () => {
  /** Storage after the migration: mutable rows rewritten, the v1 fine as it was written. */
  const stored = () => {
    const { w, store } = load()
    const migrated = migrateWorld(v1, library, v1to2, store, { now: w.now }).store
    const fine = store.tables.get("Fine")!.get("fine-12")!
    expect("reason" in fine).toBe(false)
    return { w, stored: withRows(migrated, "Fine", [fine]), fine }
  }

  it("a v1 fine reads as a v2 fine with the backfilled reason; a v2 fine is left as written", () => {
    const { w, stored: s, fine } = stored()
    const v2Fine: AnyRow = { id: "fine-99", createdAt: w.now, state: "", stateEnteredAt: w.now, member: w.ids["ann"]!, loan: w.ids["loan3"]!, amount: 500, reason: "Damage" }
    const read = upcastWorld(withRows(s, "Fine", [v2Fine]), [{ entity: "Fine", id: fine.id, version: 1 }], libraryMigrations, v2, snapshotOf)
    expect(read.tables.get("Fine")!.get(fine.id)).toEqual({ ...fine, reason: "Overdue" })
    expect(read.tables.get("Fine")!.get("fine-99")).toEqual(v2Fine)
    // Only the read changes: the stored row is not touched.
    expect("reason" in s.tables.get("Fine")!.get(fine.id)!).toBe(false)
  })

  it("an upcast's backfill sees the world as its step saw it (v2 names: loans say dueAt)", () => {
    const { stored: s, fine } = stored()
    const m = variant({ ...v1to2.backfill, Fine: { reason: (f, world) => (world.must("Loan", f["loan"] as string)["dueAt"] !== undefined ? "Overdue" : "Damage") } })
    const read = upcastWorld(s, [{ entity: "Fine", id: fine.id, version: 1 }], [m], v2, snapshotOf)
    expect(read.tables.get("Fine")!.get(fine.id)!["reason"]).toBe("Overdue")
  })
})

describe("what the data cannot decide is refused, not guessed (F82)", () => {
  it("a member no loan explains is reported, left without a tier, and the migration refused", () => {
    const { w, store } = load()
    const strict = variant({
      ...v1to2.backfill,
      Member: { tier: (m, world) => {
        const loans = world.where("Loan", (l: AnyRow) => l["member"] === m.id).length
        return loans === 0 ? unresolved("no loans to tell the tier by") : loans >= 2 ? "Plus" : "Standard"
      } }
    })
    expect(migrateWorld(v1, library, strict, store, { now: w.now }).report.problems).toEqual([])
    const orphan: AnyRow = { id: "member-998", createdAt: w.now - 1, state: "Active", stateEnteredAt: w.now - 1, name: "Dee", email: "dee@example.com" }
    const r = migrateWorld(v1, library, strict, withRows(store, "Member", [orphan]), { now: w.now })
    expect(r.report.unresolved).toEqual([{ entity: "Member", field: "tier", id: orphan.id, reason: "no loans to tell the tier by" }])
    expect(r.report.problems.map((p) => p.rule)).toContain("backfill:Member.tier")
    expect("tier" in r.store.tables.get("Member")!.get(orphan.id)!).toBe(false)
  })

  it("on the append-only ledger too: a fine whose loan never went overdue is reported", () => {
    const { w, store } = load()
    const strict = variant({
      ...v1to2.backfill,
      Fine: { reason: (f, world) => (world.must("Loan", f["loan"] as string).state === "Overdue" ? "Overdue" : unresolved("the loan was never overdue: a damage fine?")) }
    })
    const odd: AnyRow = { id: "fine-997", createdAt: w.now, state: "", stateEnteredAt: w.now, member: w.ids["ann"]!, loan: w.ids["loan1"]!, amount: 900 }
    const r = migrateWorld(v1, library, strict, withRows(store, "Fine", [odd]), { now: w.now })
    expect(r.report.unresolved.map((u) => u.id)).toEqual([odd.id])
    expect(r.report.problems.map((p) => p.rule)).toContain("backfill:Fine.reason")
  })
})
