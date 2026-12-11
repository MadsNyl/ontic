/**
 * Input candidates for the model checker and the test generator, read off
 * each input field's Effect Schema.
 *
 *   - finite domains are enumerated: a reference ranges over the rows that
 *     exist now (never invented ids), an enum over its literals, a boolean
 *     over true and false, a field with `tryWith` examples over those;
 *   - open domains (text, numbers, times) are sampled from the Schema's
 *     derived Arbitrary (effect/Arbitrary), seeded, so runs replay exactly.
 *     Times are drawn in quarter hours around the current clock, because an
 *     instant in the year 4000 only ever exercises the same refusal.
 *
 * Sampling is off unless asked for (`samples`): the bounded search stays the
 * exhaustive, fast search it was, and hand-written seed inputs still win.
 */
import { Arbitrary, Effect, Schema } from "effect"
import type { AnyRow, WorldView } from "./define.ts"
import { type Field, fieldInfo, MAX_INPUT_TIME, MIN_TIME } from "./fields.ts"

export interface InputOptions {
  /** Values to draw for each open-domain field (0: skip actions that need one). */
  readonly samples?: number
  /** Generator seed. */
  readonly rng?: number
}

const QUARTER = 15 * 60_000
/** Offsets from now, in quarter hours: a day back to four days ahead. */
const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(-96), Schema.isLessThanOrEqualTo(384))

const arbitraries = new WeakMap<Field<any, any>, Arbitrary.Arbitrary<unknown>>()
const arbitraryOf = (field: Field<any, any>, now: number): Arbitrary.Arbitrary<unknown> => {
  if (fieldInfo(field).kind === "time") {
    return Arbitrary.schema(Offset).pipe(Arbitrary.map((n) => Math.min(MAX_INPUT_TIME, Math.max(MIN_TIME, Math.round(now / QUARTER) * QUARTER + n * QUARTER))))
  }
  let arb = arbitraries.get(field)
  if (!arb) arbitraries.set(field, arb = Arbitrary.schema(field.schema as Schema.Codec<unknown>))
  return arb
}

/** Draws, per field (its Schema decides the values), then per key, clock, count and seed. */
const samples = new WeakMap<Field<any, any>, Map<string, ReadonlyArray<unknown>>>()

/** Seeded draws from a field's Schema-derived Arbitrary (memoised: the same field and key give the same values). */
export const sampleField = (field: Field<any, any>, key: string, now: number, count: number, rng: number): ReadonlyArray<unknown> => {
  let cache = samples.get(field)
  if (!cache) samples.set(field, cache = new Map())
  const id = `${key}|${now}|${count}|${rng}`
  const hit = cache.get(id)
  if (hit) return hit
  const drawn = Effect.runSync(Arbitrary.sampleEffect(arbitraryOf(field, now), { count, seed: `${rng}:${key}` }))
  const unique = [...new Map(drawn.map((v) => [JSON.stringify(v), v])).values()]
  if (cache.size > 10_000) cache.clear()
  cache.set(id, unique)
  return unique
}

/** Candidate values for one input field, or undefined when its domain is open and sampling is off. */
export const fieldCandidates = (
  field: Field<any, any>,
  key: string,
  view: WorldView,
  now: number,
  options: InputOptions = {}
): ReadonlyArray<unknown> | undefined => {
  const info = fieldInfo(field)
  if (info.examples) return info.examples
  switch (info.kind) {
    case "ref":
      return (view.all(info.target!) as ReadonlyArray<AnyRow>).map((r) => r.id)
    case "enum":
      return info.values
    case "bool":
      return [true, false]
    default:
      return options.samples ? sampleField(field, key, now, options.samples, options.rng ?? 1) : undefined
  }
}
