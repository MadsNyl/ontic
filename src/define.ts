/**
 * The ontology DSL. One spec is written in six layers, each adding to the one
 * below it (the "semantic ladder"):
 *
 *   1. Glossary     – terms, definitions, labels, synonyms
 *   2. Taxonomy     – broader / narrower terms (SKOS)
 *   3. Relations    – entities, attributes and typed references (RDFS domain/range)
 *   4. Constraints  – functional, unique, disjoint, no-overlap, oneOf (OWL-style)
 *   5. Invariants   – rules over the whole world, checked at the ledger (SHACL-style)
 *   6. Behaviour    – state machines, actions with guards and effects, timers
 *
 * Plus scenarios: concrete stories that must play out as written.
 *
 * Everything here is data plus small pure functions, so the same spec can be
 * linted, model checked, interpreted by the server, rendered by the UIs and
 * exported to SKOS / SHACL. Fields are Effect Schemas (fields.ts); guards and
 * invariants are pure synchronous predicates; running them is an Effect (run.ts).
 */
import type { Brand, Schema } from "effect"
import type { Field, FieldType, Id, Time } from "./fields.ts"
import type { Refusal, RefusalClass } from "./refusals.ts"

// ---------------------------------------------------------------- Layer 1

export type TermKind = "entity" | "role" | "state" | "action" | "concept" | "attribute"

export interface Term {
  readonly kind: TermKind
  readonly definition: string
  /** Labels by language tag; `en` is the preferred label in SKOS (the term's name when absent). */
  readonly labels?: Readonly<Record<string, string>>
  readonly synonyms?: ReadonlyArray<string>
  /** A term from a standard vocabulary this maps to, e.g. `schema:Reservation`. */
  readonly vocab?: string
}

export type Glossary = Readonly<Record<string, Term>>

// ---------------------------------------------------------------- Layer 2

/** narrower term -> broader term (skos:broader). Roots map to themselves' category. */
export type Taxonomy = Readonly<Record<string, string>>

// ---------------------------------------------------------------- Layer 3

export interface EntityDef<
  Fields extends Readonly<Record<string, Field<any, any>>> = Readonly<Record<string, Field<any, any>>>,
  States extends ReadonlyArray<string> = ReadonlyArray<string>
> {
  readonly fields: Fields
  /** Lifecycle states (owl:oneOf). Empty for entities without a lifecycle. */
  readonly states: States
  readonly initial?: States[number]
  /** States with no way out. Used by the deadlock check. */
  readonly final?: ReadonlyArray<States[number]>
  /** Field used as the human-readable name in UIs and agent answers. */
  readonly title?: string
  /** Rows are never changed after creation (a ledger). */
  readonly appendOnly?: boolean
}

export const entity = <
  const Fields extends Readonly<Record<string, Field<any, any>>>,
  const States extends ReadonlyArray<string> = readonly []
>(def: {
  readonly fields: Fields
  readonly states?: States
  readonly initial?: States[number]
  readonly final?: ReadonlyArray<States[number]>
  readonly title?: keyof Fields & string
  readonly appendOnly?: boolean
}): EntityDef<Fields, States> => ({ ...def, states: (def.states ?? []) as unknown as States })

export type Entities = Readonly<Record<string, EntityDef>>

type FieldsRow<F extends Readonly<Record<string, Field<any, any>>>> = {
  readonly [K in keyof F]: FieldType<F[K]>
}

/** A row as read from the world: ids, times and money are branded (decoded side of the row Schema). */
export type RowOf<E extends EntityDef, Name extends string = string> = {
  readonly id: Id<Name>
  readonly createdAt: Time
  readonly state: E["states"] extends readonly [] ? "" : E["states"][number]
  readonly stateEnteredAt: Time
} & FieldsRow<E["fields"]>

export type RowsOf<Es extends Entities> = { readonly [K in keyof Es]: RowOf<Es[K], K & string> }

/** The encoded side of a value: what writes accept (the ledger decodes and checks it). */
export type Plain<T> = T extends Brand.Brand<any> ? (T extends string ? string : T extends number ? number : T) : T

export interface AnyRow {
  readonly id: string
  readonly createdAt: number
  readonly state: string
  readonly stateEnteredAt: number
  readonly [field: string]: unknown
}

// ---------------------------------------------------------------- Layer 4

/** A path of reference fields, e.g. ["member", "person"] from Booking. */
export type Path = ReadonlyArray<string>

export type Constraint =
  | {
    readonly kind: "unique"
    readonly name: string
    readonly entity: string
    readonly fields: ReadonlyArray<string>
    /** Only rows in these states take part (partial unique index). */
    readonly whenStates?: ReadonlyArray<string>
    readonly message: string
  }
  | {
    readonly kind: "noOverlap"
    readonly name: string
    readonly entity: string
    /** Rows sharing this key may not overlap in time. Path from the entity. */
    readonly key: Path
    readonly start: string
    readonly end: string
    readonly whenStates?: ReadonlyArray<string>
    readonly message: string
  }
  | {
    readonly kind: "disjoint"
    readonly name: string
    readonly entity: string
    /** owl:disjointWith on individuals: the two paths never reach the same thing. */
    readonly left: Path
    readonly right: Path
    readonly whenStates?: ReadonlyArray<string>
    readonly message: string
  }
  | {
    readonly kind: "ordered"
    readonly name: string
    readonly entity: string
    readonly before: string
    readonly after: string
    readonly message: string
  }

// ---------------------------------------------------------------- Layer 5

export interface Invariant<R = any> {
  readonly name: string
  readonly description: string
  /** The entity whose rows the rule is stated over. */
  readonly over: string
  readonly whenStates?: ReadonlyArray<string>
  /** Return true when the row is fine, or a message saying what is wrong. */
  readonly holds: (row: any, world: WorldView<R>) => true | string
  /**
   * Raise when what `holds` checks changes (its code is not part of the spec
   * hash; `ontic lint` fails when the code changed and the revision did not).
   */
  readonly revision?: number
  /** The spec parameters the rule reads, so changing one is reported as changing the rule. */
  readonly uses?: ReadonlyArray<string>
}

// ---------------------------------------------------------------- Layer 6

export interface Actor {
  readonly role: string
  /** Id of the row that identifies the actor (Member, Staff, Instructor), if any. */
  readonly id?: string
}

export const System: Actor = { role: "System" }

export interface RoleDef {
  readonly description: string
  /** The entity whose rows identify an actor in this role. */
  readonly identity?: string
  /** Extra condition on the identity row, e.g. staff.role === "FrontDesk". */
  readonly where?: (row: any) => boolean
}

export interface WorldView<R = any> {
  readonly get: <K extends keyof R & string>(entity: K, id: string | undefined) => R[K] | undefined
  readonly must: <K extends keyof R & string>(entity: K, id: string) => R[K]
  readonly all: <K extends keyof R & string>(entity: K) => ReadonlyArray<R[K]>
  readonly where: <K extends keyof R & string>(entity: K, pred: (row: R[K]) => boolean) => ReadonlyArray<R[K]>
  readonly follow: (entity: string, row: AnyRow, path: Path) => unknown
}

export type CreateData<Row> =
  & { readonly [K in keyof Row as K extends "id" | "createdAt" | "state" | "stateEnteredAt" ? never : undefined extends Row[K] ? never : K]: Plain<Row[K]> }
  & { readonly [K in keyof Row as K extends "id" | "createdAt" | "state" | "stateEnteredAt" ? never : undefined extends Row[K] ? K : never]?: Plain<Row[K]> }

export type UpdateData<Row> = { readonly [K in keyof Row as K extends "id" ? never : K]?: Plain<Row[K]> }

export interface World<R = any> extends WorldView<R> {
  readonly create: <K extends keyof R & string>(
    entity: K,
    data: CreateData<R[K]>,
    options?: { readonly state?: string }
  ) => R[K]
  readonly update: <K extends keyof R & string>(entity: K, id: string, patch: UpdateData<R[K]>) => void
  /** Run another action as part of this one (cascades). Guards still apply. */
  readonly run: (action: string, args: { readonly target?: string; readonly input?: Record<string, unknown> }) => void
  /**
   * Ask a declared service (e.g. a notifier) to do something once this action
   * commits. The message goes to the outbox; nothing outside the world happens
   * inside the action. The action must declare the service in `emits`.
   */
  readonly emit: (service: string, payload: unknown) => void
}

export interface ActionContext<R, Target, Input> {
  readonly world: World<R>
  /** The row acted on, after the action's own transition to `to`. */
  readonly target: Target
  /** The same row as the guards saw it, before the transition. */
  readonly before: Target
  readonly input: Input
  readonly actor: Actor
  readonly now: number
}

export interface Guard<R = any, Target = any, Input = any> {
  readonly name: string
  /** Guards that read `input` cannot be evaluated before the user fills the form. */
  readonly usesInput?: boolean
  /**
   * True when the action may go ahead. Otherwise a sentence (the original form)
   * or a typed refusal declared in `fails`, e.g. `new SeatTaken({ session })`.
   */
  readonly check: (ctx: Omit<ActionContext<R, Target, Input>, "world" | "before"> & { readonly world: WorldView<R> }) => true | string | Refusal
  /** The typed refusals this guard may return (they become typed API errors). */
  readonly fails?: ReadonlyArray<RefusalClass<any, any>>
}

/** Where a host shows an action (e.g. "web", "native", "agent"); free-form for hosts to agree on. */
export type Surface = string

/**
 * Presentation hints a host may use (Ontic itself only checks that labels are
 * unique per entity and returns them from `describe` and `explain`).
 */
export interface UiBinding {
  /** Accessible name of the control. Tests and agents can find it by this. */
  readonly label: string
  readonly surfaces?: ReadonlyArray<Surface>
  readonly tone?: "primary" | "danger" | "neutral"
  readonly confirm?: string
}

export interface ActionDef<R = any, Target = any, Input = any> {
  readonly entity: string
  /** Creates a new row of `entity` instead of acting on an existing one. */
  readonly creates?: boolean
  readonly from?: ReadonlyArray<string>
  readonly to?: string
  readonly by: ReadonlyArray<string>
  readonly description: string
  readonly input: Readonly<Record<string, Field<any, any>>>
  readonly guards: ReadonlyArray<Guard<R, Target, Input>>
  readonly effect?: (ctx: ActionContext<R, Target, Input>) => AnyRow | void
  /**
   * State destinations the effect may write on existing rows, by entity.
   * An action’s `to` already permits that destination on its own target. Enforced at runtime; the lint uses it for reachability.
   */
  readonly writes?: Readonly<Record<string, ReadonlyArray<string>>>
  /** Services the effect may `emit` to (delivered after commit). */
  readonly emits?: ReadonlyArray<string>
  readonly ui?: UiBinding
  /** Only the system, timers and cascades may run it. */
  readonly internal?: boolean
}

export interface TimerDef<R = any> {
  readonly entity: string
  readonly state: string
  readonly description: string
  /** When the timer fires, in epoch ms, for a row that is in `state`. */
  readonly at: (row: any, world: WorldView<R>) => number
  /** Tried in order; the first whose guards pass is run as System. */
  readonly actions: ReadonlyArray<string>
  /**
   * Order among timers due at the same instant (lower first, default 0).
   * Expiries should run before the events they would otherwise count in.
   */
  readonly priority?: number
  /** Raise when what `at` computes changes (see Invariant.revision). */
  readonly revision?: number
  /** The spec parameters `at` reads. */
  readonly uses?: ReadonlyArray<string>
}

// ---------------------------------------------------------------- Scenarios

export interface ScenarioStep {
  /** An action name, or "tick" to only let time pass (by `after`). */
  readonly action: string
  readonly as?: Actor
  /** "@name" for a saved row, or a function that finds the row. */
  readonly target?: string | ((world: WorldView, ids: Record<string, string>) => string | undefined)
  readonly input?: Record<string, unknown>
  /** Advance the clock before this step (ms). Timers fire on the way. */
  readonly after?: number
  readonly expect?: "ok" | { readonly rejectedBy: string }
  /** Save the id of the row the step created under this name. */
  readonly save?: string
}

export interface Scenario {
  readonly name: string
  readonly description: string
  readonly seed: string
  readonly steps: ReadonlyArray<ScenarioStep>
  readonly then?: ReadonlyArray<{ readonly name: string; readonly holds: (world: WorldView, ids: Record<string, string>) => boolean }>
  /** Which invariants or rules this scenario exercises (coverage). */
  readonly covers: ReadonlyArray<string>
}

export interface Seed {
  readonly description: string
  readonly now: number
  /** Build the starting world; return names for the rows scenarios refer to as "@name". */
  readonly build: (world: World) => Record<string, string>
  /** Candidate inputs the model checker tries for actions whose inputs it cannot enumerate. */
  readonly inputs?: Readonly<Record<string, (world: WorldView, now: number) => ReadonlyArray<Record<string, unknown>>>>
}

// ---------------------------------------------------------------- The ontology

export interface Ontology<Es extends Entities = Entities> {
  readonly name: string
  readonly namespace: string
  /**
   * The spec version. Bump it when layers 3–5 or the timers change; the
   * database remembers which version wrote it (see `ontic/migrations`).
   */
  readonly version?: number
  readonly glossary: Glossary
  readonly taxonomy: Taxonomy
  readonly entities: Es
  readonly roles: Readonly<Record<string, RoleDef>>
  readonly constraints: ReadonlyArray<Constraint>
  readonly invariants: ReadonlyArray<Invariant<any>>
  readonly actions: Readonly<Record<string, ActionDef<any>>>
  readonly timers: Readonly<Record<string, TimerDef<any>>>
  readonly seeds: Readonly<Record<string, Seed>>
  readonly scenarios: ReadonlyArray<Scenario>
  /**
   * Offsets before a timer deadline where behaviour changes (e.g. a check-in
   * window opening 30 minutes before start). The model checker and test
   * generator also stop the clock at these moments, not only at deadlines.
   */
  readonly timeProbes?: ReadonlyArray<number>
  /**
   * Services actions may emit to, with the Schema of their messages. Effects
   * only write outbox messages; the host delivers them after commit.
   */
  readonly services?: Readonly<Record<string, Schema.Top>>
  /**
   * Named policy values rules and timers depend on (an offer window, a hold
   * time). They are data, so they are part of the spec's version and hash.
   */
  readonly parameters?: Readonly<Record<string, number | string | boolean>>
  /**
   * The helper functions and constants rules and timers call (e.g. a queries
   * module). Not part of the hash; their source is part of the code
   * fingerprints, so changing a helper a rule calls needs a new revision.
   */
  readonly helpers?: Readonly<Record<string, unknown>>
  /**
   * Bounds for the model checker and test generator, declared rather than
   * assumed. Not part of the spec's hash (they change what is searched, not
   * what is allowed).
   */
  readonly explore?: ExploreBounds
  /**
   * Rules (constraints and invariants) no scenario covers on purpose, each
   * with the reason: a rule only setup data could break, which no action can.
   * The lint accepts them instead of warning, needs a reason, and says when a
   * scenario covers one after all. Not part of the spec's hash.
   */
  readonly uncovered?: Readonly<Record<string, string>>
}

export interface ExploreBounds {
  /**
   * Roles that act for themselves through an input: `{ Member: "member" }`
   * tries an actor of role Member only with `member` set to the actor's own
   * id. Only sound when a guard refuses the other moves anyway; without it
   * every value is tried.
   */
  readonly selfInputs?: Readonly<Record<string, string>>
}

/**
 * Typed builders for layers 5 and 6, bound to the entities of layer 3 so that
 * guards, effects and invariants see real row types.
 */
export const builders = <Es extends Entities>() => {
  type R = RowsOf<Es>
  type InputOf<I extends Readonly<Record<string, Field<any, any>>>> = { readonly [K in keyof I]: FieldType<I[K]> }
  return {
    invariant: <K extends keyof Es & string>(def: {
      readonly name: string
      readonly description: string
      readonly over: K
      readonly whenStates?: ReadonlyArray<Es[K]["states"][number]>
      readonly holds: (row: R[K], world: WorldView<R>) => true | string
      readonly revision?: number
      readonly uses?: ReadonlyArray<string>
    }): Invariant<R> => def,

    action: <
      K extends keyof Es & string,
      const I extends Readonly<Record<string, Field<any, any>>> = {},
      const C extends boolean = false
    >(def: {
      readonly entity: K
      readonly creates?: C
      readonly from?: ReadonlyArray<Es[K]["states"][number]>
      readonly to?: Es[K]["states"][number]
      readonly by: ReadonlyArray<string>
      readonly description: string
      readonly input?: I
      readonly guards?: ReadonlyArray<Guard<R, C extends true ? undefined : R[K], InputOf<I>>>
      readonly effect?: (ctx: ActionContext<R, C extends true ? undefined : R[K], InputOf<I>>) => AnyRow | void
      readonly writes?: { readonly [E in keyof Es & string]?: ReadonlyArray<Es[E]["states"][number]> }
      readonly emits?: ReadonlyArray<string>
      readonly ui?: UiBinding
      readonly internal?: boolean
    }): ActionDef<R> => ({ ...def, input: def.input ?? {}, guards: def.guards ?? [] }) as ActionDef<R>,

    guard: <Target = any, Input = any>(
      name: string,
      check: Guard<R, Target, Input>["check"],
      options: { readonly usesInput?: boolean; readonly fails?: ReadonlyArray<RefusalClass<any, any>> } = {}
    ): Guard<R, Target, Input> => ({ name, check, ...options }),

    timer: <K extends keyof Es & string>(def: {
      readonly entity: K
      readonly state: Es[K]["states"][number]
      readonly description: string
      readonly at: (row: R[K], world: WorldView<R>) => number
      readonly actions: ReadonlyArray<string>
      readonly priority?: number
      readonly revision?: number
      readonly uses?: ReadonlyArray<string>
    }): TimerDef<R> => def
  }
}

export const defineOntology = <const Es extends Entities>(o: Ontology<Es>): Ontology<Es> => o

// ---------------------------------------------------------------- helpers

export const minutes = (n: number) => n * 60_000
export const hours = (n: number) => n * 3_600_000
export const days = (n: number) => n * 86_400_000
