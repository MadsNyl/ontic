/**
 * Regressions from the Codex review of the migration path (F77–F89), on the
 * synthetic Shop spec and the library example. Each runs on PGlite, and on
 * Postgres when ONTIC_TEST_DATABASE_URL is set.
 *
 * Rally's repair findings (F79, F81, F86) ran on its own v1 → v2 repair; the
 * library's migration has none, so they run on `strict` (as in
 * migration.test.ts): the library v2 plus a rule that a member with an
 * overdue loan is suspended (repaired by suspendMember, whose cascade cancels
 * her holds and readies the next one) and a one-day hold window (F85).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { type AnyRow, days, entity, f, hours, type Invariant, makeEngine, migration, type Ontology, planMigration, snapshot, type SpecHistory, type TimerDef } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import {
  appSchemaAdapter,
  columns,
  DbLive,
  type Fixture,
  historyOf,
  installShop,
  installV1,
  library,
  libraryHistory,
  libraryMigrations,
  metaOf,
  resetSchema,
  rowsOf,
  shop,
  shopEntities,
  v1,
  v1World
} from "./support.ts"

const start = (o: Ontology, h: SpecHistory) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")

// ---------------------------------------------------------------- strict (see migration.test.ts)

const overdueMembersAreSuspended: Invariant = {
  name: "overdueMembersAreSuspended",
  description: "A member with an overdue loan is suspended.",
  over: "Member",
  whenStates: ["Active"],
  holds: (m, w) => w.where("Loan", (l: AnyRow) => l["member"] === m.id && l.state === "Overdue").length === 0 || `${m.name} has an overdue loan`
}
const oneDayHolds: TimerDef = {
  entity: "Hold",
  state: "Ready",
  description: "A ready hold lapses after holdDays.",
  at: (h) => (h.readyAt ?? h.stateEnteredAt) + days(1),
  actions: ["expireHold"],
  uses: ["holdDays"]
}
const strict: Ontology = {
  ...library,
  invariants: [...library.invariants, overdueMembersAreSuspended],
  timers: { ...library.timers, holdLapses: oneDayHolds },
  parameters: { ...library.parameters, holdDays: 1 }
}
const strictMigration = migration({ ...libraryMigrations[0]!, repair: { overdueMembersAreSuspended: "suspendMember" } })
const strictHistory: SpecHistory = { snapshots: [v1, snapshot(strict)], migrations: [strictMigration] }

/** The v1 world plus Cy's ready hold on E-2 (Ben waiting behind her) and Ann's on D-3, both ready 12 hours ago. */
const holdsWorld = (): Fixture => {
  const w = v1World()
  const T = w.now
  const at = (id: string, createdAt: number, state: string, stateEnteredAt: number, fields: Record<string, unknown>) => ({ id, createdAt, state, stateEnteredAt, ...fields }) as AnyRow
  const readyAt = T - hours(12)
  return {
    ...w,
    seq: 19,
    ids: { ...w.ids, e2: "copy-15", cyHold: "hold-16", benHold: "hold-17", d3: "copy-18", annHold: "hold-19" },
    tables: {
      ...w.tables,
      Copy: [
        ...w.tables["Copy"]!,
        at("copy-15", T - days(3), "Reserved", readyAt, { book: "book-5", barcode: "E-2", kind: "Audio" }),
        at("copy-18", T - days(3), "Reserved", readyAt, { book: "book-4", barcode: "D-3", kind: "Print" })
      ],
      Hold: [
        ...w.tables["Hold"]!,
        at("hold-16", T - days(2), "Ready", readyAt, { copy: "copy-15", member: "member-3", readyAt }),
        at("hold-17", T - days(1), "Waiting", T - days(1), { copy: "copy-15", member: "member-2" }),
        at("hold-19", T - days(2), "Ready", readyAt, { copy: "copy-18", member: "member-1", readyAt })
      ]
    },
    schedule: [...w.schedule, { timer: "holdLapses", entity: "Hold", id: "hold-16", at: readyAt + days(3) }, { timer: "holdLapses", entity: "Hold", id: "hold-19", at: readyAt + days(3) }]
  }
}

describe("migration review regressions", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    // ---- F77 (Critical 1): a new first entity must not make a populated database look empty.
    it.effect("F77: prepending an entity migrates a populated database instead of wiping it", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { Aaa: entity({ fields: { note: f.text().opt() } }), ...shopEntities })
        yield* installShop(s1)
        // Data the seed would not recreate, so a wipe and reseed shows.
        yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`UPDATE thing SET label = 'kept'`))
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "a new first entity" })]))
        const { store } = yield* engine.snapshot
        expect([...store.tables.get("Thing")!.values()].map((t) => t["label"])).toEqual(["kept"])
        expect((yield* metaOf).get("spec_version")).toBe("2")
      }))

    it.effect("F77: with no path, a populated database is refused and kept", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { Aaa: entity({ fields: { note: f.text().opt() } }), ...shopEntities })
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s2, historyOf([s1, s2], [])))
        expect(failure(exit)).toMatch(/Refusing to start/)
        expect((yield* rowsOf("thing")).length).toBe(1)
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    // ---- F78 (Critical 2): a column whose type changes keeps its values; append-only conversions are refused.
    it.effect("F78: a mutable column changing type keeps every value (int → time, identity backfill)", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.time().opt() } }) })
        yield* installShop(s1)
        const engine = yield* start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "sizes are times", backfill: { Thing: { size: (t) => t["size"] } } })]))
        const { store } = yield* engine.snapshot
        expect([...store.tables.get("Thing")!.values()][0]!["size"]).toBe(42)
        expect((yield* columns("thing"))["size"]).toBe("timestamp with time zone")
      }))

    it.effect("F78: changing the type of an append-only column is refused before any SQL", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Log: entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.text() }, states: ["A", "B"], initial: "A" }) })
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "codes are text", backfill: { Log: { code: (l) => String(l["code"]) } } })])))
        expect(failure(exit)).toMatch(/append-only/)
        expect((yield* columns("log"))["code"]).toBe("integer")
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    // ---- F80 (High 4): the executor checks what it is told.
    it.effect("F80: a database stamped with a hash the history does not know is refused", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt() } }) })
        yield* installShop(s1, { version: "1", hash: "not-a-known-hash" })
        const exit = yield* Effect.exit(start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "colours" })])))
        expect(failure(exit)).toMatch(/hash/)
        expect((yield* columns("thing"))["colour"]).toBeUndefined()
      }))

    it.effect("F80: a migration its lint rejects is not applied (a removed field without drop)", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { size: f.int().opt() } }) })
        yield* installShop(s1)
        const exit = yield* Effect.exit(start(s2, historyOf([s1, s2], [migration({ from: 1, to: 2, description: "no labels" })])))
        expect(failure(exit)).toMatch(/Thing\.label/)
        expect((yield* columns("thing"))["label"]).toBe("text")
        expect((yield* metaOf).get("spec_version")).toBe("1")
      }))

    it.effect("F80: a version stamp without a hash is not accepted", () =>
      Effect.gen(function*() {
        const s1 = shop(1)
        yield* installShop(s1, { version: "1" })
        const exit = yield* Effect.exit(start(s1, historyOf([s1], [])))
        expect(failure(exit)).toMatch(/hash/)
      }))

    // ---- F81 (High 5): chains.
    it.effect("F81: a chain that would skip an earlier step's repair is refused; stepwise upgrades work", () =>
      Effect.gen(function*() {
        const v3: Ontology = { ...strict, version: 3 }
        const chain: SpecHistory = { snapshots: [...strictHistory.snapshots, snapshot(v3)], migrations: [strictMigration, migration({ from: 2, to: 3, description: "nothing" })] }
        // Adopted from an application's own stamp, as Rally's pre-version database was.
        yield* installV1(holdsWorld(), { unstamped: true, withoutVersionColumn: true })
        const exit = yield* Effect.exit(makeEngine(v3, { clock: "virtual", history: chain, adopt: appSchemaAdapter }))
        expect(failure(exit)).toMatch(/stepwise|v2 first/)
        expect((yield* metaOf).get("spec_version")).toBeUndefined()
        yield* makeEngine(strict, { clock: "virtual", history: strictHistory, adopt: appSchemaAdapter })
        const engine = yield* makeEngine(v3, { clock: "virtual", history: chain })
        expect((yield* metaOf).get("spec_version")).toBe("3")
        expect((yield* engine.snapshot).store.tables.get("Loan")!.size).toBeGreaterThan(0)
      }))

    it.effect("F81: a chain through a version with no repair, no due timer and no rule of its own goes in one go", () =>
      Effect.gen(function*() {
        const v3: Ontology = { ...library, version: 3 }
        const chain: SpecHistory = { snapshots: [...libraryHistory.snapshots, snapshot(v3)], migrations: [...libraryHistory.migrations, migration({ from: 2, to: 3, description: "nothing" })] }
        yield* installV1()
        const engine = yield* makeEngine(v3, { clock: "virtual", history: chain })
        expect((yield* metaOf).get("spec_version")).toBe("3")
        const { store } = yield* engine.snapshot
        expect([...store.tables.get("Hold")!.values()].map((h) => h.state)).toEqual(["Lapsed"])
        expect([...store.tables.get("Fine")!.values()].map((x) => x["reason"])).toEqual(["Overdue"])
      }))

    it.effect("F81: an append-only state mapping survives a later entity rename (v1 → v2 → v3, one go and stepwise)", () =>
      Effect.gen(function*() {
        const logOf = (states: ReadonlyArray<string>) => entity({ appendOnly: true, fields: { thing: f.ref("Thing"), code: f.int() }, states: states as Array<string>, initial: states[0]! })
        const s1 = shop(1)
        const s2 = shop(2, { Thing: shopEntities.Thing, Log: logOf(["B", "C"]) })
        const s3 = shop(3, { Thing: shopEntities.Thing, Journal: logOf(["B", "C"]) })
        const m12 = migration({ from: 1, to: 2, description: "A is B", mapStates: { Log: { A: "B" } } })
        const m23 = migration({ from: 2, to: 3, description: "the log is a journal", renameEntities: { Log: "Journal" } })
        for (const stepwise of [false, true]) {
          yield* installShop(s1)
          if (stepwise) yield* start(s2, historyOf([s1, s2], [m12]))
          const engine = yield* start(s3, historyOf([s1, s2, s3], [m12, m23]))
          const journal = [...(yield* engine.snapshot).store.tables.get("Journal")!.values()]
          expect(journal.map((j) => j.state)).toEqual(["B"])
          // Stored as written, under v1.
          expect((yield* rowsOf("journal")).map((r) => [r["state"], r["spec_version"]])).toEqual([["A", 1]])
        }
      }))

    // ---- F79 (High 3): rows the migration's own actions insert into an append-only table that later DDL alters.
    // Rally's repair refunded a credit; the library's repairs write no fines, so the insert comes from the
    // other kind of action a migration runs: a timer due at the stored clock (loanDue → markOverdue writes a fine).
    it.effect("F79: fines written during the migration land in the altered append-only table and the migration commits", () =>
      Effect.gen(function*() {
        const world = v1World()
        const due = world.tables["Loan"]!.find((l) => l.id === world.ids["loan3"])!["due"] as number
        yield* installV1(world, { now: due + hours(1) })
        const engine = yield* makeEngine(library, { clock: "virtual", history: libraryHistory })
        const { store } = yield* engine.snapshot
        expect(store.tables.get("Loan")!.get(world.ids["loan3"]!)!.state).toBe("Overdue")
        const fines = [...store.tables.get("Fine")!.values()].filter((x) => x["loan"] === world.ids["loan3"] || x["loan"] === world.ids["loan4"])
        expect(fines.map((x) => x["reason"])).toEqual(["Overdue", "Overdue"])
        const sql = yield* SqlClient.SqlClient
        const stored = yield* sql.unsafe<{ spec_version: number; reason: string | null }>(`SELECT spec_version, reason FROM fine ORDER BY spec_version, id`).unprepared
        expect(stored.map((r) => [r.spec_version, r.reason])).toEqual([[1, null], [2, "Overdue"], [2, "Overdue"]])
        // What those firings emitted is in the outbox, stamped v2.
        expect((yield* engine.outbox).map((m) => [m.by, m.specVersion])).toEqual([["markOverdue", 2], ["markOverdue", 2]])
      }))

    // ---- F85 (Medium 9): holds overdue under the new window.
    it.effect("F85: a hold overdue under v2's one-day window lapses during the migration and cannot be collected", () =>
      Effect.gen(function*() {
        const world = holdsWorld()
        // A day on: Ann's hold has waited 36 hours, open under v1's three days, past strict's one.
        yield* installV1(world, { now: world.now + days(1) })
        const engine = yield* makeEngine(strict, { clock: "virtual", history: strictHistory })
        const { store } = yield* engine.snapshot
        expect(store.tables.get("Hold")!.get(world.ids["annHold"]!)!.state).toBe("Lapsed")
        expect(store.tables.get("Copy")!.get(world.ids["d3"]!)!.state).toBe("Available")
        const collect = yield* engine.run({ action: "collectHold", actor: { role: "Librarian" }, target: world.ids["annHold"]! })
        expect(collect.outcome.ok).toBe(false)
      }))

    // ---- F86 (Medium 10): what repairs emit is delivered.
    it.effect("F86: the hold a repair readies is notified (outbox written in the migration's transaction)", () =>
      Effect.gen(function*() {
        const world = holdsWorld()
        yield* installV1(world)
        const engine = yield* makeEngine(strict, { clock: "virtual", history: strictHistory })
        const outbox = yield* engine.outbox
        expect(outbox.map((m) => [m.service, m.by, (m.payload as { member: string }).member, m.specVersion])).toEqual([["Notice", "readyHold", world.ids["ben"], 2]])
      }))

    // ---- A timer of v2 stays reachable for rows v1 left in its state (Rally: extendBlock for members blocked under v1).
    it.effect("a loan opened under v1 goes overdue under v2's loanDue, which reads the renamed dueAt, and is fined", () =>
      Effect.gen(function*() {
        const world = v1World()
        yield* installV1(world)
        const engine = yield* makeEngine(library, { clock: "virtual", history: libraryHistory })
        const loan = world.ids["loan3"]!
        const dueAt = (yield* engine.snapshot).store.tables.get("Loan")!.get(loan)!["dueAt"] as number
        expect(dueAt).toBe(world.tables["Loan"]!.find((l) => l.id === loan)!["due"])
        const report = yield* engine.advance(dueAt)
        expect(report.report.fired.filter((x) => x.id === loan).map((x) => x.action)).toEqual(["markOverdue"])
        const after = (yield* engine.snapshot).store
        expect(after.tables.get("Loan")!.get(loan)!.state).toBe("Overdue")
        expect([...after.tables.get("Fine")!.values()].filter((x) => x["loan"] === loan).map((x) => x["reason"])).toEqual(["Overdue"])
      }))

    // ---- F84 (Medium 8) is the type-change test above on Postgres; F89 (Low 13) is the dry run's lock.
    it.effect("F89: planning (the dry run) waits for the engine's lock", () =>
      Effect.gen(function*() {
        yield* installV1()
        const plan = yield* planMigration(library, libraryHistory)
        expect(plan.locked).toBe(true)
      }))

    // ---- F87 (Medium 11): data that breaks the current rules is not served silently.
    it.effect("F87: the same version with stored data that breaks a rule is refused, unless allowed explicitly", () =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* resetSchema
        yield* makeEngine(library, { clock: "virtual", seed: "small", history: libraryHistory })
        // On loan, but with no borrower and no loan (borrowerOnlyWhileLent, lentCopyHasOneRunningLoan), written behind the engine's back.
        yield* sql.unsafe(`UPDATE copy SET state = 'OnLoan' WHERE barcode = 'D-1'`)
        const refused = yield* Effect.exit(makeEngine(library, { clock: "virtual", seed: "small", history: libraryHistory }))
        expect(failure(refused)).toMatch(/breaks \d+ rule/)
        yield* makeEngine(library, { clock: "virtual", seed: "small", history: libraryHistory, allowBrokenData: true })
      }))
  })
})
