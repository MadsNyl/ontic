/**
 * Postgres enforces the generated constraints (layers 3–4 a second time):
 * for every library entity, a valid witness row is accepted and each rule
 * the DDL claims to enforce refuses the matching bad row, with the SQLSTATE
 * and the constraint name the DDL gives it. Every witness runs in its own
 * transaction, which is always rolled back. Also: the virtual clock refuses
 * times Postgres cannot store.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { checkConstraints, columnName, ddl, Engine, engineLayer, entity, f, fieldsOf, names, type Ontology, snake, tableName, viewOf, type AnyRow } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { CleanDb, library, shop } from "./support.ts"

const TestLayer = engineLayer(library, { clock: "virtual", seed: "small", allowReset: true }).pipe(Layer.provideMerge(CleanDb))
const manifest = ddl(library).enforced
const start = "2027-01-04T12:00:00Z"
const end = "2027-01-04T13:00:00Z"
const later = "2027-01-04T14:00:00Z"
type Data = Record<string, string | number | boolean | null>

interface Statement {
  readonly text: string
  readonly params?: ReadonlyArray<unknown>
}

const insert = (entityName: string, id: string, data: Data, o: Ontology = library): Statement => {
  const row: Data = { id, createdAt: start, state: o.entities[entityName]?.initial ?? "", stateEnteredAt: start, ...data }
  const keys = Object.keys(row)
  return {
    text: `INSERT INTO ${tableName(entityName)} (${keys.map((k) => `"${columnName(k)}"`).join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    params: keys.map((k) => row[k])
  }
}
const raw = (text: string): Statement => ({ text })

// Run each witness in isolation. Force deferred foreign keys to check before
// deliberately rolling back a successful witness.
const accepted = new Error("witness accepted")
const trySql = (...statements: ReadonlyArray<Statement>) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const exit = yield* Effect.exit(sql.withTransaction(Effect.gen(function*() {
      for (const s of statements) yield* sql.unsafe(s.text, s.params ?? []).unprepared
      yield* sql.unsafe(`SET CONSTRAINTS ALL IMMEDIATE`).unprepared
      return yield* Effect.fail(accepted)
    })))
    if (Exit.isSuccess(exit)) throw new Error("witness did not roll back")
    return Cause.squash(exit.cause)
  })

/** The driver's error (SQLSTATE `code`, `constraint`) somewhere under the SqlError. */
const expectRefused = (error: unknown, code: string, constraint?: string) => {
  const seen = new Set<unknown>()
  const find = (e: unknown): Record<string, unknown> | undefined => {
    if (!e || typeof e !== "object" || seen.has(e)) return undefined
    seen.add(e)
    const o = e as Record<string, unknown>
    if (o["code"] === code) return o
    for (const key of ["cause", "reason", "error"]) {
      const hit = find(o[key])
      if (hit) return hit
    }
    return undefined
  }
  const hit = find(error)
  if (!hit) throw new Error(`Expected SQLSTATE ${code}${constraint ? ` (${constraint})` : ""}, got ${String(error)}`, { cause: error })
  if (constraint) expect(hit).toHaveProperty("constraint", constraint)
}

/** A valid row of each entity, against the `small` seed. */
const fixtures = (ids: Record<string, string>): Record<string, Data> => ({
  Member: { name: "Witness", email: "witness@example.com", tier: "Standard" },
  Book: { title: "Witness book", author: "Anon" },
  Copy: { book: ids["dune"]!, barcode: "W-1", kind: "Print" },
  Loan: { copy: ids["c1"]!, member: ids["ann"]!, start, dueAt: end },
  Hold: { copy: ids["c1"]!, member: ids["ann"]! },
  Fine: { member: ids["ann"]!, loan: "loan-witness", amount: 200, reason: "Overdue" }
})

// A finished loan for the fine to point at (out of every rule's whenStates).
const prerequisites = (rows: Record<string, Data>) => [insert("Loan", "loan-witness", { ...rows["Loan"], state: "Returned", returnedAt: end })]

interface Pair {
  readonly good: Data
  readonly bad: Data
  readonly code: string
  /** Rules on the same table that would refuse the bad row first: dropped inside the witness. */
  readonly mask?: ReadonlyArray<string>
}

const constraintPairs: Record<string, Pair> = {
  // Unique rules are exclusion constraints (deferred to commit), so a duplicate is an exclusion violation.
  barcodeIsUnique: { good: { barcode: "W-2" }, bad: {}, code: "23P01" },
  // Not overlapping in time, so only the unique index can refuse it.
  oneOpenLoanPerCopy: { good: { state: "Returned", start: end, dueAt: later }, bad: { start: end, dueAt: later }, code: "23P01" },
  oneHoldPerMemberAndCopy: { good: { state: "Cancelled" }, bad: {}, code: "23P01" },
  // Two running loans of one copy are already refused by oneOpenLoanPerCopy: drop it to see the exclusion constraint.
  loansOfACopyDoNotOverlap: { good: { start: end, dueAt: later }, bad: { start: "2027-01-04T12:30:00Z", dueAt: later }, code: "23P01", mask: ["oneOpenLoanPerCopy"] }
}

describe("Postgres enforces the generated constraints", () => {
  it.layer(TestLayer, { timeout: 120_000 })((it) => {
    it.effect("the clock refuses times Postgres cannot store (Codex R2-H2)", () =>
      Effect.gen(function*() {
        const engine = yield* Engine
        yield* engine.reset("small")
        const huge = yield* Effect.exit(engine.advance(8640000000000001))
        const half = yield* Effect.exit(engine.advance({ by: 0.5 }))
        expect(Exit.isFailure(huge)).toBe(true)
        expect(Exit.isFailure(half)).toBe(true)
        const ok = yield* engine.run({ action: "registerMember", actor: { role: "Librarian" }, input: { name: "Dee", email: "dee@example.com" } })
        expect(ok.outcome.ok).toBe(true)
      }))

    for (const [name, def] of Object.entries(library.entities)) {
      it.effect(`${name}: state, required fields, ranges and references`, () =>
        Effect.gen(function*() {
          const ids = yield* (yield* Engine).reset("small")
          const rows = fixtures(ids)
          const setup = prerequisites(rows)
          const witness = (patch: Data = {}) => trySql(...setup, insert(name, "candidate", { ...rows[name], ...patch }))
          expect(yield* witness()).toBe(accepted)
          const table = tableName(name)
          for (const field of ["id", "createdAt", "state", "stateEnteredAt"]) {
            expectRefused(yield* witness({ [field]: null }), "23502")
          }
          expectRefused(yield* trySql(...setup, insert(name, "candidate", rows[name]!), insert(name, "candidate", rows[name]!)), "23505", `${table}_pkey`)
          if (def.states.length) expectRefused(yield* witness({ state: "Probably" }), "23514", `${table}_state_one_of`)
          for (const [field, spec] of fieldsOf(def)) {
            const column = columnName(field)
            if (!spec.optional) expectRefused(yield* witness({ [field]: null }), "23502")
            if (spec.kind === "ref") {
              expectRefused(yield* witness({ [field]: "absent-id" }), "23503", `${table}_${column}_fk`)
              expect(manifest).toContainEqual({
                rule: `${name}.${field} → ${spec.target} (functional)`,
                as: spec.optional ? "FOREIGN KEY" : "FOREIGN KEY + NOT NULL"
              })
              if (spec.optional) expect(yield* witness({ [field]: null })).toBe(accepted)
            }
            if (spec.kind === "enum") expectRefused(yield* witness({ [field]: "Probably" }), "23514", `${table}_${column}_one_of`)
            if (spec.min !== undefined) expectRefused(yield* witness({ [field]: spec.min - 1 }), "23514", `${table}_${column}_min`)
            if (spec.max !== undefined) expectRefused(yield* witness({ [field]: spec.max + 1 }), "23514", `${table}_${column}_max`)
          }
          if (def.appendOnly) {
            const row = insert(name, "candidate", rows[name]!)
            const column = columnName(fieldsOf(def).find(([, s]) => s.kind === "money" || s.kind === "int")![0])
            expectRefused(yield* trySql(...setup, row, raw(`UPDATE ${table} SET "${column}" = 2 WHERE id = 'candidate'`)), "P0001")
            expectRefused(yield* trySql(...setup, row, raw(`DELETE FROM ${table} WHERE id = 'candidate'`)), "P0001")
          }
        }))
    }

    it.effect("the library declares an append-only entity and an optional reference (the loop above covers both)", () =>
      Effect.sync(() => {
        expect(Object.values(library.entities).some((d) => d.appendOnly)).toBe(true)
        expect(Object.values(library.entities).some((d) => fieldsOf(d).some(([, s]) => s.kind === "ref" && s.optional))).toBe(true)
        expect(Object.values(library.entities).some((d) => fieldsOf(d).some(([, s]) => s.min !== undefined))).toBe(true)
      }))

    for (const c of library.constraints) {
      if (c.kind === "disjoint" || (c.kind === "noOverlap" && c.key.length !== 1)) continue
      it.effect(c.name, () =>
        Effect.gen(function*() {
          const ids = yield* (yield* Engine).reset("small")
          const rows = fixtures(ids)
          const setup = prerequisites(rows)
          const row = rows[c.entity]!
          // Index-backed rules carry the storage prefix (their names are schema-wide).
          const name = c.kind === "ordered" ? snake(c.name) : names().indexName(snake(c.name))
          if (c.kind === "ordered") {
            expect(yield* trySql(...setup, insert(c.entity, "candidate", row))).toBe(accepted)
            expectRefused(yield* trySql(...setup, insert(c.entity, "candidate", { ...row, [c.after]: row[c.before]! })), "23514", name)
          } else {
            const pair = constraintPairs[c.name]
            if (!pair) throw new Error(`No witness pair for ${c.name}`)
            for (const masked of pair.mask ?? []) {
              const rule = library.constraints.find((x) => x.name === masked)!
              // Deferred checks of the rows inserted so far run first: a table with pending checks cannot be altered.
              setup.push(raw(`SET CONSTRAINTS ALL IMMEDIATE`))
              setup.push(raw(`ALTER TABLE "${tableName(rule.entity)}" DROP CONSTRAINT IF EXISTS "${names().indexName(snake(masked))}"`))
            }
            setup.push(insert(c.entity, "first", row))
            expect(yield* trySql(...setup, insert(c.entity, "second", { ...row, ...pair.good }))).toBe(accepted)
            expectRefused(yield* trySql(...setup, insert(c.entity, "second", { ...row, ...pair.bad })), pair.code, name)
          }
        }))
    }

    it.effect("runtime-only rules are reported as such (disjoint, invariants)", () =>
      Effect.sync(() => {
        const runtimeOnly = ddl(library).runtimeOnly.map((r) => r.rule)
        expect(runtimeOnly).toContain("noHoldOnOwnLoan")
        for (const inv of library.invariants) expect(runtimeOnly).toContain(inv.name)
      }))

    it.effect("ordered requires both endpoints even when a field is optional", () =>
      Effect.gen(function*() {
        const o = shop(1, { OptionalInterval: entity({ fields: { startsAt: f.time().opt(), endsAt: f.time() } }) }, {
          constraints: [{
            kind: "ordered", entity: "OptionalInterval", name: "optionalIntervalOrdered",
            before: "startsAt", after: "endsAt", message: "The interval starts before it ends"
          }],
          seeds: {}
        })
        const statements = ddl(o).statements
          .filter((statement) => statement.startsWith(`CREATE TABLE "optional_interval"`) || statement.startsWith(`ALTER TABLE "optional_interval"`))
          .map(raw)
        const inspect = (startsAt?: number | null) => {
          const row: AnyRow = { id: "interval", createdAt: Date.parse(start), state: "", stateEnteredAt: Date.parse(start), startsAt, endsAt: Date.parse(end) }
          return checkConstraints(o, viewOf(o, { seq: 1, tables: new Map([["OptionalInterval", new Map([[row.id, row]])]]) }))
        }
        expect(inspect(Date.parse(start))).toEqual([])
        expect(inspect()).toMatchObject([{ rule: "optionalIntervalOrdered" }])
        expect(inspect(null)).toMatchObject([{ rule: "optionalIntervalOrdered" }])
        expect(yield* trySql(...statements, insert("OptionalInterval", "valid", { startsAt: start, endsAt: end }, o))).toBe(accepted)
        expectRefused(yield* trySql(...statements, insert("OptionalInterval", "invalid", { endsAt: end }, o)), "23514", "optional_interval_ordered")
      }))
  })
})
