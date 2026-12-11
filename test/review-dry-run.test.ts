/**
 * Pre-publish review, High 9: the dry run plans once, under the lock, and
 * applies (then rolls back) exactly that plan, so what it prints is what it
 * validated (same clock reading, same new ids).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { defaultIds, dryRunMigration } from "./lib.ts"
import { DAY, DbLive, installV1, library, libraryHistory, v1World } from "./support.ts"

describe("the dry run (review H9)", () => {
  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("plans once: ids for the rows its migration creates are made once, and the plan it reports is the one it applied", () =>
      Effect.gen(function*() {
        const world = v1World()
        // A clock past the open loans' due dates: the migration fires loanDue and writes new fines.
        yield* installV1(world, { now: world.now + 20 * DAY })
        const made: Array<string> = []
        const newId = (entity: string, seq: number) => {
          const id = defaultIds(entity, seq)
          made.push(id)
          return id
        }
        const dry = yield* dryRunMigration(library, libraryHistory, { newId })
        expect(dry.applied).toBe(true)
        const fines = dry.plan!.inserted["Fine"] ?? 0
        expect(fines).toBeGreaterThan(0)
        expect(made.filter((id) => id.startsWith("fine-")).length).toBe(fines)
      }))
  })
})
