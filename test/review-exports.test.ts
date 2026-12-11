/**
 * Pre-publish review, Medium 15: ontic/postgres exports a supported list,
 * not the migrator's internals; a missing optional driver is a typed,
 * actionable error, not a defect.
 */
import { Cause, Effect, Exit } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as postgres from "../src/postgres/index.ts"

describe("ontic/postgres exports (review M15)", () => {
  it("is exactly the supported list", () => {
    expect(Object.keys(postgres).sort()).toEqual([
      "DriverMissing",
      "Engine",
      "EngineError",
      "MigrationError",
      "Storage",
      "applyMigration",
      "createSchema",
      "dryRunMigration",
      "engineLayer",
      "formatPlan",
      "installWorld",
      "loadWorld",
      "makeEngine",
      "pgliteLayer",
      "planMigration",
      "postgresLayer",
      "scheduler",
      "startup",
      "storageLayer",
      "upgradeStorageTo",
      "withStorage",
      "writeWorld"
    ])
  })
})

describe("a missing driver (review M15)", () => {
  afterEach(() => {
    vi.doUnmock("@effect/sql-pg")
    vi.resetModules()
  })

  it("fails the layer with DriverMissing, naming the packages to install", async () => {
    vi.resetModules()
    vi.doMock("@effect/sql-pg", () => {
      throw new Error("Cannot find package '@effect/sql-pg'")
    })
    const { postgresLayer } = await import("../src/postgres/layers.ts")
    const exit = await Effect.runPromiseExit(Effect.provide(Effect.void, postgresLayer("postgres://nobody@127.0.0.1:1/none")))
    expect(Exit.isFailure(exit)).toBe(true)
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) as { _tag?: string; message?: string } : undefined
    expect(error?._tag).toBe("DriverMissing")
    expect(error?.message).toMatch(/@effect\/sql-pg@4\.2\.1/)
  })
})
