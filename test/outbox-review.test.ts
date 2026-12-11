/**
 * QA round 3 (F105): outbox delivery is separate from actions, acked per
 * message, outside the engine's lock, and one failing message blocks nothing.
 * (Since QA round 4 delivery is the engine's worker's: tests wait with flush.)
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, f, type OutboxMessage, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Ref, Schema, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DbLive, historyOf, resetSchema, shop, shopEntities } from "./support.ts"

const { action } = builders<typeof shopEntities>()
const o = shop(1, shopEntities, {
  services: { Log: Schema.String },
  actions: {
    say: action({ entity: "Thing", creates: true, by: [], description: "", emits: ["Log"], input: { label: f.text() }, effect: ({ world, input }) => {
      world.emit("Log", input.label)
      return world.create("Thing", { label: input.label })
    } })
  }
})
const say = (engine: Effect.Success<ReturnType<typeof makeEngine>>, label: string) => engine.run({ action: "say", actor: { role: "System" }, input: { label } })
type Delivered = { readonly id: number; readonly payload: unknown }

describe("outbox delivery (F105)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("an ack that fails after a delivery neither fails the action nor replays messages already acked", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<Delivered>>([])
        const up = yield* Ref.make(false)
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          deliver: (m) =>
            Effect.gen(function*() {
              if (!(yield* Ref.get(up))) return yield* Effect.fail("down" as const)
              yield* Ref.update(sent, (all) => [...all, { id: (m as { id: number }).id, payload: m.payload }])
              // Delivering B also breaks the acknowledgement of B (and only B).
              if (m.payload === "B") yield* sql.unsafe(`ALTER TABLE ontic_outbox ADD CONSTRAINT no_ack_for_b CHECK (delivered_at IS NULL OR payload::text <> '"B"')`)
            })
        })
        yield* say(engine, "A")
        yield* engine.flush // delivery fails: A stays pending
        yield* Ref.set(up, true)
        const b = yield* say(engine, "B")
        expect(b.outcome.ok).toBe(true)
        // A is backing off after its failure; an explicit flush delivers it now.
        yield* engine.flush
        expect((yield* Ref.get(sent)).map((d) => d.payload).sort()).toEqual(["A", "B"])
        yield* sql.unsafe(`ALTER TABLE ontic_outbox DROP CONSTRAINT no_ack_for_b`)
        yield* engine.flush
        const again = (yield* Ref.get(sent)).slice(2)
        // At least once: B may come again (with the same id, its idempotency key); A, acked, does not.
        expect(again.map((d) => d.payload)).not.toContain("A")
        const ids = (yield* Ref.get(sent)).filter((d) => d.payload === "B").map((d) => d.id)
        expect(new Set(ids).size).toBe(1)
      }))

    it.effect("a message that keeps failing does not hold up the others, and is set aside after its attempts", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          maxAttempts: 3,
          deliver: (m) => (m.payload === "bad" ? Effect.fail("bounced" as const) : Ref.update(sent, (all) => [...all, m.payload]))
        })
        yield* say(engine, "bad")
        yield* say(engine, "good")
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual(["good"])
        for (let i = 0; i < 3; i++) yield* engine.flush
        const bad = (yield* engine.outbox).find((m) => m.payload === "bad")!
        expect(bad).toMatchObject({ delivered: false, dead: true, attempts: 3 })
      }))
  })
})

describe("outbox delivery outside the engine's lock (F105)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a slow delivery does not hold up actions", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          deliver: (m) => (m.payload === "slow" ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))) : Effect.void)
        })
        const slow = yield* Effect.forkChild(say(engine, "slow"))
        yield* Deferred.await(started)
        // The slow delivery is under way; another action must not wait for it.
        const quick = yield* say(engine, "quick").pipe(Effect.timeout("5 seconds"), TestClock.withLive)
        expect(quick.outcome.ok).toBe(true)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(slow)
      }))

    it.effect("an engine stopped during a delivery neither repeats what it acknowledged nor strands what it was delivering", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const secondStarted = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          deliver: (m: OutboxMessage) =>
            m.payload === "second" ? Deferred.succeed(secondStarted, undefined).pipe(Effect.andThen(Effect.never)) : Ref.update(sent, (all) => [...all, m.payload])
        }).pipe(Scope.provide(scope))
        yield* say(engine, "first")
        yield* say(engine, "second")
        yield* Deferred.await(secondStarted)
        // Stopping the engine interrupts its worker mid-delivery: the claim is given up at once.
        yield* Scope.close(scope, Exit.void)
        const again = yield* makeEngine(o, { clock: "virtual", seed: "start", history: historyOf([o], []), deliver: (m) => Ref.update(sent, (all) => [...all, m.payload]) })
        yield* again.flush
        expect(yield* Ref.get(sent)).toEqual(["first", "second"])
      }))
  })
})
