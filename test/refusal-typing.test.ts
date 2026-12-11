/**
 * Adoption feedback E (Snaddr): a refusal and the violations it sits among
 * have one type; a typed refusal can be read back as an instance of its
 * class (`refused.as(Full)`), recognised (`Refused.is(Full)`), and built
 * with branded ids without casts (`Id.make`).
 */
import { Effect, Option, Schema } from "effect"
import { describe, expect, expectTypeOf, it } from "vitest"
import { builders, emptyStore, entity, f, Id, Interpreter, type Ontology, Refused, refusal, type ViolationLayer } from "./lib.ts"

const Full = refusal("Full", { box: f.ref("Box").schema, limit: Schema.Int }, ({ limit }) => `The box holds ${limit}`)
const Closed = refusal("Closed", { box: f.ref("Box").schema }, () => "The box is closed")
const entities = { Box: entity({ fields: { items: f.int({ min: 0 }) } }) }
const { action, guard } = builders<typeof entities>()
const spec: Ontology = {
  name: "Boxes", namespace: "urn:boxes:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [], seeds: {},
  actions: {
    make: action({ entity: "Box", creates: true, by: [], description: "", effect: ({ world }) => world.create("Box", { items: 1 }) }),
    put: action({
      entity: "Box", by: [], description: "",
      // The id is a plain string here; Id.make brands it for the refusal's field, no cast.
      guards: [guard<{ readonly id: string; readonly items: number }>("room", ({ target }) => target.items < 1 || new Full({ box: Id.make("Box", target.id), limit: 1 }), { fails: [Full, Closed] })],
      effect: ({ world, target }) => world.update("Box", target.id, { items: target.items + 1 })
    })
  }
}

const refused = Effect.gen(function*() {
  const made = yield* Interpreter.execute(spec, emptyStore(spec), { action: "make", actor: { role: "System" } })
  return yield* Effect.flip(Interpreter.execute(spec, made.store, { action: "put", actor: { role: "System" }, target: made.subject }))
}).pipe(Interpreter.at(0))

describe("refusal typing (feedback E)", () => {
  it("a refusal and the violations it sits among have one type", async () => {
    const error = await Effect.runPromise(refused)
    expect(error._tag).toBe("Refused")
    if (error._tag !== "Refused") return
    const first = error.refusal ?? error.violations[0]!
    expectTypeOf(first.layer).toEqualTypeOf<ViolationLayer>()
    expect(first.layer).toBe("guard")
  })

  it("as(Class) reads the refusal back as an instance with typed fields; Refused.is(Class) recognises it", async () => {
    const error = await Effect.runPromise(refused)
    expect(Refused.is(Full)(error)).toBe(true)
    expect(Refused.is(Closed)(error)).toBe(false)
    expect(Refused.is(Full)(new Error("no"))).toBe(false)
    if (!Refused.is(Full)(error)) return
    const full = error.as(Full)
    expect(Option.isSome(full)).toBe(true)
    if (Option.isNone(full)) return
    expectTypeOf(full.value.limit).toEqualTypeOf<number>()
    expectTypeOf(full.value.box).toEqualTypeOf<Id<"Box">>()
    expect(full.value).toBeInstanceOf(Full)
    expect(full.value.limit).toBe(1)
    expect(full.value.message).toBe("The box holds 1")
    expect(Option.isNone(error.as(Closed))).toBe(true)
  })

  it("Id.make brands a plain string as an entity's id", () => {
    const id = Id.make("Box", "box-1")
    expectTypeOf(id).toEqualTypeOf<Id<"Box">>()
    expect(id).toBe("box-1")
    expect(() => Id.make("Box", "")).toThrow(/non-empty/)
  })
})
