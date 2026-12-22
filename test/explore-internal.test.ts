/**
 * Issue #3: the model checker tries actions only the system may run when
 * asked (`internal`, or by naming them in `actions`), as the System actor,
 * and says which actions it never tried.
 */
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { loadConfig } from "../src/cli/config.ts"
import { runCli } from "../src/cli/main.ts"
import { builders, entity, explore, f, randomWalks, type Ontology } from "../src/index.ts"

const entities = {
  Feed: entity({ fields: { source: f.text().opt() } }),
  Total: entity({ fields: { feed: f.ref("Feed") } })
}
const { action, guard } = builders<typeof entities>()

// The bug the checker must find: the system stops a feed that already has totals.
const spec: Ontology = {
  name: "Feeds",
  namespace: "urn:feeds:",
  version: 1,
  glossary: {},
  taxonomy: {},
  roles: { Reader: { description: "" } },
  entities,
  constraints: [],
  invariants: [{ name: "totalsHaveASource", description: "", over: "Total", holds: (t: { feed: string }, w) => w.must("Feed", t.feed).source !== undefined || "a total of a feed without a source" }],
  actions: {
    look: action({ entity: "Feed", by: ["Reader"], description: "" }),
    stop: action({ entity: "Feed", by: [], internal: true, description: "", effect: ({ world, target }) => void world.update("Feed", target.id, { source: undefined }) }),
    record: action({
      entity: "Total",
      creates: true,
      by: [],
      internal: true,
      description: "",
      input: { feed: f.ref("Feed") },
      guards: [guard<undefined, { readonly feed: string }>("hasSource", ({ world, input }) => world.must("Feed", input.feed).source !== undefined || "no source")]
    }),
    nobodyRuns: action({ entity: "Feed", by: [], description: "" })
  },
  timers: {},
  scenarios: [],
  seeds: { one: { description: "", now: 0, build: (w) => ({ feed: w.create("Feed", { source: "a" }).id }) } }
}

describe("internal actions in the model checker (#3)", () => {
  it("leaves them out by default, and says so", () => {
    const report = explore(spec, "one", { depth: 3 })
    expect(report.counterexamples).toEqual([])
    expect(report.untriedActions).toEqual([
      { action: "nobodyRuns", reason: "system" },
      { action: "record", reason: "system" },
      { action: "stop", reason: "system" }
    ])
  })

  it("runs them as System with `internal`, and finds the bug", () => {
    const report = explore(spec, "one", { depth: 3, internal: true })
    expect(report.counterexamples.map((c) => c.rule)).toEqual(["totalsHaveASource"])
    expect(report.firedActions).toEqual(["look", "nobodyRuns", "record", "stop"])
    expect(report.untriedActions).toEqual([])
  })

  it("runs an internal action named in `actions`", () => {
    const report = explore(spec, "one", { depth: 3, actions: ["record", "stop"] })
    expect(report.counterexamples.map((c) => c.rule)).toEqual(["totalsHaveASource"])
  })

  it("random walks take `internal` too", () => {
    const report = randomWalks(spec, "one", { walks: 50, length: 4, internal: true })
    expect(report.counterexamples.map((c) => c.rule)).toEqual(["totalsHaveASource"])
  })
})

describe("ontic explore --internal (#3)", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const ontic = async (argv: ReadonlyArray<string>, explore: Record<string, unknown> = {}) => {
    const config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
    const lines: Array<string> = []
    vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
    await runCli(argv, { ...config, explore: { ...config.explore, ...explore } })
    vi.restoreAllMocks()
    return lines.join("\n")
  }

  it("names the system's actions it left out, and tries them with --internal or explore.internal", async () => {
    expect(await ontic(["explore", "--depth", "1"])).toMatch(/not tried, only the system runs them \(pass --internal to try them as System\): \w+/)
    expect(await ontic(["explore", "--depth", "1", "--internal"])).not.toMatch(/only the system runs them/)
    expect(await ontic(["walk", "--walks", "2", "--length", "2"], { internal: true })).not.toMatch(/only the system runs them/)
  })
})
