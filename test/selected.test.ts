/**
 * The ontology-selected suite, replayed against the Postgres engine: every
 * step must give the same outcome as the pure interpreter, and every trace
 * the same world.
 *
 * Rally replayed a stored selection (selected-suite.json, written by its
 * `pnpm testing`). For the library the selection is made here, at test time,
 * with the testgen API and Rally's generator settings: a pool of random
 * traces (80 per seed) and coverage-guided traces (6 per seed), 30 steps
 * each, generator seed 1, over both seeds; `select` keeps the fewest traces
 * (trimmed) that cover what the pool covers. It is deterministic and takes
 * well under a second, so no file is stored.
 *
 * Like Rally's, the pool does not sample open-domain inputs: the library's
 * seeds offer none, so registerMember, addBook and addCopy reach the suite
 * only through the scenarios (conformance.test.ts). Sampling them
 * (`inputs: { samples }`) found an engine/interpreter divergence (U+0000 in
 * text), fixed in the library and kept below as a regression test.
 */
import { advance, buildSeed, Engine, engineLayer, execute, guidedPool, randomPool, replay, select, type Store, type Trace } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer } from "effect"
import { CleanDb, library } from "./support.ts"

const seeds = Object.keys(library.seeds)
const pool: ReadonlyArray<Trace> = [
  ...randomPool(library, { seeds, perSeed: 80, length: 30, rng: 1 }),
  ...guidedPool(library, { seeds, perSeed: 6, length: 30, rng: 1 })
]
const selection = select(library, pool)
const suite = selection.traces

const TestEngine = engineLayer(library, { clock: "virtual", seed: "small", allowReset: true }).pipe(Layer.provide(CleanDb))
const normalize = (store: Store) => Object.fromEntries([...store.tables].map(([e, rows]) => [e, [...rows.values()].map((r) => JSON.stringify(r, Object.keys(r).sort())).sort()]))

describe("selected suite: the selection", () => {
  it("keeps everything the pool covers, in fewer traces", () => {
    const covered = new Set<string>()
    for (const t of pool) for (const i of replay(library, t).coverage) covered.add(i)
    expect(suite.length).toBeGreaterThan(0)
    expect(suite.length).toBeLessThan(pool.length)
    expect([...covered].filter((i) => !selection.covered.has(i))).toEqual([])
  })
})

describe("selected suite: engine ≡ interpreter", () => {
  it.layer(TestEngine, { timeout: 300_000 })((it) => {
    for (const trace of suite) {
      it.effect(trace.name, () =>
        Effect.gen(function*() {
          const engine = yield* Engine
          yield* engine.reset(trace.seed)
          const seed = library.seeds[trace.seed]!
          let model = buildSeed(library, seed).store
          let now = seed.now
          for (const step of trace.steps) {
            if (step.kind === "time") {
              const previous = now
              now = Math.max(now, step.to)
              model = advance(library, model, now, { from: previous }).store
              yield* engine.advance(now)
            } else {
              const expected = execute(library, model, { action: step.action, actor: step.actor, target: step.target, input: step.input, now })
              const actual = yield* engine.run({ action: step.action, actor: step.actor, target: step.target, input: step.input })
              expect(actual.outcome.ok).toBe(expected.ok)
              if (expected.ok) model = expected.store
            }
          }
          const { store } = yield* engine.snapshot
          expect(normalize(store)).toEqual(normalize(model))
        }))
    }

    // Found by sampling open-domain inputs (`inputs: { samples: 2, rng: 1 }`): Effect's Arbitrary for
    // a plain string draws U+0000, which Postgres `text` cannot store. Text fields now refuse it (the
    // field Schema, and the ledger's shape check for values effects write), so both sides refuse alike.
    it.effect("a text input the interpreter accepts is committed by the engine too (U+0000)", () =>
      Effect.gen(function*() {
        const engine = yield* Engine
        yield* engine.reset("small")
        const seed = library.seeds["small"]!
        const req = { action: "registerMember", actor: { role: "Librarian" }, input: { name: "A\u0000B", email: "a@example.com" } }
        const expected = execute(library, buildSeed(library, seed).store, { ...req, now: seed.now })
        const actual = yield* Effect.exit(engine.run(req))
        expect(Exit.isSuccess(actual) ? actual.value.outcome.ok : `failed: ${String(actual.cause)}`).toBe(expected.ok)
      }))
  })
})
