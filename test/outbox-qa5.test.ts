/**
 * QA round 5 (F132, F133): the handler learns which spec version wrote a
 * message; the worker's claims survive interruption, it finds messages other
 * processes wrote without being told, and a flush is bounded. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, f, type DeliveryMessage, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Ref, Schema, Scope } from "effect"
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
const h = historyOf([o], [])
const insert = (payload: string, version = 1) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) VALUES ('Log', $1::jsonb, $2)`, [JSON.stringify(payload), version]))

describe("QA round 5: outbox messages carry their writer's version to the handler (F132)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("the handler gets specVersion: the stamp, or 0 for messages from before stamping", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const got = yield* Ref.make<ReadonlyArray<[unknown, number]>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: (m: DeliveryMessage) => Ref.update(got, (all) => [...all, [m.payload, m.specVersion] as [unknown, number]]) })
        yield* engine.flush
        yield* insert("legacy", 0)
        yield* engine.run({ action: "say", actor: { role: "System" }, input: { label: "now" } })
        yield* engine.flush
        expect([...(yield* Ref.get(got))].sort()).toEqual([["legacy", 0], ["now", 1]])
      }))
  })
})

describe("QA round 5: the delivery worker's lifecycle (F133)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a worker stopped while it holds a claim gives the claim back (the stop lands at a barrier in the handler)", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const scope = yield* Scope.make()
        const inHandler = yield* Deferred.make<void>()
        const a = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: () => Deferred.succeed(inHandler, undefined).pipe(Effect.andThen(Effect.never)) }).pipe(Scope.provide(scope))
        yield* a.flush
        yield* insert("x")
        yield* Effect.forkDetach(a.flush)
        // The claim is made and the handler holds it: stop the engine exactly there.
        yield* Deferred.await(inHandler)
        expect((yield* sql.unsafe<{ token: string | null }>(`SELECT claim_token AS token FROM ontic_outbox`).unprepared)[0]!.token).not.toBeNull()
        yield* Scope.close(scope, Exit.void)
        const rows = yield* sql.unsafe<{ token: string | null; delivered: boolean }>(`SELECT claim_token AS token, delivered_at IS NOT NULL AS delivered FROM ontic_outbox`).unprepared
        expect(rows).toEqual([{ token: null, delivered: false }])
      }))

    it.effect("an idle worker finds messages another process wrote, without retryEvery", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const delivered = yield* Deferred.make<unknown>()
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: h, deliver: (m) => Deferred.succeed(delivered, m.payload) })
        yield* engine.flush
        yield* Effect.sleep("200 millis").pipe(TestClock.withLive) // the worker has looked, found nothing, and waits
        yield* insert("from elsewhere") // no commit of this engine's, no signal
        yield* TestClock.adjust("1 minute")
        expect(yield* Deferred.await(delivered).pipe(Effect.timeout("5 seconds"), TestClock.withLive)).toBe("from elsewhere")
      }))

    it.effect("a flush ends at the messages there were when it started, however fast new ones arrive", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const sql = yield* SqlClient.SqlClient
        const sent = yield* Ref.make(0)
        const engine = yield* makeEngine(o, {
          clock: "virtual", seed: "start",
          history: h,
          // Every delivery makes another message (up to 50, so a broken bound still ends).
          deliver: () => Ref.updateAndGet(sent, (n) => n + 1).pipe(Effect.flatMap((n) => (n < 50 ? sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) VALUES ('Log', '"more"', 1)`).pipe(Effect.asVoid) : Effect.void)), Effect.orDie)
        })
        yield* engine.flush
        for (const p of ["a", "b", "c"]) yield* insert(p)
        const result = yield* engine.flush
        expect(result.delivered).toBe(3)
        expect(result.remaining).toBe(3)
      }))
  })
})
