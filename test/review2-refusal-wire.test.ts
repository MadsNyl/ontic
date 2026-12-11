/**
 * Confirming review, item 13: a typed refusal's data is stored in its
 * Schema's encoded form (as outbox payloads are), so `as` decodes it back
 * into the instance, `is` and `as` agree, and the data travels as JSON.
 */
import { Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { builders, emptyStore, entity, Interpreter, type Ontology, Refused, refusal } from "./lib.ts"

const Over = refusal("Over", { limit: Schema.NumberFromString }, ({ limit }) => `More than ${limit}`)
const entities = { Box: entity({ fields: {} }) }
const { action, guard } = builders<typeof entities>()
const spec: Ontology = {
  name: "Boxes", namespace: "urn:boxes:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], timers: {}, scenarios: [], seeds: {},
  actions: { make: action({ entity: "Box", creates: true, by: [], description: "", guards: [guard("max", () => new Over({ limit: 5 }), { fails: [Over] })] }) }
}

describe("refusal data on the wire (review 2, item 13)", () => {
  it("is stored encoded; as() decodes it; is() and as() agree", async () => {
    const error = await Effect.runPromise(Effect.flip(Interpreter.execute(spec, emptyStore(spec), { action: "make", actor: { role: "System" } })).pipe(Interpreter.at(0)))
    expect(error._tag).toBe("Refused")
    if (error._tag !== "Refused") return
    expect(error.refusal?.data).toEqual({ limit: "5" })
    expect(JSON.parse(JSON.stringify(error.refusal?.data))).toEqual({ limit: "5" })
    expect(Refused.is(Over)(error)).toBe(true)
    const over = error.as(Over)
    expect(Option.isSome(over)).toBe(true)
    expect(Option.getOrThrow(over).limit).toBe(5)
    expect(Option.getOrThrow(over).message).toBe("More than 5")
  })
})
