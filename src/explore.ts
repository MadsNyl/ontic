/**
 * The bounded model checker.
 *
 * From a seed, try every action every actor could take (and letting time
 * pass to the next timer), breadth first, up to a depth. Guards decide what
 * is allowed; the ledger (layers 3–5) is checked afterwards. Anything the
 * guards allow but the ledger forbids is a counterexample: a hole in the
 * spec, shown as the shortest trace that reaches it.
 *
 * A second mode does long seeded random walks for depth the search cannot reach.
 */
import { System, type Actor, type AnyRow, type Ontology, type WorldView } from "./define.ts"
import { DateTime } from "effect"
import { fieldCandidates, type InputOptions } from "./inputs.ts"
import { advance, dueTimers, execute, nextDeadline, type Violation } from "./interpreter.ts"
import { checkConstraints, checkInvariants, checkShape } from "./rules.ts"
import { buildSeed } from "./scenarios.ts"
import { fingerprint, viewOf, type Store } from "./world.ts"

export interface Move {
  readonly kind: "action" | "tick"
  /** For ticks: stop this long before the next deadline instead of at it. */
  readonly before?: number
  /** For ticks: only retry timers that are already overdue, without moving the clock (the engine's "next" when work is due). */
  readonly retry?: boolean
  readonly action?: string
  readonly actor?: Actor
  readonly target?: string
  readonly input?: Record<string, unknown>
  /** For ticks: the time moved to, and what fired. */
  readonly to?: number
  readonly fired?: ReadonlyArray<string>
}

export interface Counterexample {
  readonly kind: "invariant" | "stuckTimer" | "crash" | "cascade"
  readonly rule: string
  readonly message: string
  readonly trace: ReadonlyArray<Move>
}

export interface ExploreReport {
  readonly seed: string
  readonly mode: "bfs" | "random"
  readonly depth: number
  readonly states: number
  readonly transitions: number
  readonly attempted: number
  readonly counterexamples: ReadonlyArray<Counterexample>
  /** Entity.state pairs seen, and actions that succeeded at least once. */
  readonly reachedStates: ReadonlyArray<string>
  readonly firedActions: ReadonlyArray<string>
  /**
   * Actions that never made a move (nor fired by a timer or cascade), and why: `system` (only the system may run
   * them: pass `internal`, or name them in `actions`), or `noMove` (no actor,
   * target or input for them in any state reached).
   */
  readonly untriedActions: ReadonlyArray<{ readonly action: string; readonly reason: "system" | "noMove" }>
  readonly truncated: boolean
}

export interface ExploreOptions {
  readonly depth: number
  readonly maxStates?: number
  /** Limit to these actions (default: every action a role may run). Naming an action only the system runs tries it as System. */
  readonly actions?: ReadonlyArray<string>
  /** Also try the actions only the system runs (internal, or with no roles), as System. */
  readonly internal?: boolean
  /** Stop after this many distinct counterexamples. */
  readonly maxCounterexamples?: number
  /** Schema-derived samples for open-domain inputs (see inputs.ts). Off by default. */
  readonly inputs?: InputOptions
}

interface Node {
  readonly store: Store
  readonly now: number
  readonly trace: ReadonlyArray<Move>
}

const product = (lists: ReadonlyArray<[string, ReadonlyArray<unknown>]>): Array<Record<string, unknown>> =>
  lists.reduce<Array<Record<string, unknown>>>(
    (acc, [key, values]) => acc.flatMap((partial) => values.map((v) => ({ ...partial, [key]: v }))),
    [{}]
  )

/** Every concrete move (actor, target, input) worth trying in this state. */
export const movesFor = (
  o: Ontology,
  seedName: string,
  view: WorldView,
  now: number,
  only?: ReadonlyArray<string>,
  /** Also try moves the spec should refuse: every role, every state, acting for others. */
  exhaustive = false,
  /** How to fill open-domain inputs the seed gives no candidates for. */
  inputOptions: InputOptions = {},
  /** Also try the actions only the system runs, as System (named ones in `only` always are). */
  internal = false
): Array<Move> => {
  const seed = o.seeds[seedName]!
  const moves: Array<Move> = []
  for (const [name, a] of Object.entries(o.actions)) {
    if (only && !only.includes(name)) continue
    const bySystem = systemOnly(a)
    // Exhaustive (refused moves for test generation) keeps trying every role on the ones without roles, as before.
    if (exhaustive ? !!a.internal : bySystem && !(internal || only)) continue
    const actors: Array<Actor> = bySystem && !exhaustive ? [System] : []
    for (const role of exhaustive ? Object.keys(o.roles).filter((r) => r !== "System") : bySystem ? [] : a.by) {
      const def = o.roles[role]
      if (!def?.identity) actors.push({ role })
      else for (const row of view.all(def.identity) as ReadonlyArray<AnyRow>) if (!def.where || def.where(row)) actors.push({ role, id: row.id })
    }
    const targets: Array<string | undefined> = a.creates
      ? [undefined]
      : (view.all(a.entity) as ReadonlyArray<AnyRow>).filter((r) => exhaustive || !a.from || a.from.includes(r.state)).map((r) => r.id)
    let inputs: Array<Record<string, unknown>>
    const given = seed.inputs?.[name]
    if (given) inputs = [...given(view, now)]
    else {
      const lists: Array<[string, ReadonlyArray<unknown>]> = []
      let complete = true
      for (const [field, f] of Object.entries(a.input)) {
        const values = fieldCandidates(f, `${name}.${field}`, view, now, inputOptions)
        if (!values) {
          complete = false
          break
        }
        lists.push([field, values])
      }
      if (!complete) continue
      inputs = product(lists)
    }
    for (const actor of actors) {
      for (const target of targets) {
        for (const input of inputs) {
          // Only where the spec declares it (`explore.selfInputs`): a role acting for itself skips inputs naming someone else.
          const self = o.explore?.selfInputs?.[actor.role]
          if (!exhaustive && self !== undefined && typeof input[self] === "string" && input[self] !== actor.id) continue
          moves.push({ kind: "action", action: name, actor, ...(target ? { target } : {}), input })
        }
      }
    }
  }
  return moves
}

/** Only the system may run it: internal, or no role may. */
const systemOnly = (a: { readonly internal?: boolean; readonly by: ReadonlyArray<string> }) => !!a.internal || a.by.length === 0

const untried = (o: Ontology, tried: ReadonlySet<string>, fired: ReadonlySet<string>, options: { readonly actions?: ReadonlyArray<string>; readonly internal?: boolean }) =>
  Object.entries(o.actions)
    .filter(([name]) => !tried.has(name) && !fired.has(name) && (!options.actions || options.actions.includes(name)))
    .map(([name, a]) => ({ action: name, reason: systemOnly(a) && !options.internal && !options.actions ? ("system" as const) : ("noMove" as const) }))
    .sort((x, y) => x.action.localeCompare(y.action))

/** Time moves: to the next deadline, and to each declared probe before it. */
const tickMoves = (o: Ontology): Array<Move> => [
  { kind: "tick" },
  { kind: "tick", retry: true },
  ...(o.timeProbes ?? []).map((before) => ({ kind: "tick" as const, before }))
]

const ledger = (o: Ontology, store: Store): Array<Violation> => {
  const view = viewOf(o, store)
  return [...checkShape(o, view), ...checkConstraints(o, view), ...checkInvariants(o, view)]
}

const record = (o: Ontology, store: Store, reached: Set<string>) => {
  for (const [entity, rows] of store.tables) for (const row of rows.values()) if (row.state) reached.add(`${entity}.${row.state}`)
}

type StepResult =
  | { readonly kind: "ok"; readonly node: Node; readonly fired: ReadonlyArray<string>; readonly examples?: ReadonlyArray<Counterexample> }
  | { readonly kind: "rejected" }
  | { readonly kind: "bad"; readonly examples: ReadonlyArray<Counterexample> }

const step = (o: Ontology, node: Node, move: Move): StepResult => {
  if (move.kind === "tick") {
    if (move.retry) {
      if (dueTimers(o, node.store, node.now).length === 0) return { kind: "rejected" }
    }
    const deadline = move.retry ? undefined : nextDeadline(o, node.store, node.now)
    // A timer that was stuck may have become runnable after an action: retry it at the current time, as the engine's "next" does.
    const overdue = dueTimers(o, node.store, node.now).length > 0
    if (deadline === undefined && !(overdue && move.before === undefined)) return { kind: "rejected" }
    const to = deadline === undefined ? node.now : deadline - (move.before ?? 0)
    if (to <= node.now && !(overdue && move.before === undefined && to === node.now)) return { kind: "rejected" }
    // Same timer contract as the engine: each timer action is checked by the ledger on its own.
    const advanced = advance(o, node.store, to, { from: node.now })
    const trace = [...node.trace, { kind: "tick" as const, to, fired: advanced.report.fired.map((f) => `${f.timer}→${f.action}(${f.id})`) }]
    const examples: Array<Counterexample> = advanced.report.stuck.map((s) => ({
      kind: "stuckTimer" as const,
      rule: s.timer,
      message: `Timer ${s.timer} on ${s.id} is due but none of its actions can run: ${s.violations.map((v) => v.message).join("; ")}`,
      trace
    }))
    for (const v of ledger(o, advanced.store)) examples.push({ kind: "invariant", rule: v.rule, message: v.message, trace })
    // Like the engine, keep what the timers that did fire committed, and keep exploring from there.
    if (examples.some((e) => e.kind === "invariant")) return { kind: "bad", examples }
    return { kind: "ok", node: { store: advanced.store, now: to, trace }, fired: advanced.report.fired.map((f) => f.action), examples }
  }
  const outcome = execute(o, node.store, { action: move.action!, actor: move.actor!, target: move.target, input: move.input, now: node.now }, { skipLedger: true })
  if (!outcome.ok) {
    const crash = outcome.violations.find((v) => v.rule === "crash")
    if (crash) return { kind: "bad", examples: [{ kind: "crash", rule: move.action!, message: crash.message, trace: [...node.trace, move] }] }
    // Refused by its own role/state/input/guards: an ordinary rejection. Anything
    // else (a cascade the guards did not foresee, an undeclared write) is a spec hole.
    const own = outcome.violations.every((v) => ["role", "state", "input", "guard", "action"].includes(v.layer) && !v.message.includes("(cascade)") && !v.rule.endsWith(".writes") && !v.rule.endsWith(".emits") && !v.rule.endsWith(".fails"))
    if (own) return { kind: "rejected" }
    return { kind: "bad", examples: outcome.violations.map((v) => ({ kind: "cascade" as const, rule: `${move.action}:${v.rule}`, message: `Guards allowed ${move.action} but it failed: ${v.message}`, trace: [...node.trace, move] })) }
  }
  const trace = [...node.trace, move]
  const problems = ledger(o, outcome.store)
  if (problems.length > 0) return { kind: "bad", examples: problems.map((v) => ({ kind: "invariant", rule: v.rule, message: v.message, trace })) }
  return { kind: "ok", node: { store: outcome.store, now: node.now, trace }, fired: outcome.ran }
}

export const explore = (o: Ontology, seedName: string, options: ExploreOptions): ExploreReport => {
  const seed = o.seeds[seedName]
  if (!seed) throw new Error(`Unknown seed ${seedName}`)
  const built = buildSeed(o, seed)
  if (built.problems.length > 0) throw new Error(`Seed ${seedName} breaks the rules: ${built.problems.map((p) => p.message).join("; ")}`)
  const maxStates = options.maxStates ?? 200_000
  const maxCe = options.maxCounterexamples ?? 25
  const seen = new Set<string>([fingerprint(built.store, seed.now)])
  const reached = new Set<string>()
  const fired = new Set<string>()
  const found = new Map<string, Counterexample>()
  const tried = new Set<string>()
  record(o, built.store, reached)
  let frontier: Array<Node> = [{ store: built.store, now: seed.now, trace: [] }]
  let transitions = 0
  let attempted = 0
  let truncated = false

  for (let d = 0; d < options.depth && frontier.length > 0; d++) {
    const next: Array<Node> = []
    for (const node of frontier) {
      const view = viewOf(o, node.store)
      const actionMoves = movesFor(o, seedName, view, node.now, options.actions, false, options.inputs, options.internal)
      for (const m of actionMoves) tried.add(m.action!)
      const moves: Array<Move> = [...actionMoves, ...tickMoves(o)]
      for (const move of moves) {
        attempted++
        const r = step(o, node, move)
        if (r.kind === "rejected") continue
        if (r.kind === "bad") {
          for (const ce of r.examples) if (!found.has(ce.rule)) found.set(ce.rule, ce)
          continue
        }
        transitions++
        for (const ce of r.examples ?? []) if (!found.has(ce.rule)) found.set(ce.rule, ce)
        for (const a of r.fired) fired.add(a)
        const key = fingerprint(r.node.store, r.node.now)
        if (seen.has(key)) continue
        seen.add(key)
        record(o, r.node.store, reached)
        next.push(r.node)
        if (seen.size >= maxStates) {
          truncated = true
          break
        }
      }
      if (truncated || found.size >= maxCe) break
    }
    if (truncated || found.size >= maxCe) break
    frontier = next
  }
  return {
    seed: seedName,
    mode: "bfs",
    depth: options.depth,
    states: seen.size,
    transitions,
    attempted,
    counterexamples: [...found.values()],
    reachedStates: [...reached].sort(),
    firedActions: [...fired].sort(),
    untriedActions: untried(o, tried, fired, options),
    truncated
  }
}

/** Deterministic PRNG (mulberry32) so random walks can be replayed. */
const prng = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export const randomWalks = (o: Ontology, seedName: string, options: { readonly walks: number; readonly length: number; readonly seed?: number; readonly tickBias?: number; readonly inputs?: InputOptions; readonly internal?: boolean }): ExploreReport => {
  const seed = o.seeds[seedName]
  if (!seed) throw new Error(`Unknown seed ${seedName}`)
  const built = buildSeed(o, seed)
  const random = prng(options.seed ?? 42)
  const reached = new Set<string>()
  const fired = new Set<string>()
  const found = new Map<string, Counterexample>()
  const seen = new Set<string>()
  const tried = new Set<string>()
  let transitions = 0
  let attempted = 0
  for (let w = 0; w < options.walks; w++) {
    let node: Node = { store: built.store, now: seed.now, trace: [] }
    for (let i = 0; i < options.length; i++) {
      const moves = movesFor(o, seedName, viewOf(o, node.store), node.now, undefined, false, options.inputs, options.internal)
      for (const m of moves) tried.add(m.action!)
      // Try moves in random order until one is allowed; tick with some probability.
      const order = moves.map((m) => ({ m, k: random() })).sort((a, b) => a.k - b.k).map((x) => x.m)
      const ticks = tickMoves(o).sort(() => random() - 0.5)
      const candidatesInOrder: Array<Move> = random() < (options.tickBias ?? 0.15) ? [...ticks, ...order] : [...order, ...ticks]
      let moved = false
      for (const move of candidatesInOrder) {
        attempted++
        const r = step(o, node, move)
        if (r.kind === "rejected") continue
        if (r.kind === "bad") {
          for (const ce of r.examples) if (!found.has(ce.rule)) found.set(ce.rule, ce)
          moved = false
          break
        }
        transitions++
        for (const ce of r.examples ?? []) if (!found.has(ce.rule)) found.set(ce.rule, ce)
        for (const a of r.fired) fired.add(a)
        node = r.node
        seen.add(fingerprint(node.store, node.now))
        record(o, node.store, reached)
        moved = true
        break
      }
      if (!moved) break
    }
  }
  return {
    seed: seedName,
    mode: "random",
    depth: options.length,
    states: seen.size,
    transitions,
    attempted,
    counterexamples: [...found.values()],
    reachedStates: [...reached].sort(),
    firedActions: [...fired].sort(),
    untriedActions: untried(o, tried, fired, options),
    truncated: false
  }
}

export const formatTrace = (trace: ReadonlyArray<Move>): Array<string> =>
  trace.map((m, i) =>
    m.kind === "tick"
      ? `${i + 1}. time passes to ${DateTime.formatIso(DateTime.makeUnsafe(m.to!)).slice(0, 16)}Z${m.fired?.length ? `: ${m.fired.join(", ")}` : ""}`
      : `${i + 1}. ${m.actor?.role}${m.actor?.id ? `(${m.actor.id})` : ""} ${m.action}${m.target ? ` ${m.target}` : ""}${m.input && Object.keys(m.input).length ? ` ${JSON.stringify(m.input)}` : ""}`
  )
