/**
 * Issue #8: `engine.execute` fails with the interpreter's typed errors
 * (`Refused`, `LedgerViolation`, `ActionCrashed`) where `engine.run` reports
 * the outcome as data, so one `catchTag("Refused", ...)` serves both.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { builders, Engine, engineLayer, entity, f, Id, type Ontology, Refused, refusal } from "./lib.ts"
import { CleanDb } from "./support.ts"

const Full = refusal("Full", { box: f.ref("Box").schema, limit: Schema.Int }, ({ limit }) => `The box holds ${limit}`)
const entities = { Box: entity({ fields: { items: f.int({ min: 0, max: 1 }) } }) }
const { action, guard } = builders<typeof entities>()
const spec: Ontology = {
  name: "Boxes", namespace: "urn:boxes:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [], seeds: {},
  actions: {
    make: action({ entity: "Box", creates: true, by: [], description: "", effect: ({ world }) => world.create("Box", { items: 0 }) }),
    put: action({
      entity: "Box", by: [], description: "",
      guards: [guard<{ readonly id: string; readonly items: number }>("room", ({ target }) => target.items < 1 || new Full({ box: Id.make("Box", target.id), limit: 1 }), { fails: [Full] })],
      effect: ({ world, target }) => world.update("Box", target.id, { items: target.items + 1 })
    }),
    // No guard: the field's bound refuses it after the effect, a ledger violation.
    stuff: action({ entity: "Box", by: [], description: "", effect: ({ world, target }) => world.update("Box", target.id, { items: target.items + 5 }) })
  }
}
const system = { role: "System" } as const
const TestLayer = engineLayer(spec, { clock: "virtual" }).pipe(Layer.provideMerge(CleanDb))

describe("engine.execute (#8)", () => {
  it.effect("succeeds with the subject and what was written", () =>
    Effect.gen(function*() {
      const engine = yield* Engine
      const made = yield* engine.execute({ action: "make", actor: system })
      expect(made.subject).toMatch(/^box-/)
      expect(made.ran).toEqual(["make"])
      const put = yield* engine.execute({ action: "put", actor: system, target: made.subject })
      expect(put.changes.map((c) => c.op)).toEqual(["update"])
    }).pipe(Effect.provide(TestLayer)))

  it.effect("fails with Refused when a guard refuses, with the typed refusal inside", () =>
    Effect.gen(function*() {
      const engine = yield* Engine
      const made = yield* engine.execute({ action: "make", actor: system })
      yield* engine.execute({ action: "put", actor: system, target: made.subject })
      const error = yield* Effect.flip(engine.execute({ action: "put", actor: system, target: made.subject }))
      expect(error._tag).toBe("Refused")
      expect(Refused.is(Full)(error)).toBe(true)
      const message = yield* engine.execute({ action: "put", actor: system, target: made.subject }).pipe(
        Effect.as("put"),
        Effect.catchTag("Refused", (refused) => Effect.succeed(refused.violations[0]!.message))
      )
      expect(message).toBe("The box holds 1")
    }).pipe(Effect.provide(TestLayer)))

  it.effect("fails with LedgerViolation when the result breaks a rule", () =>
    Effect.gen(function*() {
      const engine = yield* Engine
      const made = yield* engine.execute({ action: "make", actor: system })
      const error = yield* Effect.flip(engine.execute({ action: "stuff", actor: system, target: made.subject }))
      expect(error._tag).toBe("LedgerViolation")
    }).pipe(Effect.provide(TestLayer)))
})
