/**
 * Ported from Rally's explore-bounds.test.ts (QA5 F137, QA6 F148). The
 * library declares a checker bound, `explore: { selfInputs: { Patron:
 * "member" } }`: a claim that every Patron action refuses an input naming
 * another member. The bound must prune nothing the guards would allow, and
 * without it the search must find nothing more. And the checker actually
 * checks: take out a guard and it finds the rule that guard protected.
 */
import { describe, expect, it } from "vitest"
import { buildSeed, execute, explore, type Move, movesFor, type Ontology, type Store, viewOf } from "./lib.ts"
import { library } from "./support.ts"

const SEEDS = ["tiny", "small"] as const
// Rally searched to depth 2; the library is small enough to go deeper (tiny: the config's default depth).
const DEPTH = { tiny: 8, small: 4 } as const
const { explore: _bounds, ...unbounded } = library

describe("the library's checker bound (QA5 F137)", () => {
  it("prunes nothing the guards would allow: the unbounded search finds nothing the bounded one misses", () => {
    for (const seed of SEEDS) {
      const report = explore(unbounded, seed, { depth: DEPTH[seed] })
      expect(report.counterexamples.map((c) => `${c.kind} ${c.rule}`), seed).toEqual([])
      const bounded = explore(library, seed, { depth: DEPTH[seed] })
      expect(bounded.counterexamples, seed).toEqual([])
      expect(bounded.firedActions, seed).toEqual(report.firedActions)
      expect(bounded.reachedStates, seed).toEqual(report.reachedStates)
      expect(bounded.states, seed).toEqual(report.states)
      // The bound does prune: the unbounded search tries more moves.
      expect(report.attempted, seed).toBeGreaterThan(bounded.attempted)
    }
  }, 300_000)

  it("every move the bound leaves out is refused, on every state visited (QA6 F148)", () => {
    const key = (m: Move) => JSON.stringify([m.action, m.actor, m.target ?? null, m.input ?? null])
    let omitted = 0
    for (const seedName of SEEDS) {
      const seed = library.seeds[seedName]!
      // The states the bounded search visits to depth 2 (actions only; at most 150 per seed).
      let frontier: Array<Store> = [buildSeed(library, seed).store]
      const visited: Array<Store> = [...frontier]
      for (let depth = 0; depth < 2 && visited.length < 150; depth++) {
        const next: Array<Store> = []
        for (const store of frontier) {
          for (const m of movesFor(library, seedName, viewOf(library, store), seed.now)) {
            if (m.kind !== "action" || visited.length + next.length >= 150) continue
            const r = execute(library, store, { action: m.action!, actor: m.actor!, target: m.target, input: m.input, now: seed.now })
            if (r.ok) next.push(r.store)
          }
        }
        visited.push(...next)
        frontier = next
      }
      for (const store of visited) {
        const view = viewOf(library, store)
        const bounded = new Set(movesFor(library, seedName, view, seed.now).map(key))
        for (const m of movesFor(unbounded, seedName, view, seed.now)) {
          if (m.kind !== "action" || bounded.has(key(m))) continue
          omitted++
          // Only Patron moves naming someone else are left out.
          expect(m.actor!.role).toBe("Patron")
          expect(m.input!["member"]).not.toBe(m.actor!.id)
          const r = execute(library, store, { action: m.action!, actor: m.actor!, target: m.target, input: m.input, now: seed.now })
          expect(r.ok, `${seedName}: ${key(m)} was left out by the bound but is allowed`).toBe(false)
          expect(!r.ok && r.violations.map((v) => v.rule), key(m)).toContain("forSelf")
        }
      }
    }
    expect(omitted).toBeGreaterThan(0)
  }, 300_000)
})

describe("the checker checks", () => {
  const without = (guard: string): Ontology => {
    const placeHold = library.actions["placeHold"]!
    return { ...library, actions: { ...library.actions, placeHold: { ...placeHold, guards: placeHold.guards.filter((g) => g.name !== guard) } } }
  }

  it("without placeHold's notOwnLoan guard it finds a hold on one's own loan (noHoldOnOwnLoan)", () => {
    const report = explore(without("notOwnLoan"), "tiny", { depth: 2 })
    const found = report.counterexamples.find((c) => c.rule === "noHoldOnOwnLoan")
    expect(found, JSON.stringify(report.counterexamples.map((c) => c.rule))).toBeDefined()
    // The shortest trace: lend the copy, then its borrower holds it.
    expect(found!.trace.map((m) => m.action)).toEqual(["checkOut", "placeHold"])
    expect(found!.trace[1]!.input!["member"]).toBe(found!.trace[0]!.input!["member"])
  })

  it("with the guard (the spec as written) the same search finds nothing", () => {
    expect(explore(library, "tiny", { depth: 2 }).counterexamples).toEqual([])
  })
})
