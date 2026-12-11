/**
 * S2: the outbox model test (QA4, extended in QA5 F136). Several engines
 * (each with its delivery worker) share one database; a seeded script runs
 * actions (some in transactions that roll back), claims that expire under a
 * stalled worker, restarts mid-delivery, and an upgrade to v2 while v1
 * engines keep running and v2 engines send. Handlers are slow, quick, past
 * the timeout, failing or throwing, decided by (seed, message, attempt) so
 * the scheduling of workers cannot change what a handler does. Every handler
 * call is logged before any handler code runs. Afterwards, with no flush and
 * no claim cleared by hand (expired leases and the worker's poll recover):
 *
 *   - every committed message was delivered or set aside as a dead letter;
 *   - no message of a rolled-back transaction was ever handed to a handler;
 *   - no worker was handed a message of a newer spec than its own;
 *   - no two handler calls had the same message and attempt (one claim each);
 *   - a database trigger saw no acknowledgement or failure written without a
 *     claim, and no change to a message after it was acknowledged.
 *
 * A second test forces, with barriers, a worker to finish after its claim
 * passed to another, and checks the row stays as the new holder left it.
 *
 * ONTIC_OUTBOX_MODEL_SEEDS sets the number of seeds (default 12 on PGlite,
 * 6 on Postgres); ONTIC_OUTBOX_MODEL_DEBUG=<file> writes the totals.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { builders, f, migration, type Ontology, type DeliveryMessage, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DbLive, historyOf, resetSchema, shop, shopEntities } from "./support.ts"

const SEEDS = Number(process.env["ONTIC_OUTBOX_MODEL_SEEDS"] ?? (process.env["ONTIC_TEST_DATABASE_URL"] ? 6 : 12))
const STEPS = 40
const MAX_ATTEMPTS = 3

const prng = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const { action } = builders<typeof shopEntities>()
const spec = (version: number): Ontology =>
  shop(version, shopEntities, {
    services: { Log: Schema.String },
    actions: {
      say: action({ entity: "Thing", creates: true, by: [], description: "", emits: ["Log"], input: { label: f.text() }, effect: ({ world, input }) => {
        world.emit("Log", input.label)
        return world.create("Thing", { label: input.label })
      } })
    }
  })
const specs = [spec(1), spec(2)]
const h = historyOf(specs, [migration({ from: 1, to: 2, description: "a new version, same shape" })])

const WATCH = [
  `CREATE TABLE outbox_violations (what text NOT NULL, id bigint NOT NULL)`,
  `CREATE FUNCTION outbox_watch() RETURNS trigger AS $$ BEGIN
    IF OLD.delivered_at IS NOT NULL AND (NEW.delivered_at IS DISTINCT FROM OLD.delivered_at OR NEW.last_error IS DISTINCT FROM OLD.last_error
      OR NEW.dead_at IS DISTINCT FROM OLD.dead_at OR NEW.attempts <> OLD.attempts OR NEW.claim_token IS NOT NULL) THEN
      INSERT INTO outbox_violations VALUES ('changed after it was acknowledged', OLD.id);
    END IF;
    IF OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL AND OLD.claim_token IS NULL THEN
      INSERT INTO outbox_violations VALUES ('acknowledged without a claim', OLD.id);
    END IF;
    IF OLD.last_error IS DISTINCT FROM NEW.last_error AND NEW.last_error IS NOT NULL AND OLD.claim_token IS NULL THEN
      INSERT INTO outbox_violations VALUES ('failure recorded without a claim', OLD.id);
    END IF;
    IF NEW.dead_at IS NOT NULL AND NEW.delivered_at IS NOT NULL THEN
      INSERT INTO outbox_violations VALUES ('both delivered and dead', OLD.id);
    END IF;
    RETURN NEW;
  END $$ LANGUAGE plpgsql`,
  `CREATE TRIGGER outbox_watch BEFORE UPDATE ON ontic_outbox FOR EACH ROW EXECUTE FUNCTION outbox_watch()`
]

/** One handler call, logged before the handler's own code runs. */
interface Call { readonly id: number; readonly label: string; readonly writer: number; readonly worker: string; readonly workerVersion: number; readonly attempt: number; done?: "ok" | "failed" }

/** What a handler does with a message on an attempt: a function of the seed, the message and the attempt only. */
const behaviour = (seed: number, id: number, attempt: number) => {
  const roll = prng(seed * 1_000_003 + id * 7919 + attempt)()
  return roll < 0.05 ? "throw" as const : roll < 0.15 ? "timeout" as const : roll < 0.35 ? "fail" as const : "ok" as const
}

describe("S2: the outbox model", () => {
  it.layer(DbLive, { timeout: 600_000 })((it) => {
    it.effect(`committed messages are delivered or dead, and only by their claim's holder (${SEEDS} seeds × ${STEPS} steps)`, () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const totals = { committed: 0, rolledBack: 0, refused: 0, calls: 0, delivered: 0, dead: 0, restartsMidDelivery: 0, restarts: 0, claimsExpired: 0, crashedClaims: 0, v2SentWithV1Workers: 0 }
        for (let n = 0; n < SEEDS; n++) {
          const script = prng(7000 + n)
          yield* resetSchema
          const calls: Array<Call> = []
          const active = new Set<string>()
          let workers = 0
          const handler = (worker: string, workerVersion: number, healthy: boolean) => (m: DeliveryMessage) => {
            const call: Call = { id: m.id, label: String(m.payload), writer: m.specVersion, worker, workerVersion, attempt: m.attempt }
            calls.push(call)
            const does = healthy ? "ok" : behaviour(n, m.id, m.attempt)
            if (does === "throw") {
              call.done = "failed"
              throw new Error(`thrown for ${call.label}`)
            }
            // Active from the moment the handler's effect runs until it ends, however it ends (a finalizer).
            const key = `${worker}:${m.id}:${m.attempt}`
            return Effect.sync(() => active.add(key)).pipe(
              Effect.andThen(Effect.sleep(does === "timeout" ? 120 : (m.id * 7 + m.attempt) % 10)),
              Effect.andThen(does === "fail" ? Effect.fail(`refused ${call.label}`) : Effect.void),
              Effect.tap(() => Effect.sync(() => (call.done = "ok"))),
              Effect.tapError(() => Effect.sync(() => (call.done = "failed"))),
              Effect.ensuring(Effect.sync(() => active.delete(key)))
            )
          }
          const engines: Array<{ readonly name: string; readonly version: number; readonly scope: Scope.Closeable; readonly engine: Effect.Success<ReturnType<typeof makeEngine>> }> = []
          let dbVersion = 1
          const start = (version: number, healthy = false) =>
            Effect.gen(function*() {
              const scope = yield* Scope.make()
              const name = `w${workers++}`
              const engine = yield* makeEngine(specs[version - 1]!, {
                clock: "virtual", seed: "start",
                history: h,
                maxAttempts: MAX_ATTEMPTS,
                deliveryTimeout: "60 millis",
                claimLease: "300 millis",
                retryEvery: "100 millis",
                deliver: handler(name, version, healthy)
              }).pipe(Scope.provide(scope))
              const started = { name, version, scope, engine }
              engines.push(started)
              return started
            })
          const inFlight = (worker: string) => [...active].some((k) => k.startsWith(`${worker}:`))
          yield* start(1)
          for (const statement of WATCH) yield* sql.unsafe(statement)
          yield* start(1)

          // Each committed message, with the version of the engine whose commit wrote it.
          const committed = new Map<string, number>()
          const rolledBack = new Set<string>()
          for (let step = 0; step < STEPS; step++) {
            const roll = script()
            const pick = engines[Math.floor(script() * engines.length)]!
            const label = `s${n}-m${step}`
            if (dbVersion === 1 && step === Math.floor(STEPS / 3)) {
              // The upgrade: a v2 engine migrates the database; the v1 engines keep their workers, and v2 sends.
              const v2 = yield* start(2)
              dbVersion = 2
              const r = yield* Effect.exit(v2.engine.run({ action: "say", actor: { role: "System" }, input: { label } }))
              if (Exit.isSuccess(r) && r.value.outcome.ok) {
                committed.set(label, 2)
                if (engines.some((e) => e.version === 1)) totals.v2SentWithV1Workers++
              }
            } else if (roll < 0.45) {
              const r = yield* Effect.exit(pick.engine.run({ action: "say", actor: { role: "System" }, input: { label } }))
              if (Exit.isSuccess(r) && r.value.outcome.ok) {
                committed.set(label, pick.version)
                if (pick.version === 2 && engines.some((e) => e.version === 1)) totals.v2SentWithV1Workers++
              } else totals.refused++ // a v1 engine after the upgrade
            } else if (roll < 0.6) {
              yield* Effect.exit(sql.withTransaction(pick.engine.run({ action: "say", actor: { role: "System" }, input: { label } }).pipe(Effect.andThen(Effect.fail("roll back" as const)))))
              rolledBack.add(label)
            } else if (roll < 0.7) {
              // A stalled worker: every live claim's lease runs out.
              const expired = yield* sql.unsafe(`UPDATE ontic_outbox SET claimed_until = now() - interval '1 second' WHERE claim_token IS NOT NULL AND claimed_until > now() RETURNING id`).unprepared
              totals.claimsExpired += expired.length
            } else if (roll < 0.8 && engines.length > 1) {
              // A restart (counted as mid-delivery only when its worker was in a handler).
              if (inFlight(pick.name)) totals.restartsMidDelivery++
              totals.restarts++
              engines.splice(engines.indexOf(pick), 1)
              yield* Scope.close(pick.scope, Exit.void)
              // Keep a v1 engine running after the upgrade while there is one.
              yield* start(pick.version === 1 && dbVersion === 2 && script() < 0.5 ? 2 : pick.version === 1 && dbVersion === 1 ? 1 : dbVersion)
            } else if (roll < 0.9) {
              yield* Effect.exit(pick.engine.flush)
            } else {
              yield* Effect.sleep(Math.floor(script() * 30))
            }
          }

          // Settle: stop the chaos. A crashed worker leaves claims behind (token, lease not yet over); one
          // healthy worker of the latest version recovers everything by itself: no flush, no claim cleared.
          for (const e of engines.splice(0)) yield* Scope.close(e.scope, Exit.void)
          const crashed = (yield* sql.unsafe<{ id: string }>(`UPDATE ontic_outbox SET claim_token = 'crashed', claimed_until = now() + interval '400 milliseconds' WHERE id IN (SELECT id FROM ontic_outbox WHERE delivered_at IS NULL AND dead_at IS NULL ORDER BY id LIMIT 2) RETURNING id`).unprepared).map((r) => Number(r.id))
          totals.crashedClaims += crashed.length
          const last = yield* start(dbVersion, true)
          let pending = Number.POSITIVE_INFINITY
          for (let i = 0; i < 200 && pending > 0; i++) {
            yield* Effect.sleep(50)
            pending = Number((yield* sql.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ontic_outbox WHERE delivered_at IS NULL AND dead_at IS NULL`).unprepared)[0]!.n)
          }
          const rows = yield* sql.unsafe<{ id: string; label: string; v: number; delivered: boolean; dead: boolean; attempts: number }>(
            `SELECT id, payload #>> '{}' AS label, spec_version AS v, delivered_at IS NOT NULL AS delivered, dead_at IS NOT NULL AS dead, attempts FROM ontic_outbox ORDER BY id`
          ).unprepared
          yield* Scope.close(last.scope, Exit.void)
          const violations = yield* sql.unsafe<{ what: string; id: string }>(`SELECT what, id FROM outbox_violations`).unprepared
          const context = `seed ${n}`

          expect(violations, context).toEqual([])
          expect(pending, `${context}: still pending after the healthy worker had 10 s`).toBe(0)
          expect(rows.map((r) => r.label).sort(), context).toEqual([...committed.keys()].sort())
          // Stamps: the row and every handler call say the version whose commit wrote the message.
          for (const r of rows) expect(Number(r.v), `${context}: ${r.label}'s row stamp`).toBe(committed.get(r.label))
          for (const c of calls) expect(c.writer, `${context}: ${c.label}'s stamp as the handler got it`).toBe(committed.get(c.label))
          // The claims a crashed worker left: the healthy worker took each over once its lease ran out, and delivered it.
          for (const id of crashed) {
            expect(rows.find((r) => Number(r.id) === id)?.delivered, `${context}: crashed claim ${id} not recovered`).toBe(true)
            expect(calls.some((c) => c.id === id && c.worker === last.name && c.done === "ok"), `${context}: crashed claim ${id} not delivered by the recovering worker`).toBe(true)
          }
          const claims = new Set<string>()
          for (const c of calls) {
            expect(c.workerVersion, `${context}: ${c.label} (written by v${c.writer}) handed to a v${c.workerVersion} worker`).toBeGreaterThanOrEqual(c.writer)
            expect(claims.has(`${c.id}:${c.attempt}`), `${context}: ${c.label} attempt ${c.attempt} handed out twice`).toBe(false)
            claims.add(`${c.id}:${c.attempt}`)
          }
          for (const r of rows) {
            expect(r.delivered || r.dead, `${context}: ${r.label} neither delivered nor dead`).toBe(true)
            if (r.delivered) expect(calls.some((c) => c.label === r.label && c.done === "ok"), `${context}: ${r.label} acknowledged, never delivered`).toBe(true)
            if (r.dead) expect(Number(r.attempts), `${context}: ${r.label} dead too soon`).toBeGreaterThanOrEqual(MAX_ATTEMPTS)
          }
          for (const label of rolledBack) expect(calls.some((c) => c.label === label), `${context}: ${label} was rolled back but handed to a handler`).toBe(false)
          totals.committed += committed.size
          totals.rolledBack += rolledBack.size
          totals.calls += calls.length
          totals.delivered += rows.filter((r) => r.delivered).length
          totals.dead += rows.filter((r) => r.dead).length
        }
        // The model is only worth something if it exercised what it claims to.
        expect(totals.delivered).toBeGreaterThan(0)
        expect(totals.dead).toBeGreaterThan(0)
        expect(totals.v2SentWithV1Workers).toBeGreaterThan(0)
        expect(totals.claimsExpired).toBeGreaterThan(0)
        expect(totals.restartsMidDelivery).toBeGreaterThan(0)
        if (process.env["ONTIC_OUTBOX_MODEL_DEBUG"]) {
          const { appendFileSync } = yield* Effect.promise(() => import("node:fs"))
          appendFileSync(process.env["ONTIC_OUTBOX_MODEL_DEBUG"], `outbox model: ${SEEDS} seeds × ${STEPS} steps: ${JSON.stringify(totals)}\n`)
        }
      }).pipe(TestClock.withLive), 600_000)

    for (const late of ["acknowledges", "fails"] as const) {
      it.effect(`a worker that ${late === "acknowledges" ? "delivers" : "fails"} after its claim passed to another leaves the row as the new holder has it`, () =>
        Effect.gen(function*() {
          const sql = yield* SqlClient.SqlClient
          yield* resetSchema
          const aIn = yield* Deferred.make<void>()
          const aGo = yield* Deferred.make<void>()
          const bIn = yield* Deferred.make<void>()
          const bGo = yield* Deferred.make<void>()
          const quiet = { clock: "virtual", seed: "start", history: historyOf([specs[0]!], []), retryEvery: "1 hour" } as const
          const a = yield* makeEngine(specs[0]!, { ...quiet, deliver: () => Deferred.succeed(aIn, undefined).pipe(Effect.andThen(Deferred.await(aGo)), Effect.andThen(late === "fails" ? Effect.fail("late" as const) : Effect.void)) })
          yield* a.flush
          const b = yield* makeEngine(specs[0]!, { ...quiet, deliver: () => Deferred.succeed(bIn, undefined).pipe(Effect.andThen(Deferred.await(bGo))) })
          yield* b.flush
          yield* sql.unsafe(`INSERT INTO ontic_outbox (service, payload, spec_version) VALUES ('Log', '"x"', 1)`)
          const aRun = yield* Effect.forkChild(a.flush)
          yield* Deferred.await(aIn)
          // A stalls past its lease; B claims the message and is delivering it.
          yield* sql.unsafe(`UPDATE ontic_outbox SET claimed_until = now() - interval '1 second'`)
          const bRun = yield* Effect.forkChild(b.flush)
          yield* Deferred.await(bIn)
          const row = sql.unsafe<Record<string, unknown>>(`SELECT attempts, claim_token, claimed_until, delivered_at, last_error, next_attempt_at, dead_at FROM ontic_outbox`).unprepared
          const held = yield* row
          // A finishes while B holds the claim: nothing of A's lands.
          yield* Deferred.succeed(aGo, undefined)
          yield* Fiber.join(aRun)
          expect(yield* row).toEqual(held)
          // B finishes: its acknowledgement lands.
          yield* Deferred.succeed(bGo, undefined)
          yield* Fiber.join(bRun)
          const [after] = yield* row
          expect(after!["delivered_at"]).not.toBeNull()
          expect([after!["claim_token"], after!["last_error"], after!["dead_at"]]).toEqual([null, null, null])
        }))
    }
  })
})
