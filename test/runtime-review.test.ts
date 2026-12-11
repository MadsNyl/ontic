/**
 * QA round 2 (F92–F94): the engine at runtime around migrations and the
 * outbox. Also the wall-clock contract (the engine's default clock): overdue
 * timers fire before the next action or on `tick`, `advance` is refused, and
 * the stored clock never runs backwards.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { applyMigration, buildSeed, builders, days, type DeliveryMessage, f, makeEngine, migration, snapshot } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Exit, Ref, Schema } from "effect"
import { DbLive, historyOf, installV1, library, libraryHistory, metaOf, resetSchema, rowsOf, shop, shopEntities, v1World } from "./support.ts"

const collect = (sent: Ref.Ref<ReadonlyArray<DeliveryMessage>>) => (m: DeliveryMessage) => Ref.update(sent, (all) => [...all, m])
const failing = (_: DeliveryMessage) => Effect.fail("mail server down" as const)
const Librarian = { role: "Librarian" }

/**
 * The v1 world with the clock a day past the due date of its two open loans:
 * migrating it fires loanDue (markOverdue) for both, so the migration queues a
 * Notice to Ann and to Ben in the outbox.
 */
const installOverdueV1 = () => {
  const world = v1World()
  const due = Math.max(...world.schedule.map((s) => s.at))
  return Effect.as(installV1(world, { now: due + days(1) }), world)
}

describe("runtime review regressions", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    // ---- F92 (High 1): pending messages are delivered when a handler is there.
    it.effect("F92: messages queued by `ontic migrate` are delivered when the server starts", () =>
      Effect.gen(function*() {
        const world = yield* installOverdueV1()
        yield* applyMigration(library, libraryHistory) // the CLI path: no delivery handler
        const sent = yield* Ref.make<ReadonlyArray<DeliveryMessage>>([])
        const engine = yield* makeEngine(library, { clock: "virtual", history: libraryHistory, deliver: collect(sent) })
        // Delivery is the worker's (started with the engine); a flush waits for it.
        yield* engine.flush
        const members = (yield* Ref.get(sent)).map((m) => (m.payload as { member: string }).member)
        expect(members).toContain(world.ids["ann"])
        expect(members).toContain(world.ids["ben"])
        expect((yield* engine.outbox).filter((m) => !m.delivered)).toEqual([])
      }))

    it.effect("F92: a message whose delivery failed is retried when the engine starts again", () =>
      Effect.gen(function*() {
        yield* installOverdueV1()
        const first = yield* makeEngine(library, { clock: "virtual", history: libraryHistory, deliver: failing })
        yield* first.flush
        expect((yield* first.outbox).filter((m) => !m.delivered).length).toBeGreaterThan(0)
        const sent = yield* Ref.make<ReadonlyArray<DeliveryMessage>>([])
        const second = yield* makeEngine(library, { clock: "virtual", history: libraryHistory, deliver: collect(sent) })
        yield* second.flush
        expect((yield* Ref.get(sent)).length).toBeGreaterThan(0)
        expect((yield* second.outbox).filter((m) => !m.delivered)).toEqual([])
      }))

    // ---- F93 (High 2): an engine never writes under a version it does not run.
    it.effect("F93: an engine refuses to write once the database was migrated past its version", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const v2engine = yield* makeEngine(library, { clock: "virtual", seed: "small", allowReset: true, history: libraryHistory })
        const v3 = { ...library, version: 3 }
        const chain = { snapshots: [...libraryHistory.snapshots, snapshot(v3)], migrations: [...libraryHistory.migrations, migration({ from: 2, to: 3, description: "nothing" })] }
        yield* applyMigration(v3, chain)
        for (const attempt of [
          v2engine.run({ action: "registerMember", actor: Librarian, input: { name: "Dee", email: "dee@example.com" } }),
          v2engine.advance({ by: 60_000 }),
          v2engine.reset("small")
        ] as const) {
          const exit = yield* Effect.exit(attempt as Effect.Effect<unknown, unknown>)
          expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/now at v3/)
        }
      }))

    // ---- F94 (Medium 9): any JSON payload round-trips through the outbox.
    it.effect("F94: a string payload is stored, listed and delivered as the same string", () =>
      Effect.gen(function*() {
        const { action } = builders<typeof shopEntities>()
        const o = shop(1, shopEntities, {
          services: { Log: Schema.String },
          actions: {
            say: action({ entity: "Thing", creates: true, by: [], description: "", emits: ["Log"], input: { label: f.text() }, effect: ({ world, input }) => {
              world.emit("Log", "hello")
              return world.create("Thing", { label: input.label })
            } })
          }
        })
        yield* resetSchema
        const sent = yield* Ref.make<ReadonlyArray<DeliveryMessage>>([])
        const engine = yield* makeEngine(o, { clock: "virtual", seed: "start", history: historyOf([o], []), deliver: collect(sent) })
        const r = yield* engine.run({ action: "say", actor: { role: "System" }, input: { label: "x" } })
        expect(r.outcome.ok).toBe(true)
        yield* engine.flush
        expect((yield* engine.outbox).map((m) => m.payload)).toEqual(["hello"])
        expect((yield* Ref.get(sent)).map((m) => m.payload)).toEqual(["hello"])
      }))

    // ---- The wall clock (the default): time is Effect's Clock, here a settable one. Not TestClock: it
    // would also freeze the timers a Postgres driver relies on (PGlite has none, Postgres does). Its
    // sleep is the real one; only the time it reports is set by the test.
    const withClock = <E, R>(start: number, body: (time: { readonly setTime: (ms: number) => Effect.Effect<void>; readonly adjust: (ms: number) => Effect.Effect<void> }) => Effect.Effect<void, E, R>) =>
      Effect.suspend(() => {
        // The live clock (Clock's default), not the TestClock `it.effect` provides.
        const real = Clock.Clock.defaultValue()
        let t = start
        const clock: Clock.Clock = {
          currentTimeMillisUnsafe: () => t,
          currentTimeMillis: Effect.sync(() => t),
          currentTimeNanosUnsafe: () => BigInt(t) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => BigInt(t) * 1_000_000n),
          monotonicTimeNanosUnsafe: real.monotonicTimeNanosUnsafe,
          monotonicTimeNanos: real.monotonicTimeNanos,
          sleep: real.sleep
        }
        return body({ setTime: (ms) => Effect.sync(() => void (t = ms)), adjust: (ms) => Effect.sync(() => void (t += ms)) }).pipe(Effect.provideService(Clock.Clock, clock))
      })
    const seed = library.seeds["small"]!
    const ids = buildSeed(library, seed).names
    const lend = { action: "checkOut", actor: Librarian, input: { copy: ids["c1"], member: ids["ann"] } }
    const register = { action: "registerMember", actor: Librarian, input: { name: "Dee", email: "dee@example.com" } }
    const loansOf = (store: { readonly tables: ReadonlyMap<string, ReadonlyMap<string, Record<string, unknown>>> }) => [...store.tables.get("Loan")!.values()]
    const finesOf = (store: { readonly tables: ReadonlyMap<string, ReadonlyMap<string, Record<string, unknown>>> }) => [...store.tables.get("Fine")!.values()]

    it.effect("wall clock: an overdue loan is marked overdue (and fined) by the next action, in its transaction", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* withClock(seed.now, (time) => Effect.gen(function*() {
        const engine = yield* makeEngine(library, { seed: "small", history: libraryHistory })
        expect(engine.clock).toBe("wall")
        const lent = yield* engine.run(lend)
        expect(lent.outcome.ok).toBe(true)
        expect(lent.timers?.fired ?? []).toEqual([])
        expect(yield* engine.nextDeadline).toBe(seed.now + days(14))
        yield* time.adjust(days(14) + 1)
        // Nothing has run since the deadline: the loan is still stored as Open (a read fires nothing for good) ...
        expect((yield* engine.snapshot).now).toBe(seed.now + days(14) + 1)
        expect((yield* rowsOf("loan")).map((l) => l["state"])).toEqual(["Open"])
        // ... and the next action fires the timer first, in its own transaction.
        const next = yield* engine.run(register)
        expect(next.outcome.ok).toBe(true)
        expect(next.timers?.fired.map((t) => `${t.timer}>${t.action}`)).toEqual(["loanDue>markOverdue"])
        const { store } = yield* engine.snapshot
        expect(loansOf(store).map((l) => l["state"])).toEqual(["Overdue"])
        expect(finesOf(store).length).toBe(1)
        expect((yield* engine.outbox).map((m) => m.service)).toEqual(["Notice"])
        expect((yield* metaOf).get("now")).toBe(String(seed.now + days(14) + 1))
        }).pipe(Effect.scoped))
      }))

    it.effect("wall clock: tick fires what is due with no action; advance is refused", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* withClock(seed.now, (time) => Effect.gen(function*() {
        const engine = yield* makeEngine(library, { seed: "small", history: libraryHistory })
        yield* engine.run(lend)
        const early = yield* engine.tick
        expect(early.report.fired).toEqual([])
        yield* time.adjust(days(15))
        const ticked = yield* engine.tick
        expect(ticked.now).toBe(seed.now + days(15))
        expect(ticked.report.fired.map((t) => t.action)).toEqual(["markOverdue"])
        expect(loansOf((yield* engine.snapshot).store).map((l) => l["state"])).toEqual(["Overdue"])
        expect(yield* engine.nextDeadline).toBeUndefined()
        const advanced = yield* Effect.exit(engine.advance({ by: 1 }))
        expect(Exit.isFailure(advanced) && String(advanced.cause)).toMatch(/wall clock/)
        }).pipe(Effect.scoped))
      }))

    it.effect("wall clock: the stored clock never goes backwards when Clock does", () =>
      Effect.gen(function*() {
        yield* resetSchema
        yield* withClock(seed.now + days(2), (time) => Effect.gen(function*() {
        const engine = yield* makeEngine(library, { seed: "small", history: libraryHistory })
        const first = yield* engine.run(lend)
        expect(first.now).toBe(seed.now + days(2))
        // The clock is set back a day (another host, an NTP step): time keeps the high-water mark.
        yield* time.setTime(seed.now + days(1))
        expect(yield* engine.now).toBe(seed.now + days(2))
        const second = yield* engine.run(register)
        expect(second.now).toBe(seed.now + days(2))
        expect((yield* engine.tick).now).toBe(seed.now + days(2))
        expect((yield* metaOf).get("now")).toBe(String(seed.now + days(2)))
        // The loan started at the high-water mark, not at the earlier Clock reading.
        expect(loansOf((yield* engine.snapshot).store).map((l) => l["start"])).toEqual([seed.now + days(2)])
        }).pipe(Effect.scoped))
      }))
  })
})
