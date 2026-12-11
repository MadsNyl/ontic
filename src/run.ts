/**
 * Running actions as Effects.
 *
 * The interpreter core (`execute`, `advance` in interpreter.ts) stays a pure,
 * synchronous function: the model checker and the test generator call it
 * hundreds of thousands of times. This module is the Effect boundary on top
 * of it:
 *
 *   - time comes from Effect's `Clock`, so `TestClock` drives the virtual clock;
 *   - refusals are typed errors: `Refused` (role, state, input, guards — with
 *     the guards' tagged refusals inside), `LedgerViolation` (shape,
 *     constraints, invariants, undeclared writes) and `ActionCrashed`;
 *   - side effects leave the action as outbox messages, delivered after commit
 *     by the services the spec declares (`deliver`).
 *
 * Use it as `Interpreter.execute(o, store, request)`.
 */
import { Clock, Effect, Option, Schema } from "effect"
import type { Actor, Ontology } from "./define.ts"
import {
  advance as advanceCore,
  execute as executeCore,
  type InterpreterOptions,
  type OutboxMessage,
  type Outcome,
  type TimerReport,
  VIOLATION_LAYERS,
  type Violation
} from "./interpreter.ts"
import type { RefusalClass } from "./refusals.ts"
import type { SkippedRule } from "./rules.ts"
import type { Change, Store } from "./world.ts"

export const ViolationSchema = Schema.Struct({
  layer: Schema.Literals(VIOLATION_LAYERS),
  rule: Schema.String,
  message: Schema.String,
  entity: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  /** The tag of a typed refusal (e.g. "SeatTaken"), when the guard returned one. */
  tag: Schema.optional(Schema.String),
  /** The facts the refusal carries. */
  data: Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
})

/** The action was refused before its effect ran: role, state, input or a guard. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  action: Schema.String,
  violations: Schema.Array(ViolationSchema)
}) {
  /** The first typed refusal among the violations, if a guard returned one (the same type as each violation). */
  get refusal(): typeof ViolationSchema.Type | undefined {
    return this.violations.find((v) => v.tag !== undefined)
  }

  /** Whether a guard refused with this refusal class. */
  has(refusal: RefusalClass<any, any>): boolean {
    return this.violations.some((v) => v.tag === refusal.identifier)
  }

  /**
   * The refusal of this class, decoded back into an instance with its typed
   * fields (and message), or none when no guard refused with it.
   */
  as<R extends RefusalClass<any, any>>(refusal: R): Option.Option<R["Type"]> {
    const found = this.violations.find((v) => v.tag === refusal.identifier)
    if (!found) return Option.none()
    return Schema.decodeUnknownOption(refusal as unknown as Schema.Codec<R["Type"], unknown>)({ ...found.data, _tag: refusal.identifier })
  }

  /** A guard for errors: a `Refused` whose guards refused with this refusal class. */
  static is(refusal: RefusalClass<any, any>): (u: unknown) => u is Refused {
    return (u): u is Refused => u instanceof Refused && u.has(refusal)
  }
}

/** The guards allowed it but the result breaks layer 3–5 rules (or writes an undeclared state). */
export class LedgerViolation extends Schema.TaggedError<LedgerViolation>()("LedgerViolation", {
  action: Schema.String,
  violations: Schema.Array(ViolationSchema)
}) {}

/** The action's code threw. */
export class ActionCrashed extends Schema.TaggedError<ActionCrashed>()("ActionCrashed", {
  action: Schema.String,
  message: Schema.String
}) {}

export type ActionError = Refused | LedgerViolation | ActionCrashed

/**
 * A Clock pinned at one instant: the engine's virtual clock (stored in the
 * database) or a replayed moment. Time does not pass at a pinned instant, so
 * `sleep` returns at once.
 */
export const pinnedClock = (now: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => now,
  currentTimeMillis: Effect.succeed(now),
  currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
  sleep: () => Effect.void
})

/** Run `effect` at `now`: `Interpreter.execute(o, store, req).pipe(Interpreter.at(now))`. */
export const at = (now: number) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Clock.Clock, pinnedClock(now))

const PRECHECK = new Set(["action", "role", "state", "input", "guard"])

/**
 * Sort an interpreter refusal into a typed error. A refusal of a nested
 * (cascaded) action is a ledger-level failure of the outer one: its guards
 * allowed it, so the spec has a hole.
 */
export const classify = (action: string, violations: ReadonlyArray<Violation>): ActionError => {
  const crash = violations.find((v) => v.rule === "crash")
  if (crash) return new ActionCrashed({ action, message: crash.message })
  const own = violations.every((v) => PRECHECK.has(v.layer) && !v.message.includes("(cascade)") && !v.rule.endsWith(".writes") && !v.rule.endsWith(".emits") && !v.rule.endsWith(".fails"))
  return own ? new Refused({ action, violations }) : new LedgerViolation({ action, violations })
}

export interface Executed {
  readonly store: Store
  readonly changes: ReadonlyArray<Change>
  readonly subject: string | undefined
  readonly ran: ReadonlyArray<string>
  readonly outbox: ReadonlyArray<OutboxMessage>
  readonly now: number
  /** With `complete`: the rules the ledger could not decide on the partly loaded world, and why. */
  readonly skipped?: ReadonlyArray<SkippedRule>
  /** With `complete`: rules checked where they could be, but not on every row. */
  readonly partial?: ReadonlyArray<SkippedRule>
}

export interface ActionRequest {
  readonly action: string
  readonly actor: Actor
  readonly target?: string | undefined
  readonly input?: Record<string, unknown> | undefined
}

/** Run one action now (by `Clock`). Nothing is committed: the caller keeps or drops `store`. */
export const execute = (
  o: Ontology,
  store: Store,
  req: ActionRequest,
  options: InterpreterOptions = {}
): Effect.Effect<Executed, ActionError> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const outcome: Outcome = executeCore(o, store, { ...req, now }, options)
    return outcome.ok
      ? Effect.succeed({
        store: outcome.store,
        changes: outcome.changes,
        subject: outcome.subject,
        ran: outcome.ran,
        outbox: outcome.outbox,
        now,
        ...(outcome.skipped ? { skipped: outcome.skipped } : {}),
        ...(outcome.partial ? { partial: outcome.partial } : {})
      })
      : Effect.fail(classify(req.action, outcome.violations))
  })

/** Fire every timer due between `from` and now (by `Clock`). */
export const advance = (
  o: Ontology,
  store: Store,
  from: number,
  options: InterpreterOptions = {}
): Effect.Effect<{ readonly store: Store; readonly report: TimerReport; readonly changes: ReadonlyArray<Change>; readonly outbox: ReadonlyArray<OutboxMessage>; readonly now: number }> =>
  Effect.map(Clock.currentTimeMillis, (now) => ({ ...advanceCore(o, store, Math.max(now, from), { ...options, from }), now: Math.max(now, from) }))

/**
 * Deliver outbox messages after commit. `handlers` maps each declared service
 * to the Effect that performs it; payloads are decoded with the service's
 * Schema first. A message for a service without a handler is a defect.
 */
export const deliver = <E, R>(
  o: Ontology,
  outbox: ReadonlyArray<OutboxMessage>,
  handlers: Readonly<Record<string, (payload: any) => Effect.Effect<void, E, R>>>,
  /**
   * The services' payload Schemas by the version they were introduced in: a
   * stored message is decoded with the ones in force when it was written
   * (`specVersion`), not today's. Without it, every message is decoded with `o.services`.
   */
  history?: ServiceHistory
): Effect.Effect<void, E | Schema.SchemaError, R> =>
  Effect.forEach(outbox, (m): Effect.Effect<void, E | Schema.SchemaError, R> => {
    const schema = (history && m.specVersion !== undefined ? servicesAt(history, m.specVersion) : o.services)?.[m.service]
    const handler = handlers[m.service]
    if (!schema || !handler) return Effect.die(new Error(`No service ${m.service} to deliver to`))
    return Effect.flatMap(Schema.decodeUnknownEffect(schema as Schema.Codec<unknown>)(m.payload), handler)
  }, { discard: true })

/** Payload Schemas of the services, each entry in force from version `since` until the next one. */
export type ServiceHistory = ReadonlyArray<{ readonly since: number; readonly services: Readonly<Record<string, Schema.Top>> }>

/** The services in force at `version` (messages stamped 0, written before stamping, get the first). */
export const servicesAt = (history: ServiceHistory, version: number): Readonly<Record<string, Schema.Top>> => {
  const sorted = [...history].sort((a, b) => a.since - b.since)
  return [...sorted].reverse().find((h) => h.since <= version)?.services ?? sorted[0]!.services
}
