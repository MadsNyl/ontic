/**
 * Fewer tests, same assurance: test selection driven by the ontology.
 *
 * 1. Coverage model. The spec says what is worth testing, so coverage items
 *    are read off it: every action succeeding, every guard rejecting, every
 *    transition (`move:`, an action's from-states to its `to`), every state
 *    an effect may write (`write:`, the action's `writes`), every state
 *    reached, every timer firing each of its actions, every cascade, every
 *    role being refused. Replays count exactly these kinds of items, so
 *    coverage never exceeds the universe.
 * 2. Candidate pool. Many random traces (mixing allowed and refused moves)
 *    from every seed, plus the hand-written scenarios.
 * 3. Selection. Greedy set cover picks the fewest traces that still cover
 *    every item the pool reaches; each kept trace is cut to the shortest
 *    prefix that keeps its contribution.
 * 4. Adequacy. Mutants are derived from the spec too (drop a guard, widen a
 *    from-state, change a target state, let another role in, drop a cascade,
 *    move or remove a timer). A suite kills a mutant when replaying it
 *    against the mutated spec gives a different outcome or world than the
 *    original. The selected suite should kill what the whole pool kills.
 */
import type { ActionDef, Actor, Ontology } from "./define.ts"
import { System } from "./define.ts"
import { advance, execute, type Outcome } from "./interpreter.ts"
import { movesFor } from "./explore.ts"
import type { InputOptions } from "./inputs.ts"
import { buildSeed } from "./scenarios.ts"
import { fingerprint, viewOf, type Change, type Store } from "./world.ts"

export type Step =
  | { readonly kind: "act"; readonly action: string; readonly actor: Actor; readonly target?: string; readonly input?: Record<string, unknown> }
  | { readonly kind: "time"; readonly to: number }

export interface Trace {
  readonly name: string
  readonly seed: string
  readonly steps: ReadonlyArray<Step>
}

// ---------------------------------------------------------------- coverage items

/** Everything the spec says could happen, as named coverage items. */
export const coverageUniverse = (o: Ontology): Set<string> => {
  const items = new Set<string>()
  for (const [name, a] of Object.entries(o.actions)) {
    items.add(`ok:${name}`)
    for (const g of a.guards) items.add(`guard:${name}:${g.name}`)
    if (!a.internal) {
      for (const role of Object.keys(o.roles)) if (role !== "System" && !a.by.includes(role)) items.add(`role:${name}:${role}`)
      if (a.from) items.add(`state:${name}`)
    }
    const def = o.entities[a.entity]
    if (a.to && !a.creates) for (const from of a.from ?? def?.states ?? []) if (from !== a.to) items.add(`move:${a.entity}:${from}>${a.to}`)
    for (const [entity, states] of Object.entries(a.writes ?? {})) for (const st of states) items.add(`write:${name}:${entity}>${st}`)
  }
  for (const [entity, def] of Object.entries(o.entities)) for (const s of def.states) items.add(`at:${entity}.${s}`)
  for (const [name, t] of Object.entries(o.timers)) for (const a of t.actions) items.add(`timer:${name}>${a}`)
  return items
}

/**
 * Coverage of a set of counted items against the universe: how many of its
 * items are covered, which are missing, and what was observed beyond it
 * (`cascade:` items: which actions an effect runs is its code's decision, so
 * they are not in the universe). The ratio is `covered / total`, never above 1.
 */
export const coverageReport = (o: Ontology, counted: Iterable<string>): { readonly covered: number; readonly total: number; readonly missing: ReadonlyArray<string>; readonly observed: ReadonlyArray<string> } => {
  const universe = coverageUniverse(o)
  const seen = new Set(counted)
  return {
    covered: [...universe].filter((i) => seen.has(i)).length,
    total: universe.size,
    missing: [...universe].filter((i) => !seen.has(i)).sort(),
    observed: [...seen].filter((i) => !universe.has(i)).sort()
  }
}

const covered = (
  o: Ontology,
  step: Step,
  outcome: Outcome | undefined,
  fired: ReadonlyArray<{ timer: string; action: string }>,
  after: Store,
  timerChanges: ReadonlyArray<Change> = []
): Array<string> => {
  const out: Array<string> = []
  // A state change is the action's own transition (its `to` on its entity) or a state its effect wrote.
  const moved = (c: Change) => {
    if (c.op !== "update" || c.before.state === c.after.state || !c.by) return
    const a = o.actions[c.by]
    if (!a) return
    if (c.entity === a.entity && c.after.state === a.to) out.push(`move:${c.entity}:${c.before.state}>${c.after.state}`)
    else if ((a.writes?.[c.entity] ?? []).includes(c.after.state)) out.push(`write:${c.by}:${c.entity}>${c.after.state}`)
  }
  for (const f of fired) out.push(`timer:${f.timer}>${f.action}`, `ok:${f.action}`)
  for (const c of timerChanges) {
    if (c.by) out.push(`ok:${c.by}`)
    moved(c)
  }
  if (outcome?.ok) {
    out.push(...outcome.ran.map((a) => `ok:${a}`))
    for (const [parent, child] of outcome.calls) out.push(`cascade:${parent}>${child}`)
    for (const c of outcome.changes) moved(c)
  } else if (outcome && step.kind === "act") {
    for (const v of outcome.violations) {
      if (v.layer === "guard") out.push(`guard:${step.action}:${v.rule}`)
      if (v.layer === "state") out.push(`state:${step.action}`)
      if (v.layer === "role" && v.rule === "by") out.push(`role:${step.action}:${step.actor.role}`)
    }
  }
  for (const [entity, rows] of after.tables) for (const r of rows.values()) if (r.state) out.push(`at:${entity}.${r.state}`)
  return out
}

// ---------------------------------------------------------------- replay

export interface Replay {
  readonly coverage: Set<string>
  /** Per step: outcome summary and world fingerprint, for comparing two specs. */
  readonly observations: Array<string>
  /** Coverage gained at each step (for trimming). */
  readonly perStep: Array<ReadonlyArray<string>>
}

export const replay = (o: Ontology, trace: Trace): Replay => {
  const seed = o.seeds[trace.seed]!
  let store = buildSeed(o, seed).store
  let now = seed.now
  const coverage = new Set<string>()
  const observations: Array<string> = []
  const perStep: Array<ReadonlyArray<string>> = []
  for (const step of trace.steps) {
    let outcome: Outcome | undefined
    let fired: ReadonlyArray<{ timer: string; action: string }> = []
    let timerChanges: ReadonlyArray<Change> = []
    try {
      if (step.kind === "time") {
        const r = advance(o, store, Math.max(step.to, now), { from: now })
        store = r.store
        now = Math.max(step.to, now)
        fired = r.report.fired
        timerChanges = r.changes
        observations.push(`t${now}:${r.report.fired.map((f) => `${f.timer}>${f.action}:${f.id}`).join(",")}|stuck:${r.report.stuck.map((s) => s.timer).join(",")}`)
      } else {
        outcome = execute(o, store, { action: step.action, actor: step.actor, target: step.target, input: step.input, now })
        if (outcome.ok) store = outcome.store
        observations.push(outcome.ok ? `ok:${outcome.ran.join(">")}` : `no:${outcome.violations.map((v) => `${v.layer}/${v.rule}`).sort().join(",")}`)
      }
    } catch (e) {
      observations.push(`crash:${(e as Error).message}`)
    }
    observations.push(fingerprint(store, now))
    const items = covered(o, step, outcome, fired, store, timerChanges)
    perStep.push(items.filter((i) => !coverage.has(i)))
    for (const i of items) coverage.add(i)
  }
  return { coverage, observations, perStep }
}

// ---------------------------------------------------------------- candidate pool

const prng = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * Random traces that mix allowed and refused moves. Refused moves matter:
 * they are what exercises each guard.
 */
export const randomPool = (o: Ontology, options: { readonly seeds: ReadonlyArray<string>; readonly perSeed: number; readonly length: number; readonly rng?: number; readonly inputs?: InputOptions }): Array<Trace> => {
  const random = prng(options.rng ?? 1)
  const pool: Array<Trace> = []
  for (const seedName of options.seeds) {
    const seed = o.seeds[seedName]!
    const start = buildSeed(o, seed).store
    for (let n = 0; n < options.perSeed; n++) {
      let store = start
      let now = seed.now
      const steps: Array<Step> = []
      const tickBias = 0.1 + random() * 0.4
      for (let i = 0; i < options.length; i++) {
        if (random() < tickBias) {
          const due = advance(o, store, now, { from: now }) // settle
          store = due.store
          let next: number | undefined
          for (const t of Object.values(o.timers)) {
            for (const row of viewOf(o, store).where(t.entity, (r: { state: string }) => r.state === t.state)) {
              const at = t.at(row, viewOf(o, store))
              if (at > now && (next === undefined || at < next)) next = at
            }
          }
          if (next === undefined) continue
          const probes = o.timeProbes ?? []
          if (probes.length && random() < 0.5) {
            const p = probes[Math.floor(random() * probes.length)]!
            if (next - p > now) next = next - p
          }
          steps.push({ kind: "time", to: next })
          store = advance(o, store, next, { from: now }).store
          now = next
          continue
        }
        const moves = movesFor(o, seedName, viewOf(o, store), now, undefined, random() < 0.3, options.inputs)
        // Half the time prefer a move that is allowed, so traces get somewhere.
        const preferOk = random() < 0.6
        let chosen: (typeof moves)[number] | undefined
        for (let tries = 0; tries < 12; tries++) {
          const m = moves[Math.floor(random() * moves.length)]
          if (!m) break
          chosen = m
          if (!preferOk) break
          const r = execute(o, store, { action: m.action!, actor: m.actor!, target: m.target, input: m.input, now })
          if (r.ok) break
        }
        if (!chosen) continue
        const step: Step = { kind: "act", action: chosen.action!, actor: chosen.actor!, ...(chosen.target ? { target: chosen.target } : {}), ...(chosen.input ? { input: chosen.input } : {}) }
        steps.push(step)
        const r = execute(o, store, { action: step.action, actor: step.actor, target: step.target, input: step.input, now })
        if (r.ok) store = r.store
      }
      pool.push({ name: `${seedName}#${n}`, seed: seedName, steps })
    }
  }
  return pool
}

/**
 * Coverage-guided traces: at each step try every candidate move (including
 * ones that should be refused) and take the one that adds the most new
 * coverage items, like a fuzzer. Falls back to a random move when nothing new
 * is reachable in one step.
 */
export const guidedPool = (o: Ontology, options: { readonly seeds: ReadonlyArray<string>; readonly perSeed: number; readonly length: number; readonly rng?: number; readonly sample?: number; readonly inputs?: InputOptions }): Array<Trace> => {
  const random = prng(options.rng ?? 7)
  const seen = new Set<string>()
  const pool: Array<Trace> = []
  for (const seedName of options.seeds) {
    const seed = o.seeds[seedName]!
    for (let n = 0; n < options.perSeed; n++) {
      let store = buildSeed(o, seed).store
      let now = seed.now
      const steps: Array<Step> = []
      for (let i = 0; i < options.length; i++) {
        const all = movesFor(o, seedName, viewOf(o, store), now, undefined, true, options.inputs)
        const sample = all.length > (options.sample ?? 400) ? all.filter(() => random() < (options.sample ?? 400) / all.length) : all
        let best: { step: Step; store: Store; now: number; items: Array<string> } | undefined
        let bestGain = 0
        const consider = (step: Step) => {
          let outcome: Outcome | undefined
          let next = store
          let at = now
          let fired: ReadonlyArray<{ timer: string; action: string }> = []
          let timerChanges: ReadonlyArray<Change> = []
          if (step.kind === "time") {
            const r = advance(o, store, step.to, { from: now })
            next = r.store
            at = step.to
            fired = r.report.fired
            timerChanges = r.changes
          } else {
            outcome = execute(o, store, { action: step.action, actor: step.actor, target: step.target, input: step.input, now })
            if (outcome.ok) next = outcome.store
          }
          const items = covered(o, step, outcome, fired, next, timerChanges)
          const gain = items.filter((x) => !seen.has(x)).length + random() * 0.5
          if (gain > bestGain) {
            bestGain = gain
            best = { step, store: next, now: at, items }
          }
        }
        for (const m of sample) consider({ kind: "act", action: m.action!, actor: m.actor!, ...(m.target ? { target: m.target } : {}), ...(m.input ? { input: m.input } : {}) })
        const deadline = nextTimer(o, store, now)
        if (deadline !== undefined) {
          consider({ kind: "time", to: deadline })
          for (const p of o.timeProbes ?? []) if (deadline - p > now) consider({ kind: "time", to: deadline - p })
        }
        if (!best || bestGain < 1) {
          // Nothing new one step away: take a random allowed move or let time pass, to get somewhere new.
          if (deadline !== undefined && random() < 0.35) best = { step: { kind: "time", to: deadline }, store: advance(o, store, deadline, { from: now }).store, now: deadline, items: [] }
          else {
            for (let tries = 0; tries < 20 && sample.length; tries++) {
              const m = sample[Math.floor(random() * sample.length)]!
              const r = execute(o, store, { action: m.action!, actor: m.actor!, target: m.target, input: m.input, now })
              if (r.ok) {
                best = { step: { kind: "act", action: m.action!, actor: m.actor!, ...(m.target ? { target: m.target } : {}), ...(m.input ? { input: m.input } : {}) }, store: r.store, now, items: [] }
                break
              }
            }
          }
        }
        if (!best) break
        steps.push(best.step)
        store = best.store
        now = best.now
        for (const x of best.items) seen.add(x)
      }
      pool.push({ name: `guided:${seedName}#${n}`, seed: seedName, steps })
    }
  }
  return pool
}

const nextTimer = (o: Ontology, store: Store, now: number): number | undefined => {
  let next: number | undefined
  const view = viewOf(o, store)
  for (const t of Object.values(o.timers)) {
    for (const row of view.where(t.entity, (r: { state: string }) => r.state === t.state)) {
      const at = t.at(row, view)
      if (at > now && (next === undefined || at < next)) next = at
    }
  }
  return next
}

/** Scenarios as traces (the hand-written suite). */
export const scenarioTraces = (o: Ontology): Array<Trace> =>
  o.scenarios.map((s) => {
    const seed = o.seeds[s.seed]!
    const built = buildSeed(o, seed)
    const ids: Record<string, string> = { ...built.names }
    const resolve = (v: unknown) => (typeof v === "string" && v.startsWith("@") ? (ids[v.slice(1)] ?? v) : v)
    let store = built.store
    let now = seed.now
    const steps: Array<Step> = []
    for (const st of s.steps) {
      if (st.after) {
        now += st.after
        steps.push({ kind: "time", to: now })
        store = advance(o, store, now, { from: now - (st.after ?? 0) }).store
      }
      if (st.action === "tick") continue
      const target = typeof st.target === "function" ? st.target(viewOf(o, store), ids) : (resolve(st.target) as string | undefined)
      const input = st.input ? Object.fromEntries(Object.entries(st.input).map(([k, v]) => [k, resolve(v)])) : undefined
      const actor = st.as ? { ...st.as, ...(st.as.id ? { id: resolve(st.as.id) as string } : {}) } : System
      steps.push({ kind: "act", action: st.action, actor, ...(target ? { target } : {}), ...(input ? { input } : {}) })
      const r = execute(o, store, { action: st.action, actor, target, input, now })
      if (r.ok) {
        store = r.store
        if (st.save && r.subject) ids[st.save] = r.subject
      }
    }
    return { name: s.name, seed: s.seed, steps }
  })

// ---------------------------------------------------------------- selection

export interface Selection {
  readonly traces: ReadonlyArray<Trace>
  readonly covered: ReadonlySet<string>
}

/** Greedy set cover, then cut each kept trace to the prefix that still adds something new. */
export const select = (o: Ontology, pool: ReadonlyArray<Trace>): Selection => {
  const replays = pool.map((t) => ({ trace: t, r: replay(o, t) }))
  const target = new Set<string>()
  for (const { r } of replays) for (const i of r.coverage) target.add(i)
  const chosen: Array<{ trace: Trace; r: Replay }> = []
  const have = new Set<string>()
  while (have.size < target.size) {
    let best: { trace: Trace; r: Replay } | undefined
    let gain = 0
    for (const c of replays) {
      let g = 0
      for (const i of c.r.coverage) if (!have.has(i)) g++
      if (g > gain || (g === gain && best && g > 0 && c.trace.steps.length < best.trace.steps.length)) {
        best = c
        gain = g
      }
    }
    if (!best || gain === 0) break
    chosen.push(best)
    for (const i of best.r.coverage) have.add(i)
  }
  // Trim: cut each kept trace to the shortest prefix that keeps the suite's total coverage.
  const kept: Array<Trace> = chosen.map((c) => c.trace)
  const total = (ts: ReadonlyArray<Trace>) => {
    const u = new Set<string>()
    for (const t of ts) for (const i of replay(o, t).coverage) u.add(i)
    return u.size
  }
  const goal = have.size
  for (let k = 0; k < kept.length; k++) {
    const full = kept[k]!
    const r = chosen[k]!.r
    // Candidate cut points: after each step that gained something, shortest first.
    const cuts = r.perStep.map((items, idx) => (items.length ? idx + 1 : 0)).filter((n) => n > 0)
    for (const cut of cuts) {
      const trial = [...kept.slice(0, k), { ...full, steps: full.steps.slice(0, cut) }, ...kept.slice(k + 1)]
      if (total(trial) >= goal) {
        kept[k] = trial[k]!
        break
      }
    }
  }
  const trimmed = kept
  const final = new Set<string>()
  for (const t of trimmed) for (const i of replay(o, t).coverage) final.add(i)
  return { traces: trimmed, covered: final }
}

// ---------------------------------------------------------------- mutants

export interface Mutant {
  readonly name: string
  readonly kind: "dropGuard" | "widenFrom" | "wrongTarget" | "extraRole" | "dropCascade" | "shiftTimer" | "dropTimer"
  readonly ontology: Ontology
}

const withAction = (o: Ontology, name: string, patch: (a: ActionDef) => ActionDef): Ontology => ({
  ...o,
  actions: { ...o.actions, [name]: patch(o.actions[name]!) }
})

/** Faults an implementation (or a coding agent) could plausibly introduce, read off the spec. */
export const mutants = (o: Ontology, cascades: ReadonlyArray<string>): Array<Mutant> => {
  const out: Array<Mutant> = []
  for (const [name, a] of Object.entries(o.actions)) {
    for (const g of a.guards) {
      out.push({ name: `dropGuard ${name}.${g.name}`, kind: "dropGuard", ontology: withAction(o, name, (x) => ({ ...x, guards: x.guards.filter((y) => y !== g) })) })
    }
    if (a.from) {
      out.push({ name: `widenFrom ${name}`, kind: "widenFrom", ontology: withAction(o, name, (x) => { const { from: _, ...rest } = x; return rest as ActionDef }) })
    }
    if (a.to) {
      const states = o.entities[a.entity]!.states
      const other = states.find((s) => s !== a.to && !(a.from ?? []).includes(s))
      if (other) out.push({ name: `wrongTarget ${name}→${other}`, kind: "wrongTarget", ontology: withAction(o, name, (x) => ({ ...x, to: other, writes: { ...x.writes, [a.entity]: [...(x.writes?.[a.entity] ?? []), a.to!] } })) })
    }
    if (!a.internal) {
      const extra = Object.keys(o.roles).find((r) => r !== "System" && !a.by.includes(r))
      if (extra) out.push({ name: `extraRole ${name}+${extra}`, kind: "extraRole", ontology: withAction(o, name, (x) => ({ ...x, by: [...x.by, extra] })) })
    }
  }
  for (const edge of cascades) {
    const [parent, child] = edge.split(">") as [string, string]
    const effect = o.actions[parent]?.effect
    if (!effect) continue
    out.push({
      name: `dropCascade ${parent}→${child}`,
      kind: "dropCascade",
      ontology: withAction(o, parent, (x) => ({
        ...x,
        effect: (ctx) => effect({ ...ctx, world: { ...ctx.world, run: (an: string, args: Parameters<typeof ctx.world.run>[1]) => (an === child ? undefined : ctx.world.run(an, args)) } })
      }))
    })
  }
  for (const [name, t] of Object.entries(o.timers)) {
    out.push({ name: `shiftTimer ${name}+15m`, kind: "shiftTimer", ontology: { ...o, timers: { ...o.timers, [name]: { ...t, at: (row, w) => t.at(row, w) + 15 * 60_000 } } } })
    const { [name]: _, ...rest } = o.timers
    out.push({ name: `dropTimer ${name}`, kind: "dropTimer", ontology: { ...o, timers: rest } })
  }
  return out
}

const observe = (o: Ontology, trace: Trace) => replay(o, trace).observations

/** Which mutants does each suite kill? Reference observations are computed once per trace. */
export const mutationMatrix = (o: Ontology, ms: ReadonlyArray<Mutant>, traces: ReadonlyArray<Trace>) => {
  const reference = traces.map((t) => observe(o, t))
  return ms.map((m) => {
    const killers: Array<number> = []
    traces.forEach((t, i) => {
      const got = observe(m.ontology, t)
      const ref = reference[i]!
      if (got.length !== ref.length || got.some((g, k) => g !== ref[k])) killers.push(i)
    })
    return { mutant: m.name, kind: m.kind, killers }
  })
}
