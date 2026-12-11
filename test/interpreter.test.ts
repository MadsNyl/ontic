import {
  advance, buildSeed, builders, entity, execute, f, System, viewOf, type Ontology, type Seed
} from "./lib.ts"
import { describe, expect, it } from "vitest"

const entities = {
  Item: entity({ fields: { deadline: f.int() }, states: ["Ready", "Finished"], initial: "Ready" })
}
const { action } = builders<typeof entities>()
const seed: Seed = {
  description: "Two independent items",
  now: 0,
  build(world) {
    return {
      first: world.create("Item", { deadline: 0 }).id,
      second: world.create("Item", { deadline: 100_000 }).id
    }
  }
}
const item = { entity: "Item", by: [], description: "Change an item" } as const
const model: Ontology = {
  name: "Interpreter witnesses", namespace: "urn:witness:",
  glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [],
  scenarios: [], seeds: { seed }, timers: {}, actions: {}
}
const { store, names } = buildSeed(model, seed)
const first = names.first!
const second = names.second!
const complete = { ...item, from: ["Ready"], to: "Finished" } as const
const request = { action: "finish", actor: System, target: first, now: 0 }

describe("atomic action cascades", () => {
  it("discards earlier cascade writes and later parent writes even when a refusal is caught", () => {
    const ontology: Ontology = {
      ...model,
      actions: {
        finish: action({
          ...complete,
          effect({ world }) {
            world.run("touch", { target: second })
            try {
              world.run("refuse", { target: second })
            } catch {
              world.update("Item", first, { deadline: 30 })
              world.create("Item", { deadline: 40 })
            }
          }
        }),
        touch: action({
          ...item,
          effect({ world, target }) { world.update("Item", target.id, { deadline: 20 }) }
        }),
        refuse: action({ ...item, guards: [{ name: "childGuard", check: () => "Child refused" }] })
      }
    }
    for (const skipLedger of [false, true]) {
      const result = execute(ontology, store, request, { skipLedger })
      expect(result).toMatchObject({ ok: false, violations: [{ rule: "childGuard", message: "refuse (cascade): Child refused" }] })
      expect(store.seq).toBe(2)
      const view = viewOf(ontology, store)
      expect(view.all("Item")).toHaveLength(2)
      expect(view.must("Item", first)).toMatchObject({ state: "Ready", deadline: 0 })
      expect(view.must("Item", second)).toMatchObject({ state: "Ready", deadline: 100_000 })
    }
  })

  it("licenses the target with to and a second row only with writes", () => {
    const finish = action({
      ...complete,
      effect({ world }) { world.update("Item", second, { state: "Finished" }) }
    })
    const rejected = execute({ ...model, actions: { finish } }, store, request)
    expect(rejected).toMatchObject({ ok: false, violations: [{ rule: "finish.writes", id: second }] })
    const accepted = execute({ ...model, actions: { finish: { ...finish, writes: { Item: ["Finished"] } } } }, store, request)
    expect(accepted).toMatchObject({ ok: true, changes: [{ id: first }, { id: second }] })
  })
})

describe("advance", () => {
  it("reports a re-created occurrence as stuck and retries it only on another advance", () => {
    const ontology: Ontology = {
      ...model,
      actions: {
        finish: action(complete),
        reopen: action({ ...item, from: ["Finished"], to: "Ready" })
      },
      timers: {
        finish: { description: "Process ready items", entity: "Item", state: "Ready", at: (row) => row.deadline, actions: ["finish"] },
        reopen: { description: "Reopen finished items", entity: "Item", state: "Finished", at: (row) => row.deadline + 1, actions: ["reopen"] }
      }
    }
    const result = advance(ontology, store, 1, { from: 0 })
    expect(result.report.fired.map(({ action: name, at }) => [name, at])).toEqual([["finish", 0], ["reopen", 1]])
    expect(result.report.stuck).toMatchObject([{ timer: "finish", id: first, violations: [{ rule: "finish.progress" }] }])
    expect(viewOf(ontology, result.store).must("Item", first).state).toBe("Ready")
    expect(advance(ontology, result.store, 1, { from: 1 }).report.fired[0]).toMatchObject({ action: "finish", at: 1 })
  })

  it("counts refused occurrences toward the 10,000-iteration budget", () => {
    const ontology: Ontology = {
      ...model,
      actions: {
        refuse: action({ ...item, guards: [{ name: "refused", check: () => "Refused" }] }),
        defer: action({
          ...item,
          effect({ world, target }) { world.update("Item", target.id, { deadline: target.deadline + 1 }) }
        })
      },
      timers: {
        refusal: { description: "Process ready items", entity: "Item", state: "Ready", at: (row) => row.id === second ? 0 : 100_000, actions: ["refuse"], priority: -1 },
        recurring: { description: "Process ready items", entity: "Item", state: "Ready", at: (row) => row.deadline, actions: ["defer"] }
      }
    }
    const result = advance(ontology, store, 10_000, { from: 0 })
    expect(result.report.fired).toHaveLength(9_999)
    expect(result.report.stuck).toMatchObject([
      { timer: "refusal", id: second, violations: [{ rule: "refused" }] },
      { timer: "recurring", id: first, violations: [{ rule: "recurring.limit" }] }
    ])
    expect(viewOf(ontology, result.store).must("Item", first).deadline).toBe(9_999)
  })
})
