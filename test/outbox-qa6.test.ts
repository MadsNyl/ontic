/**
 * QA round 6 (F139, …): one wire representation for outbox payloads: encoded
 * on emit with the writer version's Schema, stored encoded, decoded on
 * delivery with the writer version's Schema. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, f, Interpreter, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Ref, Schema, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DbLive, historyOf, resetSchema, shop, shopEntities } from "./support.ts"

const { action } = builders<typeof shopEntities>()
// A transforming Schema: the program holds numbers, the wire carries strings.
const Amount = Schema.Struct({ cents: Schema.NumberFromString })
const services = { Billing: Amount }
const o = shop(1, shopEntities, {
  services,
  actions: {
    charge: action({ entity: "Thing", creates: true, by: [], description: "", emits: ["Billing"], input: { label: f.text() }, effect: ({ world, input }) => {
      world.emit("Billing", { cents: 1250 })
      return world.create("Thing", { label: input.label })
    } })
  }
})

describe("QA round 6: outbox payloads on the wire (F139)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a codec round-trips: emitted decoded, stored encoded, delivered decoded with the writer's Schema", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const got = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          deliver: (m) => Interpreter.deliver(o, [m], { Billing: (p: unknown) => Ref.update(got, (all) => [...all, p]) }, [{ since: 1, services }])
        })
        expect((yield* engine.run({ action: "charge", actor: { role: "System" }, input: { label: "x" } })).outcome.ok).toBe(true)
        const stored = yield* sql.unsafe<{ payload: string }>(`SELECT payload::text AS payload FROM ontic_outbox`).unprepared
        expect(stored.map((r) => JSON.parse(r.payload))).toEqual([{ cents: "1250" }])
        yield* engine.flush // (the worker, woken by the commit, may already have delivered it)
        expect((yield* engine.outbox).map((m) => [m.delivered, m.attempts])).toEqual([[true, 1]])
        expect(yield* Ref.get(got)).toEqual([{ cents: 1250 }])
      }))
  })
})

describe("QA round 6: a flush is never left waiting by a stopped worker (F144)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a flush queued behind a drain fails with a clear error when the engine stops, and so does one asked afterwards", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const scope = yield* Scope.make()
        const inHandler = yield* Deferred.make<void>()
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: historyOf([o], []),
          deliver: () => Deferred.succeed(inHandler, undefined).pipe(Effect.andThen(Effect.never))
        }).pipe(Scope.provide(scope))
        yield* engine.flush
        yield* engine.run({ action: "charge", actor: { role: "System" }, input: { label: "x" } })
        // The worker is in the handler (a drain is under way); this flush queues behind it.
        yield* Deferred.await(inHandler)
        const queued = yield* Effect.forkChild(engine.flush)
        yield* Scope.close(scope, Exit.void)
        const exit = yield* Fiber.await(queued).pipe(Effect.timeout("2 seconds"), TestClock.withLive)
        expect(Exit.isFailure(exit) ? String(exit.cause) : "flushed").toMatch(/stopped/)
        const after = yield* Effect.exit(engine.flush.pipe(Effect.timeout("2 seconds"), TestClock.withLive))
        expect(Exit.isFailure(after) ? String(after.cause) : "flushed").toMatch(/stopped/)
      }))
  })
})
