/**
 * Pre-publish review, High 6: what one transaction writes (several timer
 * firings, or timers and then an action) is legal step by step, so the
 * database must accept it whatever order the final rows are written in:
 * unique and no-overlap rules are deferred to commit. And the policy for due
 * work that cannot run: an action still runs; the stuck timers are reported.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Exit } from "effect"
import { builders, entity, f, makeEngine, type Ontology, System } from "./lib.ts"
import { DbLive, resetSchema, rowsOf } from "./support.ts"

const T0 = 1_800_000_000_000
const entities = {
  Slot: entity({ fields: { key: f.text(), expiresAt: f.time().opt(), wakeAt: f.time().opt() }, states: ["Waiting", "Idle", "Active"], initial: "Waiting" }),
  Note: entity({ fields: { text: f.text() } })
}
const { action, timer } = builders<typeof entities>()
const spec: Ontology = {
  name: "Slots", namespace: "urn:slots:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities,
  constraints: [{ kind: "unique", name: "oneActivePerKey", entity: "Slot", fields: ["key"], whenStates: ["Active"], message: "one active slot per key" }],
  invariants: [],
  actions: {
    rest: action({ entity: "Slot", from: ["Waiting"], to: "Idle", by: [], internal: true, description: "" }),
    expire: action({ entity: "Slot", from: ["Active"], to: "Idle", by: [], internal: true, description: "", effect: ({ world, target }) => world.update("Slot", target.id, { expiresAt: undefined }) }),
    activate: action({ entity: "Slot", from: ["Idle"], to: "Active", by: [], description: "" }),
    write: action({ entity: "Note", creates: true, by: [], description: "", input: { text: f.text() } })
  },
  timers: {
    rest: timer({ entity: "Slot", state: "Waiting", description: "", at: (s) => s.createdAt + 1_000, actions: ["rest"] }),
    expire: timer({ entity: "Slot", state: "Active", description: "", at: (s) => s.expiresAt ?? Number.MAX_SAFE_INTEGER, actions: ["expire"] })
  },
  scenarios: [],
  seeds: {
    start: {
      description: "A is active with key k until T0+2s; C waits with the same key",
      now: T0,
      build: (w) => {
        const a = w.create("Slot", { key: "k", expiresAt: T0 + 2_000 }, { state: "Active" })
        const c = w.create("Slot", { key: "k", wakeAt: T0 + 3_000 })
        return { a: a.id, c: c.id }
      }
    }
  }
}
// With a timer that activates idle slots, all three steps happen in one advance.
const withActivation: Ontology = {
  ...spec,
  timers: { ...spec.timers, wake: timer({ entity: "Slot", state: "Idle", description: "", at: (s) => s.wakeAt ?? Number.MAX_SAFE_INTEGER, actions: ["activate"] }) }
}

const stateOf = Effect.map(rowsOf("slot"), (rows) => rows.map((r) => `${r["key"]}:${r["state"]}`).sort())

describe("write order (review H6)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("timers that free a unique key and take it again, in one advance, are written whatever the order", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const engine = yield* makeEngine(withActivation, { clock: "virtual", seed: "start" })
        // C rests (T0+1s), then A expires (T0+2s), then C activates (T0+3s); C was touched first.
        const advanced = yield* Effect.exit(engine.advance(T0 + 3_000))
        expect(Exit.isSuccess(advanced) ? advanced.value.report.fired.map((x) => x.action) : String(advanced.cause)).toEqual(["rest", "expire", "activate"])
        expect(yield* stateOf).toEqual(["k:Active", "k:Idle"])
      }))

    it.effect("wall clock: due timers and then the action, in one transaction, are written whatever the order", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const live = Clock.Clock.defaultValue()
        const at = (t: number): Clock.Clock => ({ ...live, currentTimeMillisUnsafe: () => t, currentTimeMillis: Effect.succeed(t), currentTimeNanosUnsafe: () => BigInt(t) * 1_000_000n, currentTimeNanos: Effect.succeed(BigInt(t) * 1_000_000n) })
        const engine = yield* makeEngine(spec, { seed: "start" }).pipe(Effect.provideService(Clock.Clock, at(T0)))
        const { store } = yield* engine.snapshot.pipe(Effect.provideService(Clock.Clock, at(T0)))
        const c = [...store.tables.get("Slot")!.values()].find((s) => s.state === "Waiting")!.id
        // At T0+2.5s: C rests and A expires (timers, first), then the action activates C.
        const run = yield* engine.run({ action: "activate", actor: System, target: c }).pipe(Effect.provideService(Clock.Clock, at(T0 + 2_500)), Effect.exit)
        expect(Exit.isSuccess(run) ? run.value.outcome.ok : String(run.cause)).toBe(true)
        expect(yield* stateOf).toEqual(["k:Active", "k:Idle"])
      }))

    it.effect("due work that cannot run does not hold actions up: the action runs, the stuck timer is reported and stays due", () =>
      Effect.gen(function*() {
        yield* resetSchema
        // `expire` is refused for ever: the slot's state machine has no way out of Active here.
        const stuck: Ontology = { ...spec, actions: { ...spec.actions, expire: action({ entity: "Slot", from: ["Idle"], to: "Idle", by: [], internal: true, description: "" }) } }
        const live = Clock.Clock.defaultValue()
        const at = (t: number): Clock.Clock => ({ ...live, currentTimeMillisUnsafe: () => t, currentTimeMillis: Effect.succeed(t), currentTimeNanosUnsafe: () => BigInt(t) * 1_000_000n, currentTimeNanos: Effect.succeed(BigInt(t) * 1_000_000n) })
        const engine = yield* makeEngine(stuck, { seed: "start" }).pipe(Effect.provideService(Clock.Clock, at(T0)))
        const r = yield* engine.run({ action: "write", actor: System, input: { text: "hello" } }).pipe(Effect.provideService(Clock.Clock, at(T0 + 5_000)))
        expect(r.outcome.ok).toBe(true)
        expect(r.timers?.stuck.map((s) => s.timer)).toEqual(["expire"])
        expect(yield* stateOf).toEqual(["k:Active", "k:Idle"])
      }))
  })
})
