/**
 * Plays scenarios step by step against the interpreter, letting time pass
 * (and timers fire) between steps.
 */
import type { Ontology, Scenario, ScenarioStep, Seed } from "./define.ts"
import { advance, execute, type InterpreterOptions, type TimerReport, type Violation } from "./interpreter.ts"
import { checkConstraints, checkInvariants, checkShape } from "./rules.ts"
import { withDefaults } from "./fields.ts"
import { Draft, defaultIds, emptyStore, viewOf, type Store } from "./world.ts"

export const buildSeed = (o: Ontology, seed: Seed, newId = defaultIds) => {
  const draft = new Draft(emptyStore(o), newId)
  const world = {
    ...viewOf(o, draft.store()),
    get: (e: string, id: string | undefined) => viewOf(o, draft.store()).get(e, id),
    must: (e: string, id: string) => viewOf(o, draft.store()).must(e, id),
    all: (e: string) => viewOf(o, draft.store()).all(e),
    where: (e: string, p: (r: any) => boolean) => viewOf(o, draft.store()).where(e, p),
    follow: (e: string, r: any, p: ReadonlyArray<string>) => viewOf(o, draft.store()).follow(e, r, p),
    create: (entity: string, data: Record<string, unknown>, options?: { state?: string }) =>
      draft.create(entity, withDefaults(o.entities[entity]?.fields ?? {}, data), options?.state ?? o.entities[entity]?.initial ?? "", seed.now - 1),
    update: (entity: string, id: string, patch: Record<string, unknown>) => draft.update(entity, id, patch),
    run: () => {
      throw new Error("Seeds build rows directly; they cannot run actions")
    }
  }
  const names = seed.build(world as never)
  const store = draft.store()
  const view = viewOf(o, store)
  const problems = [...checkShape(o, view), ...checkConstraints(o, view), ...checkInvariants(o, view)]
  return { store, names, problems }
}

export interface StepResult {
  readonly step: number
  readonly action: string
  readonly at: number
  readonly ok: boolean
  readonly expected: ScenarioStep["expect"]
  readonly violations: ReadonlyArray<Violation>
  readonly timers: TimerReport
  readonly passed: boolean
  readonly note?: string
}

export interface ScenarioResult {
  readonly name: string
  readonly passed: boolean
  readonly steps: ReadonlyArray<StepResult>
  readonly then: ReadonlyArray<{ readonly name: string; readonly passed: boolean }>
  readonly seedProblems: ReadonlyArray<Violation>
  /** The world at the end, the clock, and the saved names (for dumping a world). */
  readonly store: Store
  readonly now: number
  readonly ids: Readonly<Record<string, string>>
}

const resolve = (value: unknown, ids: Record<string, string>): unknown =>
  typeof value === "string" && value.startsWith("@") ? (ids[value.slice(1)] ?? value) : value

export const runScenario = (o: Ontology, scenario: Scenario, options: InterpreterOptions = {}): ScenarioResult => {
  const seed = o.seeds[scenario.seed]
  if (!seed) throw new Error(`Scenario ${scenario.name} uses unknown seed ${scenario.seed}`)
  const built = buildSeed(o, seed, options.newId)
  let store: Store = built.store
  let now = seed.now
  const ids: Record<string, string> = { ...built.names }
  const steps: Array<StepResult> = []

  scenario.steps.forEach((step, index) => {
    let timers: TimerReport = { fired: [], stuck: [] }
    if (step.after) {
      const from = now
      now += step.after
      const advanced = advance(o, store, now, { ...options, from })
      store = advanced.store
      timers = advanced.report
    }
    if (step.action === "tick") {
      steps.push({ step: index, action: "tick", at: now, ok: true, expected: "ok", violations: [], timers, passed: timers.stuck.length === 0 })
      return
    }
    const target = typeof step.target === "function" ? step.target(viewOf(o, store), ids) : (resolve(step.target, ids) as string | undefined)
    const input = step.input ? Object.fromEntries(Object.entries(step.input).map(([k, v]) => [k, resolve(v, ids)])) : undefined
    const actor = step.as ? { ...step.as, ...(step.as.id ? { id: resolve(step.as.id, ids) as string } : {}) } : { role: "System" }
    const outcome = execute(o, store, { action: step.action, actor, target, input, now }, options)
    const expected = step.expect ?? "ok"
    let passed: boolean
    let note: string | undefined
    if (outcome.ok) {
      store = outcome.store
      if (step.save && outcome.subject) ids[step.save] = outcome.subject
      passed = expected === "ok"
      if (!passed) note = `expected rejection by ${(expected as { rejectedBy: string }).rejectedBy}`
    } else {
      const want = expected === "ok" ? undefined : expected.rejectedBy
      passed = want !== undefined && outcome.violations.some((v) => v.rule === want || v.layer === want)
      if (!passed) note = outcome.violations.map((v) => `[${v.layer}:${v.rule}] ${v.message}`).join("; ")
    }
    steps.push({
      step: index,
      action: step.action,
      at: now,
      ok: outcome.ok,
      expected,
      violations: outcome.ok ? [] : outcome.violations,
      timers,
      passed: passed && timers.stuck.length === 0,
      ...(note ? { note } : timers.stuck.length ? { note: `stuck timers: ${timers.stuck.map((s) => s.timer).join(", ")}` } : {})
    })
  })

  const view = viewOf(o, store)
  const then = (scenario.then ?? []).map((t) => {
    let passed = false
    try {
      passed = t.holds(view, ids)
    } catch {
      passed = false
    }
    return { name: t.name, passed }
  })
  return {
    name: scenario.name,
    passed: built.problems.length === 0 && steps.every((s) => s.passed) && then.every((t) => t.passed),
    steps,
    then,
    seedProblems: built.problems,
    store,
    now,
    ids
  }
}
