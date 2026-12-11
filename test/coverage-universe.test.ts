/**
 * Adoption feedback C (Snaddr): coverage cannot exceed 100%. Every item a
 * replay counts is in the coverage universe, state moves made through
 * `writes` included.
 */
import { describe, expect, it } from "vitest"
import { coverageReport, coverageUniverse, guidedPool, randomPool, replay, scenarioTraces } from "./lib.ts"
import { library } from "./support.ts"

describe("the coverage universe (feedback C)", () => {
  it("holds every item replays of a large pool count, so coverage is at most 100%", () => {
    const universe = coverageUniverse(library)
    const seeds = Object.keys(library.seeds)
    const pool = [...scenarioTraces(library), ...randomPool(library, { seeds, perSeed: 60, length: 30, rng: 3 }), ...guidedPool(library, { seeds, perSeed: 6, length: 30, rng: 3 })]
    const counted = new Set<string>()
    for (const t of pool) for (const item of replay(library, t).coverage) counted.add(item)
    // Only cascades are observed beyond the universe: which actions an effect runs is its code's decision.
    expect([...counted].filter((i) => !universe.has(i) && !i.startsWith("cascade:"))).toEqual([])
    const report = coverageReport(library, counted)
    expect(report.covered).toBeLessThanOrEqual(report.total)
    expect(report.total).toBe(universe.size)
    expect(report.covered + report.missing.length).toBe(report.total)
    expect(report.observed.every((i) => i.startsWith("cascade:"))).toBe(true)
    // Moves through writes are items of their own (the library's returnCopy writes a copy back to the shelf).
    expect(universe.has("write:returnCopy:Copy>Available")).toBe(true)
    expect(counted.has("write:returnCopy:Copy>Available")).toBe(true)
  })
})
