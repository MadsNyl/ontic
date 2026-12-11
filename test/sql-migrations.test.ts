/**
 * The library's v1 → v2 change, read off the committed snapshots: what the
 * diff finds, what the migration must cover, and the SQL it generates.
 * (Rally's db/test/migrations.test.ts, on the library example.)
 */
import { describe, expect, it } from "vitest"
import { days, diffSpecs, type Migration, lintHistory, lintMigration, migrationSql, names, snapshot, type SpecSnapshot } from "./lib.ts"
import { library, libraryHistory, libraryMigrations, v1 } from "./support.ts"

const v2 = libraryHistory.snapshots.find((s) => s.version === 2)!
const v1to2 = libraryMigrations[0]!
const errors = (m: Migration) => lintMigration(v1, v2, m, library).filter((f) => f.severity === "error").map((f) => f.subject)

describe("spec versions", () => {
  it("the committed v2 snapshot is the current spec", () => {
    expect(library.version).toBe(2)
    expect(snapshot(library).hash).toBe(v2.hash)
    expect(v1.hash).not.toBe(v2.hash)
  })
})

describe("diffSpecs v1 → v2", () => {
  it("without the migration, the rename and the state mapping are ambiguous", () => {
    const raw = diffSpecs(v1, v2)
    expect(raw).toContainEqual(expect.objectContaining({ class: "ambiguous", subject: "Loan.due" }))
    expect(raw).toContainEqual(expect.objectContaining({ class: "ambiguous", subject: "Hold.Expired" }))
    // A constraint over the renamed column reads as changed until the rename is applied.
    expect(raw).toContainEqual(expect.objectContaining({ class: "needs-repair", kind: "constraint.changed", subject: "loanStartsBeforeDue" }))
  })

  it("with the migration's renames, every class shows up once", () => {
    const changes = diffSpecs(v1, v2, v1to2).map((c) => `${c.class} ${c.kind} ${c.subject}`)
    expect(changes).toEqual([
      "needs-data field.addedRequired Member.tier",
      "needs-data field.addedRequired Fine.reason",
      "needs-repair invariant.changed loanLimit",
      "additive timer.changed loanDue",
      "needs-repair parameter.added maxLoansPlus"
    ])
  })
})

describe("lintMigration", () => {
  it("the v1 → v2 migration covers everything (the one finding is a warning: loanLimit has no repair)", () => {
    const found = lintMigration(v1, v2, v1to2, library)
    expect(found.filter((f) => f.severity === "error")).toEqual([])
    expect(found.map((f) => `${f.severity} ${f.subject}`)).toEqual(["warning loanLimit"])
  })

  it("an uncovered needs-data or ambiguous change is an error", () => {
    expect(errors({ ...v1to2, backfill: { Fine: v1to2.backfill!["Fine"]! } })).toEqual(["Member.tier"])
    // Without the rename, due is gone (unacknowledged) and dueAt is a new required field without a value.
    expect(errors({ ...v1to2, rename: {} })).toEqual(["Loan.due", "Loan.dueAt"])
    expect(errors({ ...v1to2, mapStates: {} })).toEqual(["Hold.Expired"])
    // Acknowledging a removal and an addition instead of a rename is allowed.
    expect(errors({ ...v1to2, rename: {}, drop: { Loan: ["due"] }, backfill: { ...v1to2.backfill, Loan: { dueAt: (l) => (l["start"] as number) + days(14) } } })).toEqual([])
  })

  it("names that do not exist and repairs on the wrong entity are errors", () => {
    expect(errors({ ...v1to2, rename: { Loan: { dew: "dueAt" } } })).toContain("Loan.dew")
    // returnCopy acts on Loan; loanLimit is about Member.
    expect(errors({ ...v1to2, repair: { loanLimit: "returnCopy" } })).toContain("loanLimit")
  })
})

describe("migrationSql v1 → v2", () => {
  const { before, after } = migrationSql(v1, v2, v1to2)
  it("renames, adds nullable columns before the data step and requires them after", () => {
    expect(before).toContain(`ALTER TABLE "loan" RENAME COLUMN "due" TO "due_at";`)
    expect(before).toContain(`ALTER TABLE "member" ADD COLUMN "tier" text;`)
    // The default applies to rows written from now on; existing rows get the backfill.
    expect(before).toContain(`ALTER TABLE "member" ALTER COLUMN "tier" SET DEFAULT 'Standard';`)
    expect(after).toContain(`ALTER TABLE "member" ALTER COLUMN "tier" SET NOT NULL;`)
    // Old rules go first under their stored names, new ones come back after the data.
    expect(before).toContain(`ALTER TABLE "loan" DROP CONSTRAINT IF EXISTS "ontic_one_open_loan_per_copy";`)
    expect(after.some((s) => s.startsWith(`ALTER TABLE "loan" ADD CONSTRAINT "ontic_one_open_loan_per_copy" EXCLUDE USING btree ("copy" WITH =)`))).toBe(true)
    expect(before).toContain(`ALTER TABLE "loan" DROP CONSTRAINT IF EXISTS "loan_starts_before_due";`)
    expect(after.find((s) => s.includes("loan_starts_before_due"))).toContain(`"due_at"`)
    expect(before).toContain(`ALTER TABLE "hold" DROP CONSTRAINT IF EXISTS "hold_state_one_of";`)
    expect(after.find((s) => s.includes("hold_state_one_of"))).toContain("'Lapsed'")
    expect(after.find((s) => s.includes("hold_state_one_of"))).not.toContain("'Expired'")
  })

  it("append-only rows keep the version they were written under; new rules bind only new rows", () => {
    expect(before).toContain(`ALTER TABLE "fine" ADD COLUMN IF NOT EXISTS spec_version integer NOT NULL DEFAULT 1;`)
    expect(before).toContain(`ALTER TABLE "fine" ALTER COLUMN spec_version SET DEFAULT 2;`)
    expect(before).toContain(`ALTER TABLE "fine" ADD COLUMN "reason" text;`)
    expect(after).toContain(`ALTER TABLE "fine" ADD CONSTRAINT "fine_reason_v2_not_null" CHECK (spec_version < 2 OR "reason" IS NOT NULL);`)
    expect(after).toContain(`COMMENT ON CONSTRAINT "fine_reason_v2_not_null" ON "fine" IS 'ontic:versioned-not-null';`)
    expect(after).toContain(`ALTER TABLE "fine" ADD CONSTRAINT "fine_reason_one_of" CHECK (spec_version < 2 OR ("reason" IN ('Overdue', 'Damage')));`)
    expect([...before, ...after].some((s) => s.includes("UPDATE fine"))).toBe(false)
  })

  it("the versioned check's ownership marker follows the storage prefix", () => {
    const named = migrationSql(v1, v2, v1to2, names({ prefix: "library" }))
    expect(named.after).toContain(`COMMENT ON CONSTRAINT "fine_reason_v2_not_null" ON "fine" IS 'library:versioned-not-null';`)
  })
})

describe("lint: what a migration may not do (review F80, F78)", () => {
  const thing = (fields: ReadonlyArray<{ name: string; kind: "int" | "text" | "time"; optional?: boolean }>, appendOnly = false) => ({
    name: "Thing",
    fields: fields.map((f) => ({ name: f.name, kind: f.kind, optional: f.optional ?? false })),
    states: [],
    final: [],
    appendOnly
  })
  const spec = (version: number, entities: ReadonlyArray<ReturnType<typeof thing>>): SpecSnapshot => ({
    name: "T", version, hash: String(version), entities, constraints: [], invariants: [], timers: []
  })

  it("two fields renamed to one name, or onto a name still in use, are errors", () => {
    const a = spec(1, [thing([{ name: "x", kind: "int" }, { name: "y", kind: "int" }])])
    const b = spec(2, [thing([{ name: "z", kind: "int" }])])
    const both = lintMigration(a, b, { from: 1, to: 2, description: "", rename: { Thing: { x: "z", y: "z" } } })
    expect(both.filter((f) => f.severity === "error").map((f) => f.message).join()).toMatch(/more than one field of Thing is renamed to z/)
    const onto = lintMigration(a, spec(2, [thing([{ name: "y", kind: "int" }])]), { from: 1, to: 2, description: "", rename: { Thing: { x: "y" } } })
    expect(onto.filter((f) => f.severity === "error").map((f) => f.message).join()).toMatch(/already has a field y/)
  })

  it("changing the type of an append-only field is an error", () => {
    const a = spec(1, [thing([{ name: "code", kind: "int" }], true)])
    const b = spec(2, [thing([{ name: "code", kind: "text" }], true)])
    const found = lintMigration(a, b, { from: 1, to: 2, description: "", backfill: { Thing: { code: (r) => String(r["code"]) } } })
    expect(found.filter((f) => f.severity === "error").map((f) => f.message).join()).toMatch(/append-only/)
  })

  it("a version bump without a migration path is an error", () => {
    const found = lintHistory({ snapshots: [v1, v2], migrations: [] }, v2)
    expect(found.map((f) => f.message)).toEqual(["v1 has no migration path to v2: a version bump needs a migration"])
    expect(lintHistory(libraryHistory, v2)).toEqual([])
  })
})
