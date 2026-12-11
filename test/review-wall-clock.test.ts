/**
 * Pre-publish review, High 4, High 5, Medium 11: the wall-clock engine's
 * reads report the persisted world (and what is due) without firing timers;
 * nextDeadline reads the stored schedule without running timer code; the
 * scheduler reports stuck work and backs off instead of spinning, and
 * refuses what it cannot run; idle runs and ticks write nothing.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Clock, Duration, Effect, Exit, Fiber } from "effect"
import { SqlClient } from "effect/sql"
import { builders, defaultIds, entity, type EngineShape, f, makeEngine, type Ontology, scheduler, System } from "./lib.ts"
import { DAY, DbLive, library, libraryHistory, N, resetSchema, rowsOf } from "./support.ts"

const T0 = library.seeds["small"]!.now
const at = (t: number): Clock.Clock => {
  const live = Clock.Clock.defaultValue()
  return { ...live, currentTimeMillisUnsafe: () => t, currentTimeMillis: Effect.succeed(t), currentTimeNanosUnsafe: () => BigInt(t) * 1_000_000n, currentTimeNanos: Effect.succeed(BigInt(t) * 1_000_000n) }
}
const atTime = (t: number) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provideService(effect, Clock.Clock, at(t))
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
/** Row versions (xmin) of Ontic's bookkeeping rows: they change only when a row is rewritten. */
const bookkeeping = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.all([
    sql.unsafe<{ v: string }>(`SELECT key || ':' || xmin::text AS v FROM ${N.meta} ORDER BY key`).unprepared,
    sql.unsafe<{ v: string }>(`SELECT timer || ':' || row_id || ':' || xmin::text AS v FROM ${N.timers} ORDER BY 1`).unprepared
  ])
).pipe(Effect.map(([meta, timers]) => [...meta, ...timers].map((r) => r.v)))

/** A library engine on the wall clock with Ann's loan of c1 open from T0 (due T0 + 14 days); ids counted. */
const lent = (made: Array<string>) =>
  Effect.gen(function*() {
    yield* resetSchema
    const newId = (entity: string, seq: number) => {
      made.push(`${entity}`)
      return `${defaultIds(entity, seq)}-${made.length}`
    }
    const engine = yield* makeEngine(library, { history: libraryHistory, seed: "small", newId }).pipe(atTime(T0))
    const { store } = yield* engine.snapshot.pipe(atTime(T0))
    const id = (entity: string, field: string, value: string) => [...store.tables.get(entity)!.values()].find((r) => r[field] === value)!.id
    const r = yield* engine.run({ action: "checkOut", actor: { role: "Librarian" }, input: { copy: id("Copy", "barcode", "D-1"), member: id("Member", "name", "Ann") } }).pipe(atTime(T0))
    expect(r.outcome.ok).toBe(true)
    made.length = 0
    return engine
  })

describe("wall-clock reads (review H5)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("snapshot, explain and available report the persisted world and what is due; they fire nothing", () =>
      Effect.gen(function*() {
        const made: Array<string> = []
        const engine = yield* lent(made)
        const late = T0 + 15 * DAY
        const snap = yield* engine.snapshot.pipe(atTime(late))
        expect(snap.now).toBe(late)
        expect(snap.due.map((d) => d.timer)).toEqual(["loanDue"])
        expect([...snap.store.tables.get("Loan")!.values()].map((l) => l.state)).toEqual(["Open"])
        expect(snap.store.tables.get("Fine")!.size).toBe(0)
        yield* engine.explain({ action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "d@example.com" } }).pipe(atTime(late))
        yield* engine.available("Member", undefined, { role: "Librarian" }).pipe(atTime(late))
        expect(made).toEqual([])
        expect((yield* rowsOf("fine")).length).toBe(0)
        // The next action fires it, in its own transaction.
        const r = yield* engine.run({ action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "d@example.com" } }).pipe(atTime(late))
        expect(r.timers?.fired.map((f) => f.timer)).toEqual(["loanDue"])
        expect((yield* rowsOf("fine")).length).toBe(1)
      }))
  })
})

describe("deadlines and the scheduler (review H4)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("nextDeadline reads the stored schedule: no timer code runs, an overdue deadline is reported as it is", () =>
      Effect.gen(function*() {
        const made: Array<string> = []
        const engine = yield* lent(made)
        expect(yield* engine.nextDeadline.pipe(atTime(T0 + 20 * DAY))).toBe(T0 + 14 * DAY)
        expect(made).toEqual([])
      }))

    it.effect("the scheduler refuses a virtual-clock engine and an invalid maxWait", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const virtual = yield* makeEngine(library, { history: libraryHistory, clock: "virtual" })
        expect(failure(yield* Effect.exit(scheduler(virtual)))).toMatch(/virtual/)
        yield* resetSchema
        const wall = yield* makeEngine(library, { history: libraryHistory })
        expect(failure(yield* Effect.exit(scheduler(wall, { maxWait: 0 })))).toMatch(/maxWait/)
        expect(failure(yield* Effect.exit(scheduler(wall, { maxWait: Duration.infinity })))).toMatch(/maxWait/)
      }))

    it.effect("a stuck timer is reported, and the scheduler backs off instead of spinning", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const entities = { Box: entity({ fields: { label: f.text() }, states: ["Open", "Shut"], initial: "Open" }) }
        const { action, timer } = builders<typeof entities>()
        const stuck: Ontology = {
          name: "Stuck", namespace: "urn:stuck:", version: 1, glossary: {}, taxonomy: {}, roles: {}, entities, constraints: [], invariants: [], scenarios: [],
          actions: { shut: action({ entity: "Box", from: ["Open"], to: "Shut", by: [], internal: true, description: "", guards: [{ name: "never", check: () => "never" }] }) },
          timers: { due: timer({ entity: "Box", state: "Open", description: "", at: (b) => b.createdAt, actions: ["shut"] }) },
          seeds: { one: { description: "", now: T0, build: (w) => ({ box: w.create("Box", { label: "b" }).id }) } }
        }
        const engine = yield* makeEngine(stuck, { seed: "one" }).pipe(atTime(T0))
        let ticks = 0
        const reports: Array<number> = []
        const counted: EngineShape = { ...engine, tick: Effect.tap(engine.tick, () => Effect.sync(() => void ticks++)) }
        const fiber = yield* Effect.forkChild(scheduler(counted, { maxWait: "5 seconds", onTick: (r) => Effect.sync(() => void reports.push(r.report.stuck.length)) }).pipe(atTime(T0 + 1_000)))
        yield* Effect.sleep("1500 millis").pipe(Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()))
        yield* Fiber.interrupt(fiber)
        expect(ticks).toBeGreaterThan(0)
        expect(ticks).toBeLessThanOrEqual(3)
        expect(reports[0]).toBe(1)
      }))
  })
})

describe("idle writes (review M11)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("a tick with nothing due and a refused action with nothing due rewrite no bookkeeping row", () =>
      Effect.gen(function*() {
        const engine = yield* lent([])
        const before = yield* bookkeeping
        const ticked = yield* engine.tick.pipe(atTime(T0 + DAY))
        expect(ticked.report.fired).toEqual([])
        const refused = yield* engine.run({ action: "suspendMember", actor: { role: "Patron", id: "nobody" }, target: "nobody" }).pipe(atTime(T0 + DAY))
        expect(refused.outcome.ok).toBe(false)
        expect(yield* bookkeeping).toEqual(before)
      }))

    it.effect("an action changes only the schedule rows whose deadline changed", () =>
      Effect.gen(function*() {
        const engine = yield* lent([])
        const before = yield* bookkeeping
        // A new member: no timer row changes (the loan's deadline stays).
        yield* engine.run({ action: "registerMember", actor: System, input: { name: "Dee", email: "d@example.com" } }).pipe(atTime(T0 + DAY))
        const after = yield* bookkeeping
        const timers = (xs: ReadonlyArray<string>) => xs.filter((x) => x.startsWith("loanDue:"))
        expect(timers(after)).toEqual(timers(before))
      }))
  })
})

