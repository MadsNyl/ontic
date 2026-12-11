/**
 * Model-based conformance: the Postgres-backed engine must behave exactly like
 * the pure interpreter. Every library scenario, and long random walks over the
 * moves the model checker would try, are replayed against both and the worlds
 * compared row by row after every step. The engine runs the virtual clock,
 * moved by `advance`, as the interpreter's `advance` moves its own.
 */
import { advance, buildSeed, Engine, engineLayer, execute, movesFor, System, type Store, viewOf } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { CleanDb, library } from "./support.ts"

const TestEngine = engineLayer(library, { clock: "virtual", seed: "small", allowReset: true }).pipe(Layer.provide(CleanDb))

const normalize = (store: Store) => {
  const out: Record<string, Array<unknown>> = {}
  for (const [entity, rows] of store.tables) {
    out[entity] = [...rows.values()].map((r) => JSON.stringify(r, Object.keys(r).sort())).sort()
  }
  return out
}

describe("engine ≡ interpreter", () => {
  it.layer(TestEngine, { timeout: 120_000 })((it) => {
    for (const scenario of library.scenarios) {
      it.effect(`scenario: ${scenario.name}`, () =>
        Effect.gen(function*() {
          const engine = yield* Engine
          const ids = yield* engine.reset(scenario.seed)
          const seed = library.seeds[scenario.seed]!
          let model = buildSeed(library, seed).store
          let now = seed.now
          const saved: Record<string, string> = { ...ids }
          const resolve = (v: unknown) => (typeof v === "string" && v.startsWith("@") ? (saved[v.slice(1)] ?? v) : v)
          for (const step of scenario.steps) {
            if (step.after) {
              const previous = now
              now += step.after
              model = advance(library, model, now, { from: previous }).store
              yield* engine.advance(now)
            }
            if (step.action !== "tick") {
              const target = typeof step.target === "function" ? step.target(viewOf(library, model), saved) : (resolve(step.target) as string | undefined)
              const input = step.input ? Object.fromEntries(Object.entries(step.input).map(([k, v]) => [k, resolve(v)])) : undefined
              const actor = step.as ? { ...step.as, ...(step.as.id ? { id: resolve(step.as.id) as string } : {}) } : System
              const expected = execute(library, model, { action: step.action, actor, target, input, now })
              const actual = yield* engine.run({ action: step.action, actor, target, input })
              expect(actual.outcome.ok).toBe(expected.ok)
              if (expected.ok) {
                model = expected.store
                if (step.save && expected.subject) saved[step.save] = expected.subject
              }
            }
            const { store } = yield* engine.snapshot
            expect(normalize(store)).toEqual(normalize(model))
          }
        }))
    }

    it.effect("random walks replay identically (and Postgres constraints never fire)", () =>
      Effect.gen(function*() {
        const engine = yield* Engine
        let rng = 12345
        const random = () => ((rng = (rng * 1103515245 + 12345) % 2147483648) / 2147483648)
        const seen = { ok: 0, refused: 0, fired: 0 }
        for (const seedName of ["small", "small", "small", "small", "tiny", "tiny"]) {
          yield* engine.reset(seedName)
          const seed = library.seeds[seedName]!
          let model = buildSeed(library, seed).store
          let now = seed.now
          for (let i = 0; i < 25; i++) {
            if (random() < 0.25) {
              const previous = now
              const r = yield* engine.advance("next")
              now = r.now
              seen.fired += r.report.fired.length
              model = advance(library, model, now, { from: previous }).store
            } else {
              // Exhaustive every other step: refused moves (wrong role, wrong state, for others) too.
              const moves = movesFor(library, seedName, viewOf(library, model), now, undefined, i % 2 === 1)
              const move = moves[Math.floor(random() * moves.length)]!
              const expected = execute(library, model, { action: move.action!, actor: move.actor!, target: move.target, input: move.input, now })
              const actual = yield* engine.run({ action: move.action!, actor: move.actor!, target: move.target, input: move.input })
              expect(actual.outcome.ok).toBe(expected.ok)
              if (expected.ok) model = expected.store
              seen[expected.ok ? "ok" : "refused"]++
            }
            const { store } = yield* engine.snapshot
            expect(normalize(store)).toEqual(normalize(model))
          }
        }
        // The walks went somewhere: actions committed, others were refused, and timers fired.
        expect(seen.ok).toBeGreaterThan(0)
        expect(seen.refused).toBeGreaterThan(0)
        expect(seen.fired).toBeGreaterThan(0)
      }), 300_000)
  })
})
