/**
 * Typed guard failures.
 *
 * A guard may answer `true`, a sentence (the original form), or a refusal: a
 * Schema tagged error such as `SeatTaken`, carrying the facts behind the
 * refusal and a human message. Because a refusal is a Schema, it can travel
 * over the HttpApi as a typed error, be matched by tag in the UIs, and be
 * described to an agent, while guards stay plain synchronous predicates.
 */
import { Schema } from "effect"

/** A refusal value as guards return it. */
export interface Refusal {
  readonly _tag: string
  readonly message: string
}

/** A declared refusal: a Schema tagged error class with a message. */
export interface RefusalClass<Tag extends string = string, Fields extends Schema.Struct.Fields = Schema.Struct.Fields> extends Schema.Top {
  new(fields: Schema.Struct.Type<Fields>): Refusal & { readonly _tag: Tag } & Schema.Struct.Type<Fields>
  readonly Type: Refusal & { readonly _tag: Tag } & Schema.Struct.Type<Fields>
  readonly Encoded: { readonly _tag: Tag } & Schema.Struct.Encoded<Fields>
  readonly DecodingServices: never
  readonly EncodingServices: never
  readonly identifier: Tag
  readonly fields: Fields
}

/**
 * Declare a refusal. `message` turns its fields into the sentence people read.
 *
 * ```ts
 * export const SeatTaken = refusal("SeatTaken", { session: f.ref("Session").schema }, () => "The class is full; join the waitlist")
 * // in a guard:  return freeSeats(...) > 0 || new SeatTaken({ session: s.id })
 * ```
 */
export const refusal = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  fields: Fields,
  message: (fields: Schema.Struct.Type<Fields>) => string
): RefusalClass<Tag, Fields> => {
  // A generic class cannot extend a Schema class built from type parameters, so the base is typed loosely here.
  const Base = Schema.TaggedError<any>()(tag, fields as Schema.Struct.Fields, { httpApiStatus: 422, description: `Refused: ${tag}` } as never) as unknown as new(props: object) => Error
  class Declared extends Base {
    static readonly identifier = tag
    override get message() {
      return message(this as never)
    }
  }
  return Declared as never
}

export const isRefusal = (u: unknown): u is Refusal =>
  typeof u === "object" && u !== null && typeof (u as Refusal)._tag === "string" && typeof (u as Refusal).message === "string"

/** The facts a refusal carries, as plain JSON (its fields without the tag). */
export const refusalData = (r: Refusal): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(r)) if (k !== "_tag" && k !== "message" && k !== "stack" && k !== "cause") out[k] = v
  return out
}
