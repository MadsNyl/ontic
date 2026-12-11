/**
 * QA round 5 (F129): a history's snapshots are checked, not trusted: the
 * hash is recomputed from the body and the body's shape validated before the
 * engine uses either. Both backends.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { entity, f, migration, snapshot, type SpecHistory, makeEngine } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { DbLive, installShop, shop, shopEntities } from "./support.ts"

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String(exit.cause) : "succeeded")
const s1 = shop(1)
const s2 = shop(2, { ...shopEntities, Thing: entity({ fields: { label: f.text(), size: f.int().opt(), colour: f.text().opt() } }) })
const step = migration({ from: 1, to: 2, description: "colours" })

describe("QA round 5: history snapshots (F129)", () => {
  it.layer(DbLive, { timeout: 120_000 })((it) => {
    it.effect("a snapshot whose body does not hash to its recorded hash is refused", () =>
      Effect.gen(function*() {
        yield* installShop(s1)
        // v1's recorded hash, over a body that is not v1's (it has no `size`).
        const forged = { ...snapshot(shop(1, { ...shopEntities, Thing: entity({ fields: { label: f.text() } }) })), hash: snapshot(s1).hash }
        const h: SpecHistory = { snapshots: [forged, snapshot(s2)], migrations: [step] }
        expect(failure(yield* Effect.exit(makeEngine(s2, { clock: "virtual", seed: "start", history: h })))).toMatch(/v1.*hashes to .* not .*recorded/)
      }))

    it.effect("a malformed snapshot is refused before it is used", () =>
      Effect.gen(function*() {
        yield* installShop(s1)
        const broken = { ...snapshot(s1), entities: "Thing" } as never
        const h: SpecHistory = { snapshots: [broken, snapshot(s2)], migrations: [step] }
        expect(failure(yield* Effect.exit(makeEngine(s2, { clock: "virtual", seed: "start", history: h })))).toMatch(/v1.*malformed.*entities/)
      }))
  })
})
