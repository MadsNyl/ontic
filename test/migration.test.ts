/**
 * Migrating real data: the library's v1 world (seed `small` + the steps in
 * examples/library/fixtures/v1-world.steps.json, dumped by `ontic dump`) is
 * installed in a database the way a v1 deployment holds it, and brought to
 * v2. (Rally's engine/test/migration.test.ts, on the library example.)
 *
 * Rally's v1 database predated version stamps; here that is a database an
 * application stamped its own way (`app_schema`, no spec_version column on
 * the append-only table), adopted through an UnstampedAdapter. The library's
 * own migration has no repair, so the repair half of Rally's startup test
 * runs on `strict`: the library v2 plus one new rule (a member with an
 * overdue loan is suspended, repaired by suspendMember) and a one-day hold
 * window, over a v1 world with holds waiting at the desk (`holdsWorld`).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import {
  type AnyRow,
  checkConstraints,
  checkInvariants,
  checkShape,
  days,
  formatPlan,
  hours,
  type Invariant,
  dryRunMigration,
  loadWorld,
  makeEngine,
  type MigrationPlan,
  migration,
  type Ontology,
  planMigration,
  readMeta,
  runScenario,
  snapshot,
  type SpecHistory,
  type Store,
  type TimerDef,
  applyMigration,
  viewOf
} from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { SqlClient } from "effect/sql"
import { appSchemaAdapter, columns, DbLive, type Fixture, installV1, library, libraryHistory, libraryMigrations, metaOf, N, v1, v1World } from "./support.ts"

const v1to2 = libraryMigrations[0]!
const v2 = libraryHistory.snapshots.find((s) => s.version === 2)!
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const row = (store: Store, entity: string, id: string) => store.tables.get(entity)!.get(id)!
const brokenRules = (o: Ontology, store: Store) => {
  const view = viewOf(o, store)
  return [...checkShape(o, view), ...checkConstraints(o, view), ...checkInvariants(o, view)]
}
/** A pre-stamp deployment: v1 tables without fine.spec_version, stamped only with the application's own app_schema. */
const installUnstamped = (world: Fixture = v1World(), options: { readonly now?: number } = {}) => installV1(world, { ...options, unstamped: true, withoutVersionColumn: true })
const adopting = { clock: "virtual", adopt: appSchemaAdapter } as const
const sameWorld = (a: Store, b: Store) => JSON.stringify([...a.tables].map(([e, rows]) => [e, [...rows]])) === JSON.stringify([...b.tables].map(([e, rows]) => [e, [...rows]]))

// ---------------------------------------------------------------- strict: the library v2 with a repair and a shorter hold window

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
const strictMigration = migration({ ...v1to2, repair: { overdueMembersAreSuspended: "suspendMember" } })
const strictHistory: SpecHistory = { snapshots: [v1, snapshot(strict)], migrations: [strictMigration] }

/**
 * The v1 world plus two reserved copies: Cy (who has an overdue loan) has E-2
 * ready to collect with Ben waiting behind her, and Ann has D-3 ready. Both
 * became ready 12 hours ago: open under v1's three-day window, and under strict's one day.
 */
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

describe("migrating the library's v1 data to v2", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("the engine migrates at startup: renames, mappings, backfills, all v2 rules hold", () =>
      Effect.gen(function*() {
        const world = v1World()
        const ids = world.ids
        yield* installUnstamped(world)
        const engine = yield* makeEngine(library, { ...adopting, history: libraryHistory })
        const meta = yield* readMeta
        expect(meta.get("spec_version")).toBe("2")
        expect(meta.get("spec_hash")).toBe(v2.hash)
        expect(JSON.parse(meta.get("migration:1->2")!)).toMatchObject({ description: v1to2.description, at: world.now })

        const { store, now } = yield* engine.snapshot
        expect(now).toBe(world.now)
        // Rename: a loan keeps its due date under the new name.
        const dueOf = Object.fromEntries(world.tables["Loan"]!.map((l) => [l.id, l["due"]]))
        for (const l of store.tables.get("Loan")!.values()) {
          expect(l["dueAt"]).toBe(dueOf[l.id])
          expect(l["due"]).toBeUndefined()
        }
        // State mapping: Ben's hold that lapsed under v1 (Expired) is Lapsed.
        expect(row(store, "Hold", ids["hold1"]!).state).toBe("Lapsed")
        // Backfill of a mutable row, from the loan history: Ann borrowed twice, so she is on the Plus tier.
        expect(Object.fromEntries([...store.tables.get("Member")!.values()].map((m) => [m["name"], m["tier"]]))).toEqual({ Ann: "Plus", Ben: "Standard", Cy: "Standard" })
        // Gate 2 held: the stored world keeps every v2 rule.
        expect(brokenRules(library, store)).toEqual([])

        // Append-only rows were not rewritten: still v1 on disk, with no reason, and upcast when read.
        const sql = yield* SqlClient.SqlClient
        const stored = yield* sql.unsafe<{ id: string; spec_version: number; reason: string | null }>(`SELECT id, spec_version, reason FROM fine ORDER BY id`).unprepared
        expect(stored.map((r) => [r.spec_version, r.reason])).toEqual([[1, null]])
        for (const fine of store.tables.get("Fine")!.values()) expect(fine["reason"]).toBe("Overdue")
        expect(yield* columns("loan")).toHaveProperty("due_at")
        expect(yield* columns("loan")).not.toHaveProperty("due")

        // The migrated database is a working v2 database: Ben queues for Ann's copy; a new member borrows a new copy,
        // and when the loans run late the fines are v2 rows with a reason.
        const desk = { role: "Librarian" }
        const held = yield* engine.run({ action: "placeHold", actor: { role: "Patron", id: ids["ben"]! }, input: { copy: ids["c1"]!, member: ids["ben"]! } })
        expect(held.outcome.ok).toBe(true)
        const dee = yield* engine.run({ action: "registerMember", actor: desk, input: { name: "Dee", email: "dee@example.com" } })
        const copy = yield* engine.run({ action: "addCopy", actor: desk, input: { book: ids["emma"]!, barcode: "E-2", kind: "Audio" } })
        const lent = yield* engine.run({ action: "checkOut", actor: desk, input: { copy: copy.outcome.ok ? copy.outcome.subject : "", member: dee.outcome.ok ? dee.outcome.subject : "" } })
        expect(lent.outcome.ok).toBe(true)
        yield* engine.advance({ by: days(15) })
        const fresh = yield* sql.unsafe<{ loan: string; reason: string }>(`SELECT loan, reason FROM fine WHERE spec_version = 2 ORDER BY loan`).unprepared
        expect(fresh.map((r) => r.reason)).toEqual(["Overdue", "Overdue", "Overdue"])
        expect(fresh.map((r) => r.loan)).toContain(lent.outcome.ok ? lent.outcome.subject : "")
        expect(brokenRules(library, (yield* engine.snapshot).store)).toEqual([])
      }))

    it.effect("a repair runs as an action of v2, its cascade included, and the repaired world keeps every v2 rule", () =>
      Effect.gen(function*() {
        const world = holdsWorld()
        const ids = world.ids
        yield* installUnstamped(world)
        const engine = yield* makeEngine(strict, { ...adopting, history: strictHistory })
        const { store } = yield* engine.snapshot
        // Cy has an overdue loan, so she is suspended; her hold at the desk is cancelled and Ben, waiting, is told it is ready.
        expect(row(store, "Member", ids["cy"]!).state).toBe("Suspended")
        expect(row(store, "Hold", ids["cyHold"]!).state).toBe("Cancelled")
        expect(row(store, "Hold", ids["benHold"]!)).toMatchObject({ state: "Ready", readyAt: world.now })
        expect(row(store, "Copy", ids["e2"]!).state).toBe("Reserved")
        expect(brokenRules(strict, store)).toEqual([])
        // Ben collects it: the repaired world is a working v2 world.
        const collected = yield* engine.run({ action: "collectHold", actor: { role: "Librarian" }, target: ids["benHold"]! })
        expect(collected.outcome.ok).toBe(true)
        yield* engine.advance({ by: hours(3) })
        expect(brokenRules(strict, (yield* engine.snapshot).store)).toEqual([])
      }))

    it.effect("v2 scenarios still pass", () =>
      Effect.sync(() => {
        for (const s of library.scenarios) expect(runScenario(library, s).passed, s.name).toBe(true)
      }))

    it.effect("the dry run says what would change and which deadlines move, and touches nothing", () =>
      Effect.gen(function*() {
        const world = holdsWorld()
        const ids = world.ids
        yield* installUnstamped(world)
        const sql = yield* SqlClient.SqlClient
        const before = yield* loadWorld(v1, strictHistory)
        // A transaction that is always rolled back, around the plan.
        const exit = yield* Effect.exit(sql.withTransaction(Effect.flatMap(planMigration(strict, strictHistory, { adopt: appSchemaAdapter }), (plan) => Effect.fail({ plan }))))
        expect(Exit.isFailure(exit)).toBe(true)
        const plan = Exit.isFailure(exit) ? (exit.cause.reasons.find((r) => r._tag === "Fail") as unknown as { error: { plan: MigrationPlan } }).error.plan : undefined
        const text = formatPlan(plan!)
        expect(text).toContain("Migration v1 → v2")
        expect(text).toContain("[needs-data] Member.tier")
        expect(text).toContain("[needs-data] Fine.reason")
        expect(text).toContain("[needs-repair] overdueMembersAreSuspended")
        expect(text).toContain(`repair overdueMembersAreSuspended: suspendMember on ${ids["cy"]} ok`)
        expect(text).toContain(`ALTER TABLE "loan" RENAME COLUMN "due" TO "due_at";`)
        expect(text).toContain("Fine: 1 append-only row(s) upcast on read")
        expect(text).toContain("Rules of v2 the migrated data breaks:\n  none")
        // Holds now wait one day: Ann's ready hold is due two days earlier; Ben's is new (the repair readied it); Cy's is gone.
        const readyAt = world.now - hours(12)
        expect(plan!.report.timers).toContainEqual({ timer: "holdLapses", id: ids["annHold"]!, before: readyAt + days(3), after: readyAt + days(1) })
        expect(plan!.report.timers).toContainEqual({ timer: "holdLapses", id: ids["benHold"]!, after: world.now + days(1) })
        expect(plan!.report.timers).toContainEqual({ timer: "holdLapses", id: ids["cyHold"]!, before: readyAt + days(3) })
        // Nothing changed: same stamp, same columns, same rows.
        const meta = yield* readMeta
        expect(meta.get("spec_version")).toBeUndefined()
        expect(meta.get("app_schema")).toBe("library-1")
        expect(yield* columns("loan")).toHaveProperty("due")
        expect(yield* columns("fine")).not.toHaveProperty("spec_version")
        expect(sameWorld((yield* loadWorld(v1, strictHistory)).store, before.store)).toBe(true)

        // The library's own migration moves no deadline, and its dry run (applied, then rolled back) succeeds.
        const own = yield* dryRunMigration(library, libraryHistory, { adopt: appSchemaAdapter })
        expect(own.applied).toBe(true)
        expect(own.plan!.report.timers).toEqual([])
        expect(formatPlan(own.plan!)).toContain("Timers whose deadline moves:\n  none")
        expect((yield* readMeta).get("spec_version")).toBeUndefined()
      }))

    it.effect("a migration whose backfill breaks a rule is refused and leaves the database untouched", () =>
      Effect.gen(function*() {
        yield* installV1()
        const before = yield* loadWorld(v1, libraryHistory)
        // Every loan due the moment it starts: the ordered constraint loanStartsBeforeDue breaks.
        const broken: SpecHistory = { ...libraryHistory, migrations: [{ ...v1to2, backfill: { ...v1to2.backfill, Loan: { dueAt: (l) => l["start"] } } }] }
        const refused = yield* Effect.flip(applyMigration(library, broken))
        expect(refused.message).toMatch(/refused: the migrated data breaks \d+ rule/)
        const problems = (refused.report as { problems: ReadonlyArray<{ rule: string }> }).problems.map((p) => p.rule)
        expect(problems).toContain("loanStartsBeforeDue")
        expect((yield* readMeta).get("spec_version")).toBe("1")
        expect(yield* columns("loan")).toHaveProperty("due")
        expect(sameWorld((yield* loadWorld(v1, libraryHistory)).store, before.store)).toBe(true)
        // The engine refuses to start on it rather than serving half-migrated data.
        const start = yield* Effect.exit(makeEngine(library, { clock: "virtual", history: broken }))
        expect(failure(start)).toMatch(/loanStartsBeforeDue|breaks \d+ rule/)
        expect((yield* readMeta).get("spec_version")).toBe("1")
      }))

    it.effect("without a migration path, or a stamp it can trust, the engine refuses to start; it never rebuilds silently", () =>
      Effect.gen(function*() {
        yield* installV1()
        const noPath = { snapshots: libraryHistory.snapshots, migrations: [] }
        const exit = yield* Effect.exit(makeEngine(library, { clock: "virtual", history: noPath }))
        expect(failure(exit)).toMatch(/no migration path to v2/)
        expect(yield* columns("loan")).toHaveProperty("due")
        // A changed spec stamped with the same version is refused too.
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(`UPDATE ${N.meta} SET value = '2' WHERE key = 'spec_version'`)
        yield* sql.unsafe(`UPDATE ${N.meta} SET value = 'not-this-one' WHERE key = 'spec_hash'`)
        const stale = yield* Effect.exit(makeEngine(library, { clock: "virtual", history: libraryHistory }))
        expect(failure(stale)).toMatch(/without a version bump/)
        // Unstamped data is adopted only through an adapter that recognises it.
        yield* installUnstamped()
        const unknown = yield* Effect.exit(makeEngine(library, { clock: "virtual", history: libraryHistory }))
        expect(failure(unknown)).toMatch(/no version stamp/)
        const wrong = yield* Effect.exit(makeEngine(library, { clock: "virtual", history: libraryHistory, adopt: { identify: () => ({ refuse: "not ours" }) } }))
        expect(failure(wrong)).toMatch(/not ours/)
        expect((yield* metaOf).get("spec_version")).toBeUndefined()
        expect(yield* columns("loan")).toHaveProperty("due")
      }))

    // UnstampedAdapter.forget: its keys go once the data is stamped, also when the stamp comes from a migration.
    it.effect("the adapter's keys are forgotten once a migration stamps the adopted data", () =>
      Effect.gen(function*() {
        yield* installUnstamped()
        yield* makeEngine(library, { ...adopting, history: libraryHistory })
        const meta = yield* metaOf
        expect(meta.get("spec_version")).toBe("2")
        expect(meta.has("app_schema")).toBe(false)
      }))
  })
})
