/**
 * QA round 4 (F112, F115–F117, F121): delivery after the outermost commit,
 * from a worker that never holds up an action; claims with a token and a
 * renewed lease; messages of a newer spec left alone; dead letters replayed;
 * a flush that drains and says what is left. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, entity, f, type OutboxMessage, type DeliveryMessage, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Ref, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DbLive, historyOf, resetSchema, shop, shopEntities } from "./support.ts"

const entities = { ...shopEntities, Job: entity({ fields: { label: f.text() }, states: ["Open", "Closed"], initial: "Open" }) }
const { action, timer } = builders<typeof entities>()
const o = shop(1, entities, {
  services: { Log: Schema.String },
  actions: {
    say: action({ entity: "Thing", creates: true, by: [], description: "", emits: ["Log"], input: { label: f.text() }, effect: ({ world, input }) => {
      world.emit("Log", input.label)
      return world.create("Thing", { label: input.label })
    } }),
    quiet: action({ entity: "Thing", creates: true, by: [], description: "", input: { label: f.text() }, effect: ({ world, input }) => world.create("Thing", { label: input.label }) }),
    open: action({ entity: "Job", creates: true, by: [], description: "", input: { label: f.text() }, effect: ({ world, input }) => world.create("Job", { label: input.label }) }),
    close: action({ entity: "Job", from: ["Open"], to: "Closed", by: [], internal: true, description: "", emits: ["Log"], effect: ({ world, target }) => world.emit("Log", `closed ${target.label}`) })
  },
  timers: { closeLater: timer({ entity: "Job", state: "Open", description: "closes after a second", at: (j) => j.createdAt + 1000, actions: ["close"] }) }
})
const h = historyOf([o], [])
type Engine = Effect.Success<ReturnType<typeof makeEngine>>
const act = (engine: Engine, action: string, label: string) => engine.run({ action, actor: { role: "System" }, input: { label } })
const collect = (sent: Ref.Ref<ReadonlyArray<unknown>>) => (m: OutboxMessage) => Ref.update(sent, (all) => [...all, m.payload])
const pending = (engine: Engine) => engine.outbox.pipe(Effect.map((all) => all.filter((m) => !m.delivered && !m.dead)))

describe("QA round 4: outbox (F112): delivery only after the outermost commit", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("an action in an outer transaction that rolls back is never delivered", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: collect(sent) })
        const outer = yield* Effect.exit(sql.withTransaction(Effect.gen(function*() {
          expect((yield* act(engine, "say", "ghost")).outcome.ok).toBe(true)
          return yield* Effect.fail("roll back" as const)
        })))
        expect(Exit.isFailure(outer)).toBe(true)
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual([])
        expect(yield* engine.outbox).toEqual([])
      }))

    it.effect("an action in an outer transaction is delivered once that transaction commits, not before", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: collect(sent) })
        yield* sql.withTransaction(Effect.gen(function*() {
          yield* act(engine, "say", "hello")
          expect(yield* Ref.get(sent)).toEqual([])
        }))
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual(["hello"])
      }))

    it.effect("timers fired by an advance in an outer transaction that rolls back are never delivered", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: collect(sent) })
        yield* act(engine, "open", "j")
        yield* Effect.exit(sql.withTransaction(Effect.gen(function*() {
          expect((yield* engine.advance({ by: 2000 })).report.fired.length).toBe(1)
          return yield* Effect.fail("roll back" as const)
        })))
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual([])
        yield* engine.advance({ by: 2000 })
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual(["closed j"])
      }))

    it.effect("a flush inside a transaction is refused", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: () => Effect.void })
        const exit = yield* Effect.exit(sql.withTransaction(engine.flush))
        expect(Exit.isFailure(exit) ? String(exit.cause) : "flushed").toMatch(/inside a transaction/)
      }))
  })
})

describe("QA round 4: outbox (F117): actions never wait for delivery", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("an action returns while its message's delivery hangs", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const never = yield* Deferred.make<void>()
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: () => Deferred.await(never) })
        const r = yield* act(engine, "say", "slow").pipe(Effect.timeout("5 seconds"), TestClock.withLive)
        expect(r.outcome.ok).toBe(true)
      }))

    it.effect("a handler that throws while building its effect is a delivery failure, not a failed action", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          deliver: () => {
            throw new Error("no transport configured")
          }
        })
        expect((yield* act(engine, "say", "x")).outcome.ok).toBe(true)
        yield* engine.flush
        const [m] = yield* engine.outbox
        expect(m).toMatchObject({ delivered: false, dead: false })
        expect(m!.attempts).toBeGreaterThanOrEqual(1)
        expect(m!.lastError).toMatch(/no transport configured/)
      }))
  })
})

describe("QA round 4: outbox (F115): claims", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a worker whose claim expired can neither fail nor acknowledge the message over its new holder", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const a = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          deliver: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(Effect.fail("late failure" as const)))
        })
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        yield* Effect.forkChild(act(a, "say", "x"))
        yield* Deferred.await(started)
        const b = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: collect(sent) })
        // A's claim holds: B leaves the message alone.
        yield* b.flush
        expect(yield* Ref.get(sent)).toEqual([])
        // A's claim expires (A stalled past its lease); B delivers.
        yield* sql.unsafe(`UPDATE ontic_outbox SET claimed_until = now() - interval '1 second'`)
        yield* b.flush
        expect(yield* Ref.get(sent)).toEqual(["x"])
        // A comes back and reports its failure: too late, it no longer holds the claim.
        yield* Deferred.succeed(release, undefined)
        yield* a.flush
        const [m] = yield* b.outbox
        expect(m).toMatchObject({ delivered: true, dead: false })
        expect(m!.lastError).toBeUndefined()
      }))

    it.effect("a delivery longer than the lease keeps its claim (the lease is renewed)", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const started = yield* Deferred.make<void>()
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const a = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          claimLease: "1 second",
          deliver: (m) => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.sleep("2500 millis")), Effect.andThen(collect(sent)(m)))
        }).pipe(TestClock.withLive)
        yield* act(a, "say", "long")
        yield* Deferred.await(started)
        const b = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: collect(sent) })
        yield* Effect.sleep("1500 millis").pipe(TestClock.withLive)
        yield* b.flush
        expect(yield* Ref.get(sent)).toEqual([])
        yield* a.flush
        expect(yield* Ref.get(sent)).toEqual(["long"])
      }))
  })
})

describe("QA round 4: outbox (F116): spec versions", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("an engine leaves messages of a newer spec alone, and stamps its own", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, maxAttempts: 1, deliver: collect(sent) })
        yield* sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) VALUES ('Log', '"from v2"', 2)`)
        yield* act(engine, "say", "from v1")
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual(["from v1"])
        const rows = yield* sql.unsafe<{ payload: string; spec_version: number; attempts: number; dead_at: unknown }>(`SELECT payload::text AS payload, spec_version, attempts, dead_at FROM ontic_outbox ORDER BY id`).unprepared
        expect(rows.map((r) => [JSON.parse(r.payload), Number(r.spec_version), Number(r.attempts), r.dead_at])).toEqual([["from v2", 2, 0, null], ["from v1", 1, 1, null]])
      }))
  })
})

describe("QA round 4: outbox (F121): recovery", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a dead letter can be replayed by id; anything else cannot", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const up = yield* Ref.make(false)
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          maxAttempts: 1,
          deliver: (m) => Ref.get(up).pipe(Effect.flatMap((ok) => (ok ? collect(sent)(m) : Effect.fail("down" as const))))
        })
        yield* act(engine, "say", "lost")
        yield* engine.flush
        const [dead] = yield* engine.outbox
        expect(dead).toMatchObject({ dead: true, delivered: false })
        yield* Ref.set(up, true)
        yield* engine.replay(dead!.id)
        yield* engine.flush
        expect(yield* Ref.get(sent)).toEqual(["lost"])
        expect(String(yield* Effect.flip(engine.replay(dead!.id)))).toMatch(/not a dead letter/)
        expect(String(yield* Effect.flip(engine.replay(9999)))).toMatch(/not a dead letter/)
      }))

    it.effect("a flush drains every eligible message, beyond one batch, and says what is left", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          deliver: (m) => (m.payload === "bad" ? Effect.fail("bounced" as const) : collect(sent)(m))
        })
        yield* engine.flush // the startup drain is over: what follows is this flush's alone
        yield* sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) SELECT 'Log', to_jsonb('m' || i), 1 FROM generate_series(1, 250) AS i`)
        yield* sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) VALUES ('Log', '"bad"', 1)`)
        const result = yield* engine.flush
        expect(result).toEqual({ delivered: 250, failed: 1, remaining: 1 })
        expect((yield* Ref.get(sent)).length).toBe(250)
        expect((yield* pending(engine)).map((m) => m.payload)).toEqual(["bad"])
      }))

    it.effect("a message whose backoff has passed is retried on the next commit, without retryEvery", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const up = yield* Ref.make(false)
        const delivered = yield* Deferred.make<unknown>()
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          deliver: (m) => Ref.get(up).pipe(Effect.flatMap((ok) => (ok ? Deferred.succeed(delivered, m.payload) : Effect.fail("down" as const))))
        })
        yield* act(engine, "say", "A")
        yield* engine.flush
        expect((yield* pending(engine)).map((m) => m.payload)).toEqual(["A"])
        yield* sql.unsafe(`UPDATE ontic_outbox SET next_attempt_at = now() - interval '1 second'`)
        yield* Ref.set(up, true)
        // A commit that emits nothing still wakes the worker.
        yield* act(engine, "quiet", "nothing to say")
        expect(yield* Deferred.await(delivered).pipe(Effect.timeout("5 seconds"), TestClock.withLive)).toBe("A")
      }))
  })
})

export type { DeliveryMessage }
