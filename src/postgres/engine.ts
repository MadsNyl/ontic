// A delivery handler may fail with anything (its failures are recorded, not typed), so its errors are `unknown` here.
// @effect-diagnostics anyUnknownInErrorContext:off
/**
 * The engine: the ontology interpreter on top of Postgres, through Effect's
 * `SqlClient` only.
 *
 * Every action runs in one transaction under the application's advisory lock:
 *   load the world → run the interpreter (guards, effect, ledger) → write the
 *   change log back. Postgres then enforces layers 3–4 a second time through
 *   the generated constraints. Messages an action emits go to the outbox table
 *   in the same transaction, encoded with this version's service Schema.
 *
 * Time is either the wall clock (Effect's `Clock`; the default) or a virtual
 * clock stored in the database and moved by `advance` (tests and demos).
 * See `EngineOptions.clock` for the timer contract of each.
 */
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Queue, Schema, type Scope } from "effect"
import { SqlClient } from "effect/sql"
import type { Actor, AnyRow, Ontology } from "../define.ts"
import { MAX_TIME } from "../fields.ts"
import {
  advance,
  available,
  type Due,
  dueTimers,
  execute,
  type Explanation,
  explain,
  nextDeadline,
  type OutboxMessage,
  type Outcome,
  type TimerReport
} from "../interpreter.ts"
import type { SpecHistory } from "../migrate.ts"
import { buildSeed } from "../scenarios.ts"
import { tableName } from "../sql/ddl.ts"
import { type Names, names, type StorageConfig } from "../sql/names.ts"
import { type ActionError, classify } from "../run.ts"
import { snapshot as specSnapshot } from "../version.ts"
import { type Change, defaultIds, type Store } from "../world.ts"
import { describeError, formatPlan, loadWorld, saveSchedule, setMeta, startup, type UnstampedAdapter, writeRows } from "./migrator.ts"
import { Storage } from "./storage.ts"

export class EngineError extends Schema.TaggedError<EngineError>()("EngineError", {
  message: Schema.String
}) {}

export interface RunResult {
  readonly outcome: Outcome
  readonly now: number
  /** Wall clock: the timers that were due and fired first, in the same transaction. */
  readonly timers?: TimerReport
}

/** What `execute` returns when the action ran: the committed outcome, without the world. */
export interface EngineExecuted {
  /** Id of the row the action created or acted on. */
  readonly subject: string | undefined
  readonly changes: ReadonlyArray<Change>
  /** Actions run as part of this one, in order (including itself). */
  readonly ran: ReadonlyArray<string>
  /** The messages it emitted, stored in the outbox. */
  readonly outbox: ReadonlyArray<OutboxMessage>
  readonly now: number
  /** Wall clock: the timers that were due and fired first, in the same transaction. */
  readonly timers?: TimerReport
}

export interface ActionInput {
  readonly action: string
  readonly actor: Actor
  readonly target?: string | undefined
  readonly input?: Record<string, unknown> | undefined
}

export interface EngineShape {
  readonly ontology: Ontology
  readonly clock: "virtual" | "wall"
  /** The engine's current time: the stored clock (virtual), or the later of it and `Clock` (wall). Writes nothing. */
  readonly now: Effect.Effect<number, EngineError>
  /**
   * The persisted world at the engine's time, and the timers due by then
   * (`due`). A read: it fires nothing and writes nothing. Under the wall
   * clock, the next `run` or `tick` fires the due timers first.
   */
  readonly snapshot: Effect.Effect<{ readonly store: Store; readonly now: number; readonly due: ReadonlyArray<Due> }, EngineError>
  /**
   * Run one action in a transaction. Under the wall clock the timers due by
   * now fire first, in the same transaction (`RunResult.timers`); one that
   * cannot fire is reported as stuck, stays due and does not stop the action.
   * A refused action with nothing due writes nothing.
   */
  readonly run: (req: ActionInput) => Effect.Effect<RunResult, EngineError>
  /**
   * `run`, failing with the interpreter's typed errors as `Interpreter.execute`
   * does: `Refused` (role, state, input, guards), `LedgerViolation` or
   * `ActionCrashed`. Timers that fired first are committed either way, as
   * with `run` (inside a caller's transaction, the failure rolls them back
   * with it unless the caller recovers).
   */
  readonly execute: (req: ActionInput) => Effect.Effect<EngineExecuted, ActionError | EngineError>
  /** Whether the actor could run the action now, judged on the persisted world (a read: due timers do not fire). */
  readonly explain: (req: ActionInput) => Effect.Effect<Explanation, EngineError>
  /** The actions the actor could start on a row now, judged on the persisted world (a read). */
  readonly available: (entity: string, id: string | undefined, actor: Actor) => Effect.Effect<ReadonlyArray<Explanation>, EngineError>
  /**
   * Fire every timer due now (virtual: at the stored clock, retrying overdue
   * work; wall: by `Clock`). Writes nothing when nothing fires.
   */
  readonly tick: Effect.Effect<{ readonly now: number; readonly report: TimerReport }, EngineError>
  /**
   * The earliest pending deadline in the stored schedule (kept by every
   * commit), or undefined when nothing is pending. It may be in the past:
   * work that is overdue or stuck. No timer code runs.
   */
  readonly nextDeadline: Effect.Effect<number | undefined, EngineError>
  /**
   * Virtual clock only: move it to `to` (or the next deadline), firing
   * everything due on the way. Refused under the wall clock.
   */
  readonly advance: (to: number | "next" | { readonly by: number }) => Effect.Effect<{ readonly now: number; readonly report: TimerReport }, EngineError>
  /**
   * Empty the spec's tables and the outbox and load a seed. Refused unless
   * the engine was made with `allowReset`. The rows get the seed's times; the
   * virtual clock moves to the seed's `now`, the wall clock keeps its
   * high-water mark.
   */
  readonly reset: (seed: string) => Effect.Effect<Record<string, string>, EngineError>
  /** Outbox messages, oldest first, with their delivery state. */
  readonly outbox: Effect.Effect<ReadonlyArray<OutboxEntry>, EngineError>
}

export interface OutboxEntry extends OutboxMessage {
  readonly id: number
  readonly delivered: boolean
  readonly attempts: number
  /** Set aside after too many failed deliveries: no longer retried (a dead letter). */
  readonly dead: boolean
  readonly lastError?: string
  /** The spec version that wrote it (0: written before messages were stamped). Decode the payload with that version's Schema. */
  readonly specVersion: number
}

export interface EngineOptions {
  /**
   * Every snapshot and migration of the spec. A database written under an
   * older version is migrated at startup when a path exists; otherwise the
   * engine refuses to start. Without it only the current version is known.
   */
  readonly history?: SpecHistory
  /**
   * `wall` (default): time is Effect's `Clock`. Every transaction first fires
   * the timers due by then, so an overdue timer never loses to an action; a
   * timer no action reaches fires when something calls `tick` (run
   * `scheduler(engine)` in a fiber, or call `tick` on your own schedule).
   * The stored clock is a high-water mark: time never runs backwards.
   *
   * `virtual`: time is stored in the database and only moves with `advance`
   * (tests, demos, time travel). Timers fire on the way.
   */
  readonly clock?: "virtual" | "wall"
  /** Seed an empty database with this seed of the spec at startup. Without it a new database starts empty. */
  readonly seed?: string
  /** Allow `reset` (empty and reseed every table): a demo's or a test's operation. */
  readonly allowReset?: boolean
  /** Ids for new rows. Default `<entity>-<seq>`, from one sequence stored in the database. */
  readonly newId?: (entity: string, seq: number) => string
  /** The names Ontic uses in the database (prefix, lock key). Default: the `Storage` reference. */
  readonly storage?: StorageConfig
  /** Adopt data written before the database carried an Ontic version stamp. */
  readonly adopt?: UnstampedAdapter
  /**
   * Start even when the stored data breaks rules of the current version (it
   * is logged). Without it the engine refuses: data written outside the
   * engine, or by a spec that has since changed, is not served silently.
   */
  readonly allowBrokenData?: boolean
  /**
   * `apply` (default): at startup, create the schema of an empty database,
   * migrate data of an older version, or adopt unstamped data.
   * `check`: run no DDL. Start only on data already stamped with the current
   * version, and refuse an empty database, older data or unstamped data with
   * what to do. For an application whose database role can only read and
   * write rows, while its migration step runs an engine with `apply` as the
   * role that owns the schema.
   */
  readonly startup?: "apply" | "check"
}

export class Engine extends Context.Service<Engine, EngineShape>()("ontic/postgres/Engine") {}

// ---------------------------------------------------------------- delivery (not public: see unstable.ts)

/** A message as the delivery handler gets it: `id` is its idempotency key (delivery is at least once). */
export interface DeliveryMessage extends OutboxMessage {
  readonly id: number
  /** 1 on the first try. */
  readonly attempt: number
  /** The spec version that wrote it (0: before messages were stamped); decode with that version's Schema. */
  readonly specVersion: number
}

export interface FlushResult {
  readonly delivered: number
  readonly failed: number
  /** Still pending afterwards (not delivered, not dead, of a version this engine knows). */
  readonly remaining: number
}

export interface DeliveryOptions {
  /** Delivers one committed message; a failure (or throw, or defect) leaves it pending and it is retried with backoff. */
  readonly deliver: (message: DeliveryMessage) => Effect.Effect<void, unknown>
  /** Also look for pending messages this often (messages other processes wrote). Default 10 seconds. */
  readonly retryEvery?: Duration.Input
  /** How long a claim lasts unless renewed; renewed while delivering. Default 1 minute. */
  readonly claimLease?: Duration.Input
  /** A delivery taking longer fails (and is retried). Default 10 seconds. */
  readonly deliveryTimeout?: Duration.Input
  /** Failures after which a message is set aside as a dead letter. Default 10. */
  readonly maxAttempts?: number
}

export interface DeliveryControls {
  /** Try every pending message now, backoff ignored, and wait. Refused inside a transaction. */
  readonly flush: Effect.Effect<FlushResult, EngineError>
  /** Give a dead letter a new set of attempts. Anything else is refused. */
  readonly replay: (id: number) => Effect.Effect<void, EngineError>
}

// ---------------------------------------------------------------- the engine

/** The latest the stored clock may move to: a year inside the supported range (`MAX_TIME`), so timers due shortly after it can still be reached. */
const MAX_CLOCK = MAX_TIME - 366 * 86_400_000

/** @internal The engine with an optional delivery worker (the worker is unstable; see unstable.ts). */
export const makeEngineWith = (o: Ontology, options: EngineOptions, delivery?: DeliveryOptions) =>
  Effect.gen(function*() {
    const client = yield* SqlClient.SqlClient
    const n: Names = options.storage ? names(options.storage) : yield* Storage
    const clock = options.clock ?? "wall"
    const newId = options.newId ?? defaultIds
    const current = specSnapshot(o)
    const history: SpecHistory = options.history ?? { snapshots: [current], migrations: [] }
    const fail = (e: unknown) => (e instanceof EngineError ? e : new EngineError({ message: describeError(e) }))
    const scoped = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, client), Effect.provideService(Storage, n))
    // Schema-sensitive statements run unprepared (a migration elsewhere may change column types).
    const exec = (text: string, params?: ReadonlyArray<unknown>) => client.unsafe<Record<string, unknown>>(text, params).unprepared
    const meta = (key: string) => exec(`SELECT value FROM ${n.meta} WHERE key = $1`, [key]).pipe(Effect.map((rows) => rows[0]?.["value"] as string | undefined))

    // Rows come back in creation order; append-only rows written under an older version are upcast (migrator.ts).
    const load = scoped(loadWorld(current, history)).pipe(Effect.map(({ store, now }) => ({ store, now })))

    const persist = (changes: ReadonlyArray<Change>, store: Store, outbox: ReadonlyArray<OutboxMessage>, priorSeq?: number) =>
      Effect.gen(function*() {
        for (const m of outbox) {
          yield* exec(`INSERT INTO ${n.outbox} (service, payload, by_action, spec_version) VALUES ($1, $2, $3, $4)`, [m.service, JSON.stringify(m.payload), m.by ?? null, current.version])
        }
        // Collapse to the final version of each row, keeping creates before updates.
        const created = new Map<string, { entity: string; id: string }>()
        const updated = new Map<string, { entity: string; id: string }>()
        for (const c of changes) {
          const id = c.op === "create" ? c.row.id : c.id
          const key = `${c.entity}:${id}`
          if (c.op === "create") created.set(key, { entity: c.entity, id })
          else if (!created.has(key)) updated.set(key, { entity: c.entity, id })
        }
        const rowsBy = (keys: Iterable<{ entity: string; id: string }>) => {
          const out = new Map<string, Array<AnyRow>>()
          for (const { entity, id } of keys) out.set(entity, [...(out.get(entity) ?? []), store.tables.get(entity)!.get(id)!])
          return out
        }
        // Updates first: an action that ends one row and creates its replacement must not
        // trip an immediate partial unique index on the way (the interpreter checks the end state).
        for (const [entity, rows] of rowsBy(updated.values())) yield* scoped(writeRows(current, entity, [], rows))
        for (const [entity, rows] of rowsBy(created.values())) yield* scoped(writeRows(current, entity, rows, []))
        if (store.seq !== priorSeq) yield* scoped(setMeta("seq", String(store.seq)))
        if (changes.length) yield* scoped(saveSchedule(o, store))
      })

    // Every transaction checks, under the lock, that the database is still at the version this engine
    // runs: another process may have migrated it since startup, and writing v2 rows into v3 tables is never right.
    const inTx = <A>(f: Effect.Effect<A, unknown>): Effect.Effect<A, EngineError> =>
      client.withTransaction(Effect.gen(function*() {
        yield* exec(`SELECT pg_advisory_xact_lock(${n.lockKey})`)
        const stamp = yield* exec(`SELECT key, value FROM ${n.meta} WHERE key IN ('spec_version', 'spec_hash', 'lock_key')`)
        const version = stamp.find((r) => r["key"] === "spec_version")?.["value"]
        const hash = stamp.find((r) => r["key"] === "spec_hash")?.["value"]
        const lockKey = stamp.find((r) => r["key"] === "lock_key")?.["value"]
        if (lockKey !== undefined && lockKey !== String(n.lockKey)) {
          return yield* new EngineError({ message: `The database's ${n.prefix} storage is now locked with key ${String(lockKey)}; this engine uses ${n.lockKey}. Restart it with the same lockKey` })
        }
        if (version !== String(current.version) || hash !== current.hash) {
          return yield* new EngineError({
            message: `The database is now at v${String(version)} (hash ${String(hash)}); this engine runs ${o.name} v${current.version} (hash ${current.hash}). Restart it with the matching spec`
          })
        }
        return yield* f
      })).pipe(Effect.mapError(fail))

    // The wall clock never runs backwards relative to what the database has seen.
    const timeAt = (stored: number) => (clock === "wall" ? Effect.map(Clock.currentTimeMillis, (t) => Math.max(t, stored)) : Effect.succeed(stored))

    /** For a write under the wall clock: the world with what is due fired first (in memory; the caller persists it). */
    const present = Effect.gen(function*() {
      const { store, now: stored } = yield* load
      const now = yield* timeAt(stored)
      if (clock === "virtual") return { store, now, stored, fired: undefined, priorSeq: store.seq }
      const fired = advance(o, store, now, { newId, from: stored })
      return { store: fired.store, now, stored, fired, priorSeq: store.seq }
    })

    /** For a read: the persisted world at the engine's time, and the timers due by then (nothing fires). */
    const view = Effect.gen(function*() {
      const { store, now: stored } = yield* load
      const now = yield* timeAt(stored)
      return { store, now, due: dueTimers(o, store, now) }
    })

    const reseed = (seedName: string) =>
      Effect.gen(function*() {
        const seed = o.seeds[seedName]
        if (!seed) return yield* new EngineError({ message: `Unknown seed ${seedName}` })
        // Exactly the spec's tables, without CASCADE: Postgres refuses when a table outside them references one.
        yield* exec(`TRUNCATE ${[...Object.keys(o.entities).map(tableName), n.outbox].map((t) => `"${t}"`).join(", ")}`)
        const built = buildSeed(o, seed, newId)
        if (built.problems.length > 0) {
          return yield* new EngineError({ message: `Seed ${seedName} breaks the rules: ${built.problems.map((p) => p.message).join("; ")}` })
        }
        const changes: Array<Change> = []
        for (const [entity, rows] of built.store.tables) for (const row of rows.values()) changes.push({ op: "create", entity, row })
        yield* persist(changes, built.store, [])
        const stored = Number((yield* meta("now")) ?? 0)
        yield* scoped(setMeta("now", String(clock === "virtual" ? seed.now : Math.max(seed.now, stored))))
        yield* scoped(setMeta("seed", seedName))
        return built.names
      })

    // Startup (migrator.ts): in one transaction under the same lock as actions. An empty database gets
    // the schema (and the seed, if asked); data of the current version is checked against its rules;
    // data of an older, known version is migrated if the whole path is valid; anything else is refused.
    const started = yield* scoped(startup(o, {
      history,
      clock,
      newId,
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.adopt ? { adopt: options.adopt } : {}),
      ...(options.allowBrokenData ? { allowBrokenData: true } : {}),
      ...(options.startup ? { mode: options.startup } : {})
    })).pipe(Effect.mapError(fail))
    if (started.kind === "fresh") yield* Effect.logInfo(`Created the ${o.name} v${current.version} schema${started.seeded ? ` with seed ${options.seed}` : ""}`)
    if (started.kind === "current" && started.stamped) yield* Effect.logInfo(`Stamped unversioned data as ${o.name} v${current.version}`)
    if (started.kind === "migrated") yield* Effect.logInfo(formatPlan(started.plan))

    // ---- delivery (at least once): one worker fiber per engine, outside every transaction and the lock.
    // Commits only signal it, after the outermost commit (a rolled-back transaction signals nothing).
    // It claims one message at a time (FOR UPDATE SKIP LOCKED) with a token and a lease it renews while
    // delivering; acknowledgements and failures are written only under that token. It claims only
    // messages of spec versions it knows. A failing message backs off and is set aside after maxAttempts.
    const maxAttempts = delivery?.maxAttempts ?? 10
    const timeout = delivery?.deliveryTimeout ?? "10 seconds"
    const lease = Duration.toMillis(delivery?.claimLease ?? "1 minute")
    const pendingWhere = `delivered_at IS NULL AND dead_at IS NULL AND spec_version <= ${current.version}`

    type Request = { readonly ignoreBackoff: boolean; readonly done?: Deferred.Deferred<FlushResult, EngineError> }
    const requests = yield* Queue.unbounded<Request>()
    const wake = (ignoreBackoff: boolean) => Queue.offer(requests, { ignoreBackoff }).pipe(Effect.asVoid)
    // Registered inside the transaction; runs once the outermost one commits, and never if it rolls back.
    const afterCommit = delivery ? client.afterCommit(wake(false)) : Effect.void

    const run: EngineShape["run"] = (req) =>
      inTx(Effect.gen(function*() {
        const { store, now, stored, fired, priorSeq } = yield* present
        const outcome = execute(o, store, { ...req, now }, { newId })
        const changes = [...(fired?.changes ?? []), ...(outcome.ok ? outcome.changes : [])]
        const outbox = [...(fired?.outbox ?? []), ...(outcome.ok ? outcome.outbox : [])]
        // Nothing fired and the action was refused: nothing is written.
        if (changes.length || outbox.length) {
          yield* persist(changes, outcome.ok ? outcome.store : store, outbox, priorSeq)
          if (clock === "wall" && now !== stored) yield* scoped(setMeta("now", String(now)))
          yield* afterCommit
        }
        return { outcome, now, ...(fired ? { timers: fired.report } : {}) }
      }))

    const fireUntil = (target: (stored: number, store: Store) => number) =>
      inTx(Effect.gen(function*() {
        const { store, now: stored } = yield* load
        const to = target(stored, store)
        // The clock is stored as timestamptz: a whole millisecond inside the supported range, with a year of
        // room so timers due shortly after it can still be reached (MAX_TIME, see fields.ts).
        if (!Number.isSafeInteger(to) || to > MAX_CLOCK) {
          return yield* new EngineError({ message: `Cannot move the clock to ${String(to)}: use whole milliseconds within the calendar` })
        }
        const result = advance(o, store, to, { newId, from: stored })
        const wrote = result.changes.length > 0 || result.outbox.length > 0
        if (wrote) {
          yield* persist(result.changes, result.store, result.outbox, store.seq)
          yield* afterCommit
        }
        // The virtual clock moves when asked to; the wall clock's high-water mark only with what is written.
        if (to !== stored && (clock === "virtual" || wrote)) yield* scoped(setMeta("now", String(to)))
        return { now: to, report: result.report }
      }))

    const advanceTo: EngineShape["advance"] = (to) =>
      clock === "wall"
        ? Effect.fail(new EngineError({ message: "advance moves the virtual clock; this engine runs on the wall clock (use tick)" }))
        : (typeof to === "number" && !Number.isSafeInteger(to)) || (typeof to === "object" && !Number.isSafeInteger(to.by))
        ? Effect.fail(new EngineError({ message: `Cannot move the clock by ${JSON.stringify(to)}: use whole milliseconds` }))
        // Relative moves are resolved inside the locked transaction, so two "+1 h" requests add up.
        : fireUntil((now, store) =>
          to === "next" ? (dueTimers(o, store, now).length > 0 ? now : (nextDeadline(o, store, now) ?? now)) : typeof to === "number" ? Math.max(to, now) : now + Math.max(0, to.by)
        )

    const tick: EngineShape["tick"] = clock === "wall"
      ? Effect.flatMap(Clock.currentTimeMillis, (t) => fireUntil((stored) => Math.max(t, stored)))
      : fireUntil((stored) => stored)

    const outboxRows = exec(`SELECT id, service, payload::text AS payload, by_action, delivered_at, attempts, dead_at, last_error, spec_version FROM ${n.outbox} ORDER BY id`).pipe(
      // Read as text and parse once: drivers decode jsonb differently.
      Effect.map((rows) =>
        rows.map((row): OutboxEntry => ({
          id: Number(row["id"]),
          service: String(row["service"]),
          payload: JSON.parse(row["payload"] as string) as unknown,
          ...(row["by_action"] ? { by: String(row["by_action"]) } : {}),
          delivered: row["delivered_at"] !== null && row["delivered_at"] !== undefined,
          attempts: Number(row["attempts"] ?? 0),
          dead: row["dead_at"] !== null && row["dead_at"] !== undefined,
          ...(row["last_error"] ? { lastError: String(row["last_error"]) } : {}),
          specVersion: Number(row["spec_version"] ?? 0)
        }))
      )
    )

    const claimNext = (ignoreBackoff: boolean, after: number, top: number, token: string) =>
      exec(
        `UPDATE ${n.outbox} SET claimed_until = now() + ($3 || ' milliseconds')::interval, claim_token = $2, attempts = attempts + 1 WHERE id = (` +
          `SELECT id FROM ${n.outbox} WHERE ${pendingWhere} AND id > $1 AND id <= $4 AND (claimed_until IS NULL OR claimed_until < now())` +
          `${ignoreBackoff ? "" : " AND (next_attempt_at IS NULL OR next_attempt_at <= now())"} ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED` +
          `) RETURNING id, service, payload::text AS payload, by_action, attempts, spec_version`,
        [after, token, String(lease), top]
      ).pipe(Effect.map((rows) => rows[0]))
    const underClaim = (id: number, token: string, set: string, params: ReadonlyArray<unknown> = []) =>
      exec(`UPDATE ${n.outbox} SET ${set} WHERE id = $1 AND claim_token = $2 RETURNING id`, [id, token, ...params]).pipe(Effect.map((rows) => rows.length > 0))
    const renewing = <A, E>(id: number, token: string, self: Effect.Effect<A, E>) =>
      Effect.gen(function*() {
        const renew = underClaim(id, token, `claimed_until = now() + ($3 || ' milliseconds')::interval`, [String(lease)]).pipe(Effect.ignore)
        const renewer = yield* Effect.forkChild(Effect.forever(Effect.sleep(lease / 3).pipe(Effect.andThen(renew))))
        return yield* self.pipe(Effect.ensuring(Fiber.interrupt(renewer)))
      })

    // True when delivered (acknowledged or not), false when it failed.
    // Runs inside the claim's uninterruptible region (`restore` lets only the handler be interrupted).
    const deliverOne = (m: DeliveryMessage, token: string, restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) =>
      Effect.gen(function*() {
        // Built inside Effect.suspend: a handler that throws before returning its effect fails this delivery, like any defect.
        const attempt = Effect.suspend(() => delivery!.deliver(m)).pipe(Effect.timeout(timeout))
        const delivered = yield* Effect.exit(restore(renewing(m.id, token, attempt)))
        if (delivered._tag === "Success") {
          // Acknowledged at once, in its own commit, and only under this worker's claim.
          const acked = yield* Effect.exit(underClaim(m.id, token, `delivered_at = now(), claimed_until = NULL, claim_token = NULL, last_error = NULL`))
          if (acked._tag === "Failure") yield* Effect.logWarning(`Outbox message ${m.id} was delivered but not acknowledged; it may be delivered again (same id): ${describeError(Cause.squash(acked.cause))}`)
          else if (!acked.value) yield* Effect.logWarning(`Outbox message ${m.id} was delivered after its claim had passed to another worker; it may be delivered twice (same id)`)
          return true
        }
        if (Cause.hasInterruptsOnly(delivered.cause)) {
          // Stopped (the engine is shutting down): let another worker have it at once; the attempt counts.
          yield* underClaim(m.id, token, `claimed_until = NULL, claim_token = NULL`).pipe(Effect.ignore)
          return yield* Effect.interrupt
        }
        const error = describeError(Cause.squash(delivered.cause))
        const backoff = Math.min(1000 * 2 ** (m.attempt - 1), 3_600_000)
        const recorded = yield* underClaim(
          m.id,
          token,
          `claimed_until = NULL, claim_token = NULL, last_error = $3, next_attempt_at = now() + ($4 || ' milliseconds')::interval, dead_at = CASE WHEN attempts >= $5 THEN now() END`,
          [error.slice(0, 1000), String(backoff), maxAttempts]
        ).pipe(Effect.orElseSucceed(() => false))
        yield* Effect.logWarning(`Outbox message ${m.id} to ${m.service} was not delivered (attempt ${m.attempt} of ${maxAttempts})${recorded ? "" : " (its claim had passed to another worker: not recorded)"}: ${error}`)
        return false
      })

    const countPending = exec(`SELECT count(*) AS n FROM ${n.outbox} WHERE ${pendingWhere}`).pipe(Effect.map((rows) => Number(rows[0]?.["n"] ?? 0)))
    // Claim the next message and hand it to the handler in one uninterruptible region: a worker stopped
    // anywhere between the claim and the handler gives the claim back (deliverOne) instead of leaving it
    // to expire. Only the handler itself can be interrupted.
    const claimAndDeliver = (ignoreBackoff: boolean, after: number, top: number) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const token = crypto.randomUUID()
          const row = yield* claimNext(ignoreBackoff, after, top, token)
          if (!row) return undefined
          const m: DeliveryMessage = {
            id: Number(row["id"]),
            service: String(row["service"]),
            payload: JSON.parse(row["payload"] as string) as unknown,
            ...(row["by_action"] ? { by: String(row["by_action"]) } : {}),
            attempt: Number(row["attempts"]),
            specVersion: Number(row["spec_version"])
          }
          return { id: m.id, ok: yield* deliverOne(m, token, restore) }
        })
      )
    // Every eligible message once, in id order (a failed one is not retried in the same drain), up to the
    // highest id there was when the drain started: messages arriving meanwhile wait for the next one.
    const drain = (ignoreBackoff: boolean): Effect.Effect<FlushResult, EngineError> =>
      Effect.gen(function*() {
        let delivered = 0
        let failed = 0
        let after = 0
        const top = Number((yield* exec(`SELECT COALESCE(max(id), 0) AS top FROM ${n.outbox}`))[0]?.["top"] ?? 0)
        while (true) {
          const done = yield* claimAndDeliver(ignoreBackoff, after, top)
          if (!done) break
          after = done.id
          if (done.ok) delivered++
          else failed++
        }
        return { delivered, failed, remaining: yield* countPending }
      }).pipe(Effect.mapError(fail))
    // How long until a pending message becomes eligible (its backoff or another worker's claim ends).
    const nextEligible = exec(
      `SELECT EXTRACT(EPOCH FROM min(GREATEST(COALESCE(next_attempt_at, now()), COALESCE(claimed_until, now()))) - now()) * 1000 AS ms FROM ${n.outbox} WHERE ${pendingWhere}`
    ).pipe(Effect.map((rows) => (rows[0]?.["ms"] === null || rows[0]?.["ms"] === undefined ? undefined : Number(rows[0]["ms"]))))
    // Messages other processes write (another engine, `ontic migrate`) send this worker no signal: it looks every so often.
    const retryEvery = Duration.toMillis(delivery?.retryEvery ?? "10 seconds")

    // Requests the worker has taken and not yet answered; on shutdown they, and any still queued, fail.
    let taking: ReadonlyArray<Request> = []
    let stopped = false
    const stoppedError = () => new EngineError({ message: "the outbox worker has stopped (its engine's scope closed): nothing was flushed" })
    const settle = (rs: ReadonlyArray<Request>) => Effect.forEach(rs, (r) => (r.done ? Deferred.fail(r.done, stoppedError()) : Effect.void), { discard: true })
    const stop = Effect.gen(function*() {
      stopped = true
      yield* settle(taking)
      yield* settle(yield* Queue.clear(requests))
    })

    const worker = Effect.gen(function*() {
      while (true) {
        const due = yield* nextEligible.pipe(Effect.orElseSucceed(() => 1000))
        const wait = due === undefined ? retryEvery : Math.min(Math.max(due, 1000), retryEvery)
        const taken = yield* Queue.takeAll(requests).pipe(Effect.timeoutOption(wait))
        const batch: ReadonlyArray<Request> = Option.isSome(taken) ? taken.value : [{ ignoreBackoff: false }]
        taking = batch
        const result = yield* Effect.exit(drain(batch.some((r) => r.ignoreBackoff)))
        if (result._tag === "Failure" && !Cause.hasInterruptsOnly(result.cause)) yield* Effect.logWarning(`Outbox delivery: ${describeError(Cause.squash(result.cause))}`)
        for (const r of batch) {
          if (r.done) yield* Deferred.done(r.done, Exit.isSuccess(result) ? result : Exit.fail(new EngineError({ message: describeError(Cause.squash(result.cause)) })))
        }
        taking = []
        if (result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt
      }
    })

    const flush: DeliveryControls["flush"] = Effect.gen(function*() {
      if (Option.isSome(yield* Effect.serviceOption(client.transactionService))) {
        return yield* new EngineError({ message: "flush inside a transaction is refused: delivery runs only on committed messages, after the commit. Flush once the transaction has committed" })
      }
      if (!delivery) return { delivered: 0, failed: 0, remaining: yield* countPending.pipe(Effect.mapError(fail)) }
      const done = yield* Deferred.make<FlushResult, EngineError>()
      if (stopped) return yield* stoppedError()
      yield* Queue.offer(requests, { ignoreBackoff: true, done })
      // Stopped meanwhile (after the worker's last look at the queue): nobody will answer.
      if (stopped) yield* Deferred.fail(done, stoppedError())
      return yield* Deferred.await(done)
    })

    const replay: DeliveryControls["replay"] = (id) =>
      Effect.gen(function*() {
        const rows = yield* exec(
          `UPDATE ${n.outbox} SET dead_at = NULL, attempts = 0, next_attempt_at = NULL, last_error = NULL, claimed_until = NULL, claim_token = NULL WHERE id = $1 AND dead_at IS NOT NULL AND delivered_at IS NULL RETURNING id`,
          [id]
        ).pipe(Effect.mapError(fail))
        if (!rows.length) return yield* new EngineError({ message: `Outbox message ${id} is not a dead letter` })
        yield* afterCommit
      })

    // Whatever is pending (a migration's repairs and timers, `ontic migrate` run without a handler, a
    // delivery that failed before a restart) is tried at once, backoff or not.
    if (delivery) {
      yield* Effect.forkScoped(worker.pipe(Effect.ensuring(stop), Effect.updateContext((ctx: Context.Context<never>) => Context.omit(client.transactionService)(ctx))))
      yield* wake(true)
    }

    const engine = Engine.of({
      ontology: o,
      clock,
      now: inTx(Effect.flatMap(meta("now"), (v) => timeAt(Number(v ?? 0)))),
      snapshot: inTx(view),
      run,
      execute: (req) =>
        Effect.flatMap(run(req), ({ outcome, now, timers }) =>
          outcome.ok
            ? Effect.succeed({ subject: outcome.subject, changes: outcome.changes, ran: outcome.ran, outbox: outcome.outbox, now, ...(timers ? { timers } : {}) })
            : Effect.fail(classify(req.action, outcome.violations))
        ),
      explain: (req) => inTx(Effect.map(view, ({ store, now }) => explain(o, store, { ...req, now }))),
      available: (entity, id, actor) => inTx(Effect.map(view, ({ store, now }) => available(o, store, entity, id, actor, now))),
      tick,
      // From the stored schedule (kept by every commit): no timer code runs here.
      nextDeadline: inTx(Effect.map(exec(`SELECT min(due_at) AS at FROM ${n.timers}`), (rows) => (rows[0]?.["at"] === null || rows[0]?.["at"] === undefined ? undefined : Number(rows[0]["at"])))),
      advance: advanceTo,
      reset: (seed) =>
        options.allowReset
          ? inTx(reseed(seed))
          : Effect.fail(new EngineError({ message: "reset is disabled: make the engine with allowReset (a demo's or a test's operation)" })),
      outbox: inTx(outboxRows)
    })
    return { engine, delivery: { flush, replay } satisfies DeliveryControls }
  })

/** Make an engine (requires `SqlClient`; scoped). Starts up, or refuses to, before it returns. */
export const makeEngine = (o: Ontology, options: EngineOptions = {}): Effect.Effect<EngineShape, EngineError, SqlClient.SqlClient | Scope.Scope> =>
  Effect.map(makeEngineWith(o, options), (made) => made.engine)

export const engineLayer = (o: Ontology, options: EngineOptions = {}): Layer.Layer<Engine, EngineError, SqlClient.SqlClient> =>
  Layer.effect(Engine, makeEngine(o, options))

/**
 * The wall-clock scheduler: fire what is due (`tick`), then sleep until the
 * next deadline in the stored schedule, at most `maxWait` (default one
 * minute; other processes may add earlier deadlines), forever. When a tick
 * leaves work due that it could not fire (stuck timers), it is logged and
 * passed to `onTick`, and the scheduler backs off (one second, doubling up
 * to `maxWait`) instead of retrying at once. Errors are logged and retried
 * after `maxWait`. Fork it next to the engine:
 * `Effect.forkScoped(scheduler(engine))`. Refused for a virtual-clock engine
 * (its time moves with `advance`) and for a `maxWait` that is not a positive,
 * finite duration.
 */
export const scheduler = (
  engine: EngineShape,
  options: {
    readonly maxWait?: Duration.Input
    /** Called after every tick with what it fired and what is stuck. */
    readonly onTick?: (result: { readonly now: number; readonly report: TimerReport }) => Effect.Effect<void>
  } = {}
): Effect.Effect<never, EngineError> =>
  Effect.gen(function*() {
    if (engine.clock !== "wall") return yield* new EngineError({ message: "scheduler runs a wall-clock engine; a virtual clock moves only with advance" })
    // Not a duration at all is refused below, like a non-positive or infinite one.
    const maxWait = yield* Effect.try(() => Duration.toMillis(Duration.fromInputUnsafe(options.maxWait ?? "1 minute"))).pipe(Effect.orElseSucceed(() => Number.NaN))
    if (!Number.isFinite(maxWait) || maxWait <= 0) return yield* new EngineError({ message: `scheduler's maxWait must be a positive, finite duration (got ${String(options.maxWait)})` })
    let backoff = 1_000
    const once = Effect.gen(function*() {
      const result = yield* engine.tick
      if (result.report.stuck.length) {
        yield* Effect.logWarning(`Ontic scheduler: ${result.report.stuck.length} due timer(s) could not fire: ${result.report.stuck.map((s) => `${s.timer} on ${s.id}`).join(", ")}`)
      }
      if (options.onTick) yield* options.onTick(result)
      const next = yield* engine.nextDeadline
      const now = yield* Clock.currentTimeMillis
      if (next === undefined || next > now) {
        backoff = 1_000
        return next === undefined ? maxWait : Math.min(maxWait, next - now)
      }
      // Still due after the tick: nothing it can fire now. Wait, longer each time, rather than spin.
      const wait = Math.min(backoff, maxWait)
      backoff = Math.min(backoff * 2, maxWait)
      return wait
    }).pipe(Effect.catch((e: EngineError) => Effect.as(Effect.logWarning(`Ontic scheduler: ${e.message}`), maxWait)))
    return yield* Effect.forever(Effect.flatMap(once, (wait) => Effect.sleep(wait)))
  })
