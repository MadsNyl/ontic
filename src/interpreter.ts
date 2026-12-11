/**
 * Runs actions against a world: role → state → input → guards → effect →
 * constraints (layer 4) → invariants (layer 5). Nothing is committed unless
 * every check passes, so the "ledger" gate is always safe to reject.
 */
import type { ActionDef, Actor, AnyRow, Ontology, World, WorldView } from "./define.ts"
import { System } from "./define.ts"
import { type Exit, Option, Schema } from "effect"
import { fieldInfo, MAX_INPUT_TIME, MIN_TIME, withDefaults } from "./fields.ts"
import { isRefusal, type RefusalClass, refusalData } from "./refusals.ts"
import { checkLedger, type SkippedRule } from "./rules.ts"
import { Draft, defaultIds, viewOf, type Change, type Store } from "./world.ts"

/** Which check refused: the action's own precheck (action, role, state, input, guard) or the ledger (shape, constraint, invariant), or a migration. */
export const VIOLATION_LAYERS = ["action", "role", "state", "input", "guard", "shape", "constraint", "invariant", "migration"] as const
export type ViolationLayer = (typeof VIOLATION_LAYERS)[number]

/**
 * The rule names of the interpreter's own checks (`Violation.rule`), by the
 * check that makes them. Guards, constraints and invariants refuse under
 * their own names. Matching on these instead of string literals keeps an
 * application's error mapping in step with the interpreter.
 */
export const BuiltInRule = {
  /** layer `action`: there is no action of that name. */
  unknownAction: "exists",
  /** layer `role`: an internal action, run by someone other than System. */
  internal: "internal",
  /** layer `role`: the actor's role is not in the action's `by`. */
  by: "by",
  /** layer `role`: the actor's identity row is missing, or not one of the role (`where`). */
  identity: "identity",
  /** layer `input`: no target given, or it does not exist. */
  target: "target",
  /** layer `action`: the effect, or a cascade, threw. */
  crash: "crash",
  /** layer `state`: the target is in a state the action does not start from: `<Entity>.<State>`. */
  state: (entity: string, state: string) => `${entity}.${state}`,
  /** layer `input`: an input field is missing or invalid: the field's name. */
  input: (field: string) => field,
  /** layer `action`: the effect moved a row to a state its action does not declare in `writes`. */
  writes: (action: string) => `${action}.writes`,
  /** layer `action`: the effect emitted to a service its action does not declare, or a payload the service's Schema does not accept. */
  emits: (action: string) => `${action}.emits`,
  /** layer `action`: a guard returned a refusal it does not declare in `fails`. */
  fails: (guard: string) => `${guard}.fails`,
  /** layer `shape`: a row's field (or `state`) breaks layer 3: `<Entity>.<field>`. */
  shape: (entity: string, field: string) => `${entity}.${field}`,
  /** layer `shape`: the world's id counter (`Store.seq`) is not a whole number of at least 0. */
  seq: "seq",
  /** layer `constraint`: an append-only row was changed: `<Entity>.appendOnly`. */
  appendOnly: (entity: string) => `${entity}.appendOnly`,
  /** A timer fired but left the row due at the same moment: `<timer>.progress`. */
  timerProgress: (timer: string) => `${timer}.progress`,
  /** A timer was still due after an advance's processing limit: `<timer>.limit`. */
  timerLimit: (timer: string) => `${timer}.limit`
} as const

export interface Violation {
  readonly layer: ViolationLayer
  readonly rule: string
  readonly message: string
  readonly entity?: string
  readonly id?: string
  /** For a typed guard refusal: its tag (e.g. "SeatTaken") and the facts it carries. */
  readonly tag?: string
  readonly data?: Readonly<Record<string, unknown>>
}

/** A message for a declared service, written by an effect and delivered after commit. */
export interface OutboxMessage {
  readonly service: string
  /** The payload encoded with the service Schema of the version that wrote it (plain JSON). */
  readonly payload: unknown
  /** The action that emitted it. */
  readonly by?: string
  /** The spec version that wrote it, once stored (0: written before messages were stamped). */
  readonly specVersion?: number
}

export interface Request {
  readonly action: string
  readonly actor: Actor
  readonly target?: string | undefined
  readonly input?: Record<string, unknown> | undefined
  readonly now: number
}

export type Outcome =
  | {
    readonly ok: true
    readonly store: Store
    readonly changes: ReadonlyArray<Change>
    /** Id of the row the action created or acted on. */
    readonly subject: string | undefined
    /** Actions run as part of this one, in order (including itself). */
    readonly ran: ReadonlyArray<string>
    /** Direct cascade edges: [parent action, child action]. */
    readonly calls: ReadonlyArray<readonly [string, string]>
    /** Service messages to deliver once this outcome is committed. */
    readonly outbox: ReadonlyArray<OutboxMessage>
    /** With `complete`: the rules the ledger could not decide on the partly loaded world, and why. */
    readonly skipped?: ReadonlyArray<SkippedRule>
    /** With `complete`: rules checked where they could be, but not on every row (a row they needed was not loaded). */
    readonly partial?: ReadonlyArray<SkippedRule>
  }
  | { readonly ok: false; readonly violations: ReadonlyArray<Violation> }

class Rejected extends Error {
  readonly violations: ReadonlyArray<Violation>
  constructor(violations: ReadonlyArray<Violation>) {
    super(violations.map((v) => v.message).join("; "))
    this.violations = violations
  }
}

export interface InterpreterOptions {
  readonly newId?: (entity: string, seq: number) => string
  /** Skip layer 4/5 checks. Only the model checker's "what if" mode uses this. */
  readonly skipLedger?: boolean
  /**
   * The entities whose every row is in the store, for a world built from part
   * of an application's data (`worldFromRows`): the ledger then checks only
   * what such a world can decide, and the outcome lists what it skipped. See
   * `checkLedger`. Without it the store is the whole world.
   */
  readonly complete?: ReadonlyArray<string>
}

/** Checks that do not need the effect to run: used by execute, explain and available. */
export const precheck = (
  o: Ontology,
  view: WorldView,
  req: Omit<Request, "now"> & { readonly now: number },
  options: { readonly cascade?: boolean; readonly skipInputGuards?: boolean } = {}
): { readonly action?: ActionDef; readonly target?: AnyRow; readonly violations: Array<Violation> } => {
  const violations: Array<Violation> = []
  const action = o.actions[req.action]
  if (!action) return { violations: [{ layer: "action", rule: BuiltInRule.unknownAction, message: `There is no action called ${req.action}` }] }

  if (!options.cascade) {
    if (action.internal && req.actor.role !== "System") {
      violations.push({ layer: "role", rule: BuiltInRule.internal, message: `${req.action} can only be run by the system` })
    } else if (!action.by.includes(req.actor.role) && req.actor.role !== "System") {
      violations.push({
        layer: "role",
        rule: BuiltInRule.by,
        message: `${req.actor.role} may not ${req.action}; allowed: ${action.by.join(", ")}`
      })
    }
    const role = o.roles[req.actor.role]
    if (role?.identity && req.actor.role !== "System") {
      const who = view.get(role.identity, req.actor.id)
      if (!who) {
        violations.push({ layer: "role", rule: BuiltInRule.identity, message: `Acting as ${req.actor.role} needs a ${role.identity} id` })
      } else if (role.where && !role.where(who)) {
        violations.push({ layer: "role", rule: BuiltInRule.identity, message: `${role.identity} ${req.actor.id} is not a ${req.actor.role}` })
      }
    }
  }

  let target: AnyRow | undefined
  if (!action.creates) {
    if (req.target === undefined) {
      violations.push({ layer: "input", rule: BuiltInRule.target, message: `${req.action} needs a ${action.entity} to act on` })
    } else {
      target = view.get(action.entity, req.target) as AnyRow | undefined
      if (!target) {
        violations.push({ layer: "input", rule: BuiltInRule.target, message: `${action.entity} ${req.target} does not exist` })
      } else if (action.from && !action.from.includes(target.state)) {
        violations.push({
          layer: "state",
          rule: BuiltInRule.state(action.entity, target.state),
          message: `${action.entity} ${target.id} is ${target.state}; ${req.action} needs ${action.from.join(" or ")}`,
          entity: action.entity,
          id: target.id
        })
      }
    }
  }

  const input = req.input ?? {}
  if (!options.skipInputGuards) {
    for (const [name, f] of Object.entries(action.input)) {
      const field = fieldInfo(f)
      const value = input[name]
      if (value === undefined) {
        if (!field.optional) violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} is required` })
        continue
      }
      const typeOk =
        field.kind === "text" || field.kind === "ref" || field.kind === "enum" ? typeof value === "string" :
        field.kind === "bool" ? typeof value === "boolean" :
        typeof value === "number" && Number.isInteger(value)
      if (!typeOk) {
        violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} must be ${field.kind === "bool" ? "true or false" : field.kind === "text" || field.kind === "ref" || field.kind === "enum" ? "text" : "a whole number"}` })
        continue
      }
      if (field.kind === "time" && ((value as number) < MIN_TIME || (value as number) > MAX_INPUT_TIME)) {
        violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} must be a date between 1970 and 9000` })
        continue
      }
      if (field.kind === "ref" && field.target && !view.get(field.target, value as string)) {
        violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name}: ${field.target} ${String(value)} does not exist` })
      }
      if (field.kind === "enum" && !field.values?.includes(value as string)) {
        violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} must be one of ${field.values?.join(", ")}` })
      }
      if ((field.kind === "int" || field.kind === "money") && typeof value === "number") {
        if (field.min !== undefined && value < field.min) {
          violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} must be at least ${field.min}` })
        }
        if (field.max !== undefined && value > field.max) {
          violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} must be at most ${field.max}` })
        }
      }
      // The field's Schema has the last word (the messages above say why in the spec's own terms).
      if (violations.length === 0 && !isValid(f.schema)(value)) violations.push({ layer: "input", rule: BuiltInRule.input(name), message: `${name} is not a valid ${field.kind}` })
    }
  }

  // Guards only run when the basics hold, so they can rely on target and input.
  if (violations.length === 0) {
    for (const guard of action.guards) {
      if (options.skipInputGuards && guard.usesInput) continue
      let result: ReturnType<typeof guard.check>
      try {
        result = guard.check({ world: view, target, input, actor: req.actor, now: req.now })
      } catch (e) {
        result = `could not be checked (${(e as Error).message})`
      }
      if (result === true) continue
      const where = { entity: action.entity, ...(target ? { id: target.id } : {}) }
      if (isRefusal(result)) {
        // The data in its Schema's encoded form (plain JSON), as the class it was declared with encodes it:
        // `Refused.as` decodes it back, and it travels over an API as it is.
        const declared = (guard.fails ?? []).find((c) => c.identifier === result._tag)
        const encoded = declared ? refusalEncoder(declared)(result) : Option.none()
        const data = Option.isSome(encoded) ? withoutTag(encoded.value) : refusalData(result)
        violations.push({ layer: "guard", rule: guard.name, message: result.message, ...where, tag: result._tag, data })
        // A refusal the guard does not declare would reach the API untyped: a hole in the spec, like an undeclared write.
        if (!(guard.fails ?? []).some((c) => c.identifier === result._tag)) {
          violations.push({ layer: "action", rule: BuiltInRule.fails(guard.name), message: `${req.action}: guard ${guard.name} returned ${result._tag}, which it does not declare in fails`, ...where })
        }
      } else {
        violations.push({ layer: "guard", rule: guard.name, message: result, ...where })
      }
    }
  }
  return { action, ...(target ? { target } : {}), violations }
}

const refusalEncoders = new WeakMap<object, (u: unknown) => Option.Option<unknown>>()
const refusalEncoder = (cls: RefusalClass<any, any>) => {
  let encode = refusalEncoders.get(cls)
  if (!encode) refusalEncoders.set(cls, encode = Schema.encodeUnknownOption(cls as unknown as Schema.Codec<unknown, unknown>))
  return encode
}
const withoutTag = (u: unknown): Record<string, unknown> => {
  const { _tag: _ignored, ...rest } = u as Record<string, unknown>
  return rest
}

const encoders = new WeakMap<Schema.Top, (u: unknown) => Exit.Exit<unknown, unknown>>()
const encoderOf = (schema: Schema.Top) => {
  let encode = encoders.get(schema)
  if (!encode) encoders.set(schema, encode = Schema.encodeUnknownExit(schema as Schema.Codec<unknown, unknown>))
  return encode
}

const validators = new WeakMap<Schema.Top, (u: unknown) => boolean>()
const isValid = (schema: Schema.Top) => {
  let is = validators.get(schema)
  if (!is) validators.set(schema, is = Schema.is(schema as Schema.Codec<unknown>))
  return is
}

export const execute = (o: Ontology, store: Store, req: Request, options: InterpreterOptions = {}): Outcome => {
  // The id counter is checked before any id is made from it.
  if (!(Number.isSafeInteger(store.seq) && store.seq >= 0)) {
    return { ok: false, violations: [{ layer: "shape", rule: BuiltInRule.seq, message: `The world's id counter ${String(store.seq)} is not a whole number of at least 0` }] }
  }
  const draft = new Draft(store, options.newId ?? defaultIds)
  const ran: Array<string> = []
  const calls: Array<readonly [string, string]> = []
  // Remember failures even if an effect catches the exception.
  let refusal: Rejected | undefined

  const runOne = (r: Request, cascade: boolean): AnyRow | undefined => {
    const view = viewOf(o, draft.store())
    const pre = precheck(o, view, r, { cascade })
    if (pre.violations.length > 0) {
      throw new Rejected(
        cascade ? pre.violations.map((v) => ({ ...v, message: `${r.action} (cascade): ${v.message}` })) : pre.violations
      )
    }
    const action = pre.action!
    ran.push(r.action)
    const outer = draft.by
    draft.by = r.action
    try {
      const before = pre.target
      let subject = before
      if (subject && action.to && action.to !== subject.state) {
        subject = draft.update(action.entity, subject.id, { state: action.to, stateEnteredAt: r.now }, true)
      }
      const world = worldFor(o, draft, r.now, (name, args) => {
        if (refusal) throw refusal
        calls.push([r.action, name])
        try {
          runOne({ action: name, actor: System, target: args.target, input: args.input, now: r.now }, true)
        } catch (e) {
          refusal ??= e instanceof Rejected ? e : new Rejected([
            { layer: "action", rule: BuiltInRule.crash, message: `${name} (cascade) failed: ${(e as Error).message}` }
          ])
          throw refusal
        }
      }, (entity, id, state) => {
        if (entity === action.entity && id === before?.id && state === action.to) return
        if ((action.writes?.[entity] ?? []).includes(state)) return
        refusal ??= new Rejected([{
          layer: "action", rule: BuiltInRule.writes(r.action),
          message: `${r.action} moved ${entity} ${id} to ${state} without declaring it in writes`, entity, id
        }])
        throw refusal
      }, (service, payload) => {
        const schema = o.services?.[service]
        if (!(action.emits ?? []).includes(service) || !schema) {
          refusal ??= new Rejected([{ layer: "action", rule: BuiltInRule.emits(r.action), message: `${r.action} emitted to ${service} without declaring it in emits` }])
          throw refusal
        }
        // Stored encoded, with this (the writer's) version's Schema: the outbox holds JSON, and the
        // delivery decodes it with the same version's Schema (transforming Schemas round-trip).
        const encoded = encoderOf(schema)(payload)
        if (encoded._tag === "Failure") {
          refusal ??= new Rejected([{ layer: "action", rule: BuiltInRule.emits(r.action), message: `${r.action} emitted a message ${service} does not accept` }])
          throw refusal
        }
        draft.outbox.push({ service, payload: encoded.value, by: r.action })
      })
      const created = action.effect?.({ world, target: subject, before, input: r.input ?? {}, actor: r.actor, now: r.now })
      if (refusal) throw refusal
      if (!action.creates) return subject
      if (created) return created
      const entity = o.entities[action.entity]!
      const data: Record<string, unknown> = {}
      for (const name of Object.keys(entity.fields)) if (r.input?.[name] !== undefined) data[name] = r.input[name]
      return draft.create(action.entity, withDefaults(entity.fields, data), entity.initial ?? "", r.now)
    } finally {
      draft.by = outer
    }
  }

  let subject: AnyRow | undefined
  try {
    subject = runOne(req, false)
  } catch (e) {
    if (refusal) return { ok: false, violations: refusal.violations }
    if (e instanceof Rejected) return { ok: false, violations: e.violations }
    return { ok: false, violations: [{ layer: "action", rule: BuiltInRule.crash, message: `${req.action} failed: ${(e as Error).message}` }] }
  }

  for (const change of draft.changes) {
    if (change.op === "update" && o.entities[change.entity]?.appendOnly) {
      return { ok: false, violations: [{ layer: "constraint", rule: BuiltInRule.appendOnly(change.entity), message: `${change.entity} rows are never changed; add a new entry instead`, entity: change.entity, id: change.id }] }
    }
  }
  const next = draft.store()
  let scoped: { readonly skipped: ReadonlyArray<SkippedRule>; readonly partial: ReadonlyArray<SkippedRule> } | undefined
  if (!options.skipLedger) {
    const ledger = checkLedger(o, next, options.complete ? { complete: options.complete } : {})
    if (ledger.violations.length > 0) return { ok: false, violations: ledger.violations }
    if (options.complete) scoped = { skipped: ledger.skipped, partial: ledger.partial }
  }
  return { ok: true, store: next, changes: draft.changes, subject: subject?.id, ran, calls, outbox: draft.outbox, ...(scoped ?? {}) }
}

const worldFor = (
  o: Ontology,
  draft: Draft,
  now: number,
  run: (action: string, args: { target?: string; input?: Record<string, unknown> }) => void,
  checkStateWrite: (entity: string, id: string, state: string) => void,
  emit: (service: string, payload: unknown) => void
): World => {
  const view = () => viewOf(o, draft.store())
  return {
    get: (e, id) => view().get(e, id),
    must: (e, id) => view().must(e, id),
    all: (e) => view().all(e),
    where: (e, p) => view().where(e, p),
    follow: (e, row, path) => view().follow(e, row, path),
    create: (entity, data, options) => {
      const def = o.entities[entity]
      if (!def) throw new Error(`Unknown entity ${entity}`)
      return draft.create(entity, withDefaults(def.fields, data as Record<string, unknown>), options?.state ?? def.initial ?? "", now) as any
    },
    update: (entity, id, patch) => {
      const p = patch as Record<string, unknown>
      if ("state" in p && p["state"] !== view().must(entity, id).state) {
        checkStateWrite(entity, id, p["state"] as string)
      }
      draft.update(entity, id, "state" in p ? { ...p, stateEnteredAt: now } : p)
    },
    run: (action, args) => run(action, args),
    emit
  }
}

// ---------------------------------------------------------------- explain / available

export interface Explanation {
  readonly action: string
  readonly allowed: boolean
  readonly violations: ReadonlyArray<Violation>
  readonly ui?: ActionDef["ui"]
  readonly description: string
}

/** Why can (or can't) this actor do this right now? */
export const explain = (o: Ontology, store: Store, req: Request): Explanation => {
  const view = viewOf(o, store)
  const action = o.actions[req.action]
  const pre = precheck(o, view, req, { skipInputGuards: req.input === undefined })
  return {
    action: req.action,
    allowed: pre.violations.length === 0,
    violations: pre.violations,
    description: action?.description ?? "",
    ...(action?.ui ? { ui: action.ui } : {})
  }
}

/** Every action this actor could start on this row now (input still to be given). */
export const available = (o: Ontology, store: Store, entity: string, id: string | undefined, actor: Actor, now: number) =>
  Object.entries(o.actions)
    .filter(([, a]) => a.entity === entity && !!a.creates === (id === undefined) && !a.internal)
    .filter(([, a]) => a.by.includes(actor.role))
    .map(([name]) => explain(o, store, { action: name, actor, target: id, now }))

// ---------------------------------------------------------------- timers

export interface Due {
  readonly timer: string
  readonly entity: string
  readonly id: string
  readonly at: number
}

export const dueTimers = (o: Ontology, store: Store, until: number): Array<Due> => {
  const view = viewOf(o, store)
  const due: Array<Due> = []
  for (const [name, t] of Object.entries(o.timers)) {
    for (const row of view.where(t.entity, (r: AnyRow) => r.state === t.state)) {
      const at = t.at(row, view)
      if (at <= until) due.push({ timer: name, entity: t.entity, id: (row as AnyRow).id, at })
    }
  }
  // Same instant: declared priority first (expiries before the events they would count in), then name and id.
  const prio = (t: string) => o.timers[t]?.priority ?? 0
  return due.sort((a, b) => a.at - b.at || prio(a.timer) - prio(b.timer) || a.timer.localeCompare(b.timer) || a.id.localeCompare(b.id))
}

export const nextDeadline = (o: Ontology, store: Store, after: number): number | undefined => {
  const view = viewOf(o, store)
  let best: number | undefined
  for (const t of Object.values(o.timers)) {
    for (const row of view.where(t.entity, (r: AnyRow) => r.state === t.state)) {
      const at = t.at(row, view)
      if (at > after && (best === undefined || at < best)) best = at
    }
  }
  return best
}

export interface TimerReport {
  readonly fired: ReadonlyArray<{ readonly timer: string; readonly id: string; readonly action: string; readonly at: number }>
  /** Timers that were due but no action could run: a hole in the spec. */
  readonly stuck: ReadonlyArray<{ readonly timer: string; readonly id: string; readonly violations: ReadonlyArray<Violation> }>
}

/**
 * Process at most 10,000 due occurrences per advance. Each loop iteration
 * processes one occurrence, even if every candidate action fails or it has
 * already fired. Candidate actions run their own ledger at the later of the
 * deadline and the current floor (initialized to `from` and raised on success).
 * A candidate that leaves the same occurrence due is discarded. If another
 * firing later recreates the same (timer, row, deadline), it is reported as
 * stuck without rerunning it or undoing prior firings. Stuck timer/row pairs
 * are skipped until the next advance. Remaining due work is reported at the limit.
 */
export const advance = (
  o: Ontology,
  store: Store,
  now: number,
  options: InterpreterOptions & { readonly from?: number } = {}
): { readonly store: Store; readonly report: TimerReport; readonly changes: ReadonlyArray<Change>; readonly outbox: ReadonlyArray<OutboxMessage> } => {
  let current = store
  const outbox: Array<OutboxMessage> = []
  const fired: Array<TimerReport["fired"][number]> = []
  const stuck: Array<TimerReport["stuck"][number]> = []
  const changes: Array<Change> = []
  const skip = new Set<string>()
  const done = new Set<string>()
  // Time never runs backwards, across advances (from) or within one (each firing raises the floor).
  let floor = options.from ?? Number.NEGATIVE_INFINITY
  for (let guard = 0; guard < 10_000; guard++) {
    const next = dueTimers(o, current, now).find((d) => !skip.has(`${d.timer}:${d.id}`))
    if (!next) break
    const key = `${next.timer}:${next.id}:${next.at}`
    if (done.has(key)) {
      stuck.push({ timer: next.timer, id: next.id, violations: [{ layer: "action", rule: BuiltInRule.timerProgress(next.timer), message: `Timer ${next.timer} was due again on ${next.id} at the same deadline after already firing in this advance` }] })
      skip.add(`${next.timer}:${next.id}`)
      continue
    }
    const timer = o.timers[next.timer]!
    const at = Math.max(next.at, floor)
    let ok = false
    const tried: Array<Violation> = []
    for (const action of timer.actions) {
      const outcome = execute(o, current, { action, actor: System, target: next.id, now: at }, options)
      if (outcome.ok) {
        // Progress check before anything is kept: the row must leave the trigger state or its deadline must move.
        const still = dueTimers(o, outcome.store, now).some((d) => d.timer === next.timer && d.id === next.id && d.at === next.at)
        if (still) {
          tried.push({ layer: "action", rule: BuiltInRule.timerProgress(next.timer), message: `Timer ${next.timer} ran ${action} on ${next.id} but the row is still due at the same moment; the action must leave the trigger state or move the deadline` })
          continue
        }
        current = outcome.store
        changes.push(...outcome.changes)
        outbox.push(...outcome.outbox)
        fired.push({ timer: next.timer, id: next.id, action, at })
        done.add(key)
        floor = Math.max(floor, at)
        ok = true
        break
      }
      tried.push(...outcome.violations)
    }
    if (!ok) {
      stuck.push({ timer: next.timer, id: next.id, violations: tried })
      skip.add(`${next.timer}:${next.id}`)
    }
  }
  // Never leave due work silently: anything still due after the processing limit is reported (Codex R3-M).
  for (const d of dueTimers(o, current, now)) {
    if (!skip.has(`${d.timer}:${d.id}`)) stuck.push({ timer: d.timer, id: d.id, violations: [{ layer: "action", rule: BuiltInRule.timerLimit(d.timer), message: `Timer ${d.timer} was still due on ${d.id} after the processing limit` }] })
  }
  return { store: current, report: { fired, stuck }, changes, outbox }
}
