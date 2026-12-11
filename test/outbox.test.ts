/**
 * Messages an action emits leave only if the whole action commits: a refused
 * cascade after a successful emit discards it, even when the effect catches the refusal.
 */
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { buildSeed, builders, entity, execute, f, Interpreter, type Ontology, servicesAt, System } from "../src/index.ts"

const entities = { Item: entity({ fields: { n: f.int() } }) }
const { action } = builders<typeof entities>()
const base = (parent: Ontology["actions"][string]): Ontology => ({
  name: "Outbox", namespace: "urn:outbox:", glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [],
  services: { Log: Schema.Struct({ text: Schema.String }) },
  seeds: { s: { description: "", now: 0, build: (w) => ({ item: w.create("Item", { n: 1 }).id }) } },
  actions: {
    parent,
    child: action({ entity: "Item", by: [], description: "", guards: [{ name: "never", check: () => "No" }] })
  }
})
const run = (o: Ontology) => {
  const { store, names } = buildSeed(o, o.seeds["s"]!)
  return execute(o, store, { action: "parent", actor: System, target: names.item!, now: 0 })
}

describe("the outbox", () => {
  it("keeps what a committed action emitted", () => {
    const r = run(base(action({ entity: "Item", by: [], description: "", emits: ["Log"], effect: ({ world }) => world.emit("Log", { text: "hello" }) })))
    expect(r.ok && r.outbox).toEqual([{ service: "Log", payload: { text: "hello" }, by: "parent" }])
  })

  it("discards an emit followed by a refused cascade", () => {
    const r = run(base(action({
      entity: "Item", by: [], description: "", emits: ["Log"],
      effect: ({ world, target }) => {
        world.emit("Log", { text: "hello" })
        world.run("child", { target: target.id })
      }
    })))
    expect(r.ok).toBe(false)
    expect("outbox" in r).toBe(false)
  })

  it("discards it even when the effect catches the refusal", () => {
    const r = run(base(action({
      entity: "Item", by: [], description: "", emits: ["Log"],
      effect: ({ world, target }) => {
        world.emit("Log", { text: "hello" })
        try {
          world.run("child", { target: target.id })
        } catch {
          world.emit("Log", { text: "carried on" })
        }
      }
    })))
    expect(r.ok).toBe(false)
    expect("outbox" in r).toBe(false)
  })
})

describe("payloads decoded by the version that wrote them (QA5 F132)", () => {
  const v1 = { Log: Schema.Struct({ text: Schema.String }) }
  const v3 = { Log: Schema.Struct({ text: Schema.String, channel: Schema.Literals(["email", "sms"]) }) }
  const history = [{ since: 1, services: v1 }, { since: 3, services: v3 }]

  it("picks the schemas in force at the message's version (unstamped messages: the first)", () => {
    expect(servicesAt(history, 0)).toBe(v1)
    expect(servicesAt(history, 1)).toBe(v1)
    expect(servicesAt(history, 2)).toBe(v1)
    expect(servicesAt(history, 3)).toBe(v3)
    expect(servicesAt(history, 4)).toBe(v3)
  })

  it("a v1 message decodes with v1's schema although the current one needs more", async () => {
    const o = { ...base(action({ entity: "Item", by: [], description: "" })), version: 3, services: v3 }
    const got: Array<unknown> = []
    const handlers = { Log: (p: unknown) => Effect.sync(() => void got.push(p)) }
    await Effect.runPromise(Interpreter.deliver(o, [{ service: "Log", payload: { text: "old" }, specVersion: 1 }], handlers, history))
    expect(got).toEqual([{ text: "old" }])
    const exit = await Effect.runPromiseExit(Interpreter.deliver(o, [{ service: "Log", payload: { text: "new" }, specVersion: 3 }], handlers, history))
    expect(exit._tag).toBe("Failure")
  })
})

describe("payloads are stored encoded by the writer's Schema and decoded by it", () => {
  const entities = { Item: entity({ fields: { n: f.int() } }) }
  const { action } = builders<typeof entities>()
  const Counted = Schema.Struct({ n: Schema.NumberFromString })
  const spec = (emitted: unknown): Ontology => ({
    name: "Encoded", namespace: "urn:encoded:", glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [],
    services: { Count: Counted },
    seeds: { s: { description: "", now: 0, build: (w) => ({ item: w.create("Item", { n: 1 }).id }) } },
    actions: { count: action({ entity: "Item", by: [], description: "", emits: ["Count"], effect: ({ world }) => world.emit("Count", emitted) }) }
  })
  const run = (o: Ontology) => {
    const { store, names } = buildSeed(o, o.seeds["s"]!)
    return execute(o, store, { action: "count", actor: System, target: names.item!, now: 0 })
  }

  it("emit encodes: a transforming Schema's encoded side is what the outbox holds (plain JSON)", () => {
    const r = run(spec({ n: 5 }))
    expect(r.ok && r.outbox).toEqual([{ service: "Count", payload: { n: "5" }, by: "count" }])
  })

  it("an emit its service Schema cannot encode refuses the action", () => {
    const r = run(spec({ n: "five" }))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.violations[0]!.rule).toBe("count.emits")
  })

  it("deliver decodes with the writer version's Schema: the handler gets the decoded value", async () => {
    const o = spec({ n: 5 })
    const r = run(o)
    const got: Array<unknown> = []
    const stored = JSON.parse(JSON.stringify(r.ok ? r.outbox : []))
    await Effect.runPromise(Interpreter.deliver(o, stored.map((m: object) => ({ ...m, specVersion: 1 })), { Count: (p: unknown) => Effect.sync(() => got.push(p)) }, [{ since: 1, services: { Count: Counted } }]))
    expect(got).toEqual([{ n: 5 }])
  })

  it("a later version's Schema is not used for an older message", async () => {
    const o = spec({ n: 5 })
    // v2 stores the count as a number; a v1 message (a string) must still decode with v1's Schema.
    const history = [{ since: 1, services: { Count: Counted } }, { since: 2, services: { Count: Schema.Struct({ n: Schema.Number }) } }]
    const got: Array<unknown> = []
    await Effect.runPromise(Interpreter.deliver(o, [{ service: "Count", payload: { n: "7" }, specVersion: 1 }, { service: "Count", payload: { n: 8 }, specVersion: 2 }], { Count: (p: unknown) => Effect.sync(() => got.push(p)) }, history))
    expect(got).toEqual([{ n: 7 }, { n: 8 }])
  })
})
