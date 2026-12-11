/**
 * S1: the upgrade matrix (QA4, extended in QA5 F135). Random three-version
 * spec chains and random v1 worlds. Each step may:
 *
 *   rename a field (sometimes reusing the old name at once), drop one, add a
 *   required one with a backfill, convert a field's type (int ↔ text), map a
 *   state away, swap the mutable entity's name with another entity's (a third
 *   entity references it: an incoming foreign key), rename the append-only
 *   entity, add append-only fields backfilled from a reference (to an
 *   immutable field, and to a field renamed in this or a later step; from
 *   another append-only entity into fields earlier steps backfilled; and
 *   reading a field the same step backfills), add
 *   forward-only timers with priorities and a parameter (kept, re-parameterised
 *   or replaced), add an invariant (sometimes with a repair) or a unique
 *   constraint the data may break.
 *
 * Properties, per case:
 *   - when the direct v1 → v3 upgrade is allowed, the stepwise one is too and
 *     both leave the same world, stored rows, timer schedule, outbox (with
 *     version stamps), meta and migration records;
 *   - every refusal has a reason the generated chain explains (timers,
 *     invariants or repairs of v2 for a direct upgrade; a generated rule the
 *     data breaks, both ways); anything else fails the test;
 *   - every migrated database has the catalog of a fresh install of v3;
 *   - mixed cohorts: rows written by the v2 engine next to v1 rows, upgraded
 *     to v3, give the world that the same v2 world, materialised (every row
 *     written at v2), gives.
 *
 * Seeded. ONTIC_MATRIX_CASES sets the number of cases (default 60 on PGlite,
 * 30 on Postgres); ONTIC_MATRIX_DEBUG=<file> writes every refusal and a summary.
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { ddl, type ActionDef, buildSeed, type Constraint, entity, f, type Invariant, type Migration, migration, type Ontology, type Seed, snapshot, type Store, type TimerDef, makeEngine, writeWorld } from "./lib.ts"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { appendFileSync } from "node:fs"
import { catalogOf, DbLive, freshCatalogOf, historyOf, N, probeVersionedChecks, resetSchema } from "./support.ts"

const CASES = Number(process.env["ONTIC_MATRIX_CASES"] ?? (process.env["ONTIC_TEST_DATABASE_URL"] ? 30 : 60))
const debug = (line: string) => {
  if (process.env["ONTIC_MATRIX_DEBUG"]) appendFileSync(process.env["ONTIC_MATRIX_DEBUG"], `${line}\n`)
}

/** mulberry32 */
const prng = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

type Kind = "int" | "intOpt" | "text" | "textOpt"
interface Timer { readonly name: string; readonly state: string; readonly to: string; readonly priority: number }
interface Shape {
  readonly version: number
  /** The mutable entity's fields: `c` (policy rules read it), `serial` (never changes), `k` (converted), `a` (renamed), … */
  readonly item: Readonly<Record<string, Kind>>
  /** What `a` is called now (undefined once dropped). */
  readonly aName: string | undefined
  readonly states: ReadonlyArray<string>
  readonly itemName: string
  readonly otherName: string
  readonly log: Readonly<Record<string, Kind>>
  readonly logName: string
  /** A second append-only entity, referencing the log: its backfills follow into log rows. */
  readonly mark: Readonly<Record<string, Kind>>
  readonly timers: ReadonlyArray<Timer>
  readonly delay: number
  readonly invariant?: { readonly name: string; readonly limit: number }
  readonly unique?: string
}

const field = (k: Kind) => (k === "int" ? f.int() : k === "intOpt" ? f.int().opt() : k === "text" ? f.text() : f.text().opt())
// Text values are numeric strings, so a later int ↔ text conversion of `k` stays valid.
const value = (k: Kind) => (k === "int" || k === "intOpt" ? 1 : "1")
const required = (fields: Readonly<Record<string, Kind>>) => Object.fromEntries(Object.entries(fields).filter(([, k]) => k === "int" || k === "text").map(([n, k]) => [n, value(k)]))
const DAY = 86_400_000
const NOW = 10 * DAY

const specOf = (s: Shape, seed: Seed): Ontology => {
  const actions: Record<string, ActionDef> = {
    // The intermediate engine writes rows of its own (mixed cohorts).
    mkItem: { entity: s.itemName, creates: true, by: [], description: "", input: {}, guards: [], effect: ({ world }) => world.create(s.itemName, { ...required(s.item), c: 1, serial: 1000 + world.all(s.itemName).length }) },
    mkLog: { entity: s.logName, creates: true, by: [], description: "", input: {}, guards: [], effect: ({ world }) => world.create(s.logName, { ...required(s.log), item: (world.all(s.itemName)[0] as { id: string }).id, n: 9 }) }
  }
  const timers: Record<string, TimerDef> = {}
  for (const t of s.timers) {
    actions[`${t.name}Act`] = {
      entity: s.itemName, from: [t.state], to: t.to, by: [], internal: true, description: `${t.state} to ${t.to}`, input: {}, guards: [],
      emits: ["Note"], effect: ({ world, target }) => world.emit("Note", `${(target as { id: string }).id}:${t.state}>${t.to}`)
    }
    const delay = s.delay
    timers[t.name] = { entity: s.itemName, state: t.state, description: `${t.state} becomes ${t.to}`, priority: t.priority, uses: ["delay"], at: (r: { createdAt: number }) => r.createdAt + delay, actions: [`${t.name}Act`] }
  }
  const invariants: Array<Invariant> = []
  if (s.invariant) {
    const { name, limit } = s.invariant
    invariants.push({ name, description: `c below ${limit}`, over: s.itemName, holds: (r: { c: number }) => r.c < limit || `c is ${r.c}` })
    actions["shrink"] = { entity: s.itemName, by: [], internal: true, description: "", input: {}, guards: [], effect: ({ world, target }) => world.update(s.itemName, (target as { id: string }).id, { c: limit - 1 }) }
  }
  const constraints: Array<Constraint> = s.unique ? [{ kind: "unique", name: s.unique, entity: s.itemName, fields: ["c"], message: "c is taken" }] : []
  return {
    name: "Matrix", namespace: "urn:matrix:", version: s.version, glossary: {}, taxonomy: {}, roles: {},
    entities: {
      [s.itemName]: entity({ fields: Object.fromEntries(Object.entries(s.item).map(([n, k]) => [n, field(k)])), states: s.states as Array<string>, initial: s.states[0]! }),
      [s.otherName]: entity({ fields: { y: f.text() } }),
      Holder: entity({ fields: { to: f.ref(s.itemName) } }),
      Mark: entity({ appendOnly: true, fields: { log: f.ref(s.logName), ...Object.fromEntries(Object.entries(s.mark).map(([n, k]) => [n, field(k)])) }, states: ["A", "B"], initial: "A" }),
      [s.logName]: entity({ appendOnly: true, fields: { item: f.ref(s.itemName), ...Object.fromEntries(Object.entries(s.log).map(([n, k]) => [n, field(k)])) }, states: ["A", "B"], initial: "A" })
    },
    constraints, invariants, actions, timers, scenarios: [], seeds: { start: seed },
    services: { Note: Schema.String }, parameters: { delay: s.delay }
  }
}

interface Step {
  readonly next: Shape
  readonly m: Migration
  readonly repairs: boolean
}

/** The next version and the migration to it, from random choices that keep the migration complete. */
const evolve = (random: () => number, s: Shape, step: number): Step => {
  const version = s.version + 1
  const item: Record<string, Kind> = { ...s.item }
  const log: Record<string, Kind> = { ...s.log }
  const mark: Record<string, Kind> = { ...s.mark }
  const markBackfill: Record<string, (r: Record<string, unknown>, w: any) => unknown> = {}
  // Entity names: the mutable entity sometimes trades names with another (Holder's reference follows its rows).
  const swap = random() < 0.15
  const itemName = swap ? s.otherName : s.itemName
  const otherName = swap ? s.itemName : s.otherName
  const logName = random() < 0.15 ? `Log${step}` : s.logName
  const renameEntities: Record<string, string> = { ...(swap ? { [s.itemName]: s.otherName, [s.otherName]: s.itemName } : {}), ...(logName !== s.logName ? { [s.logName]: logName } : {}) }
  let states = [...s.states]
  const rename: Record<string, string> = {}
  const drop: Array<string> = []
  const backfill: Record<string, (r: Record<string, unknown>, w: any) => unknown> = {}
  const logBackfill: Record<string, (r: Record<string, unknown>, w: any) => unknown> = {}
  const mapStates: Record<string, string> = {}
  let aName = s.aName
  if (aName && random() < 0.5) {
    const to = `a${step}`
    rename[aName] = to
    item[to] = item[aName]!
    delete item[aName]
    // The old name is sometimes reused for a new field at once.
    if (random() < 0.3) item[aName] = "textOpt"
    aName = to
  }
  if (item["b"] === "textOpt" && !rename["b"] && random() < 0.2) {
    drop.push("b")
    delete item["b"]
  }
  if (random() < 0.4) {
    item[`d${step}`] = "int"
    backfill[`d${step}`] = (r) => (r["c"] as number) * 10 + step
  }
  if (random() < 0.25) {
    // A type conversion, with the backfill that converts.
    const toText = item["k"] === "int"
    item["k"] = toText ? "text" : "int"
    backfill["k"] = (r) => (toText ? String(r["k"]) : Number(r["k"]))
  }
  // Append-only fields from a reference: to the immutable serial, and to `a` under its name in this step.
  if (random() < 0.4) {
    log[`m${step}`] = "intOpt"
    logBackfill[`m${step}`] = (l, w) => w.follow(logName, l, ["item", "serial"])
  }
  if (aName && random() < 0.3) {
    const at = aName
    log[`h${step}`] = "intOpt"
    logBackfill[`h${step}`] = (l, w) => w.follow(logName, l, ["item", at])
  }
  if (random() < 0.25) {
    log[`r${step}`] = "int"
    logBackfill[`r${step}`] = (l) => (l["n"] as number) * 100 + step
    // A backfill of the same step reading it sees the row as the step found it (without it).
    if (random() < 0.3) {
      log[`q${step}`] = "int"
      logBackfill[`q${step}`] = (l) => (l[`r${step}`] as number | undefined) ?? -1
    }
  }
  // How many log rows there were (the rows that existed at this step, whatever is written later).
  if (random() < 0.2) {
    log[`k${step}`] = "intOpt"
    logBackfill[`k${step}`] = (_l, w) => w.all(logName).length
  }
  // Into another append-only row in the same step: Mark reads a log field this step fills, and sees it unfilled.
  const filledNow = Object.keys(logBackfill)
  if (filledNow.length && random() < 0.3) {
    const via = filledNow[Math.floor(random() * filledNow.length)]!
    mark[`y${step}`] = "intOpt"
    markBackfill[`y${step}`] = (mk, w) => w.follow("Mark", mk, ["log", via])
  }
  // Into another append-only row: a log field an earlier step backfilled, read through Mark.log.
  const earlier = Object.keys(s.log).filter((k) => /^[mrhq]\d$/.test(k))
  if (earlier.length && random() < 0.5) {
    const via = earlier[Math.floor(random() * earlier.length)]!
    mark[`x${step}`] = "intOpt"
    markBackfill[`x${step}`] = (mk, w) => w.follow("Mark", mk, ["log", via])
  }
  if (states.length > 2 && random() < 0.4) {
    const gone = states[1 + Math.floor(random() * (states.length - 1))]!
    const into = states.filter((x) => x !== gone)[Math.floor(random() * (states.length - 1))]!
    mapStates[gone] = into
    states = states.filter((x) => x !== gone)
  }
  // Timers only move forward through the states (no loops). Sometimes the previous version's timers are
  // kept as they are (borrowed by a direct upgrade), sometimes with only the delay parameter changed.
  const keep = s.timers.length > 0 && s.timers.every((t) => states.includes(t.state) && states.includes(t.to)) ? random() : 1
  const timers: Array<Timer> = keep < 0.6 ? [...s.timers] : []
  const howMany = keep < 0.6 ? 0 : Math.floor(random() * 3)
  for (let i = 0; i < howMany && states.length > 1; i++) {
    const from = Math.floor(random() * (states.length - 1))
    const to = from + 1 + Math.floor(random() * (states.length - 1 - from))
    timers.push({ name: `t${i}`, state: states[from]!, to: states[to]!, priority: Math.floor(random() * 3) - 1 })
  }
  const delay = keep < 0.4 ? s.delay : random() < 0.5 ? 0 : 365 * DAY
  // Rules the data may break: an invariant (half of them repaired), a unique constraint.
  const invariant = random() < 0.25 ? { name: `small${step}`, limit: 3 + Math.floor(random() * 8) } : random() < 0.5 ? s.invariant : undefined
  const repairs = invariant !== undefined && invariant !== s.invariant && random() < 0.5
  const unique = random() < 0.12 ? `uniqueC${step}` : random() < 0.5 ? s.unique : undefined
  const fields: Record<string, Record<string, unknown>> = {}
  if (Object.keys(backfill).length) fields[itemName] = backfill
  if (Object.keys(logBackfill).length) fields[logName] = logBackfill
  if (Object.keys(markBackfill).length) fields["Mark"] = markBackfill
  return {
    next: { version, item, aName, states, itemName, otherName, log, logName, mark, timers, delay, ...(invariant ? { invariant } : {}), ...(unique ? { unique } : {}) },
    m: migration({
      from: s.version, to: version, description: `step ${step}`,
      ...(Object.keys(renameEntities).length ? { renameEntities } : {}),
      ...(Object.keys(rename).length ? { rename: { [itemName]: rename } } : {}),
      ...(drop.length ? { drop: { [itemName]: drop } } : {}),
      ...(Object.keys(mapStates).length ? { mapStates: { [itemName]: mapStates } } : {}),
      ...(Object.keys(fields).length ? { backfill: fields as never } : {}),
      ...(repairs ? { repair: { [invariant!.name]: "shrink" } } : {})
    }),
    repairs
  }
}

/** The same world every time it is built (it is built once per install). */
const worldOf = (seed: number, s: Shape): Seed => ({
  description: "random",
  now: NOW,
  build: (w) => {
    const random = prng(seed)
    const items: Array<string> = []
    const count = 1 + Math.floor(random() * 4)
    for (let i = 0; i < count; i++) {
      const data: Record<string, unknown> = { c: Math.floor(random() * 10), serial: i, k: Math.floor(random() * 50) }
      if (random() < 0.5) data["a"] = Math.floor(random() * 100)
      if (random() < 0.5) data["b"] = `b${i}`
      items.push(w.create(s.itemName, data as never, { state: s.states[Math.floor(random() * s.states.length)]! }).id)
    }
    w.create(s.otherName, { y: "other" } as never)
    w.create("Holder", { to: items[0]! } as never)
    const logs: Array<string> = []
    const count2 = Math.floor(random() * 3)
    for (let i = 0; i < count2; i++) logs.push(w.create(s.logName, { item: items[Math.floor(random() * items.length)]!, n: i } as never).id)
    for (const l of logs) if (random() < 0.7) w.create("Mark", { log: l } as never)
    return {}
  }
})

const install = (o: Ontology, store?: Store, now = NOW) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* resetSchema
    for (const statement of ddl(o).statements) yield* sql.unsafe(statement)
    const world = store ?? buildSeed(o, o.seeds["start"]!).store
    yield* sql.withTransaction(writeWorld(snapshot(o), undefined, world))
    for (const [k, v] of [["now", String(now)], ["seq", String(world.seq)], ["spec_version", String(o.version)], ["spec_hash", snapshot(o).hash], ["lock_key", String(N.lockKey)]] as const) {
      yield* sql.unsafe(`INSERT INTO ontic_meta (key, value) VALUES ($1, $2)`, [k, v])
    }
  })

type Engine = Effect.Success<ReturnType<typeof makeEngine>>
const worldOfEngine = (engine: Engine) =>
  Effect.map(engine.snapshot, ({ store }) =>
    [...store.tables].sort(([a], [b]) => a.localeCompare(b)).map(([e, rows]) => [e, [...rows.values()].map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).sort()))).sort()])
  )

/** Everything an upgrade leaves: the world (as read by the engine), the stored rows, schedule, outbox and stamps. */
const outcome = (engine: Engine) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const outbox = (yield* sql.unsafe<{ service: string; payload: string; by_action: string; spec_version: number }>(`SELECT service, payload::text AS payload, by_action, spec_version FROM ontic_outbox`).unprepared)
      .map((r) => `${r.service}|${r.payload}|${r.by_action}|v${r.spec_version}`).sort()
    const meta = (yield* sql.unsafe<{ key: string; value: string }>(`SELECT key, value FROM ontic_meta`).unprepared)
      .filter((r) => r.key === "spec_version" || r.key === "spec_hash" || r.key === "seq" || r.key === "now" || r.key.startsWith("migration:"))
      .map((r) => `${r.key}=${r.value}`).sort()
    // The rows as stored, with the stamps the engine's view leaves out (spec_version on append-only rows).
    const rows: Array<string> = []
    const tables = yield* sql.unsafe<{ name: string }>(`SELECT tablename AS name FROM pg_tables WHERE schemaname = current_schema() AND tablename NOT LIKE 'ontic\\_%' ORDER BY 1`).unprepared
    for (const { name: table } of tables) {
      for (const r of yield* sql.unsafe<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY id`).unprepared) rows.push(`${table}:${r.row}`)
    }
    const timers = (yield* sql.unsafe<{ row: string }>(`SELECT row_to_json(t)::text AS row FROM ontic_timers t`).unprepared).map((r) => r.row).sort()
    return { world: yield* worldOfEngine(engine), rows, timers, outbox, meta, catalog: yield* catalogOf }
  })

/** Why a refusal is expected, from what the chain generated; undefined when nothing explains it. */
/**
 * Why a refusal is expected: the version and the rule (or timer, or repair) it
 * names must be one the generated chain has, and the data must break it as
 * stated (an invariant `c below limit` names values at or over the limit).
 * Undefined when nothing explains it.
 */
const explain = (message: string, direct: boolean, chain: { readonly e2: Step; readonly e3: Step }): string | undefined => {
  const v2 = chain.e2.next
  if (direct) {
    const timer = /Under v2 timers would already have fired/.test(message) ? v2.timers.find((t) => message.includes(`${t.name} on ${v2.itemName} `)) : undefined
    if (timer) return `v2 timer ${timer.name}`
    if (v2.invariant && message.includes(`v2 has invariants only its own code can check (${v2.invariant.name} over`)) return `v2 invariant ${v2.invariant.name} (stepwise)`
    if (chain.e2.repairs && message.includes("Migration v1→v2 repairs data with actions of v2")) return "v2 repair"
  }
  const at = /breaks \d+ rule\(s\) of v(\d)|leaves data v(\d) does not allow/.exec(message)
  if (!at) return undefined
  const version = Number(at[1] ?? at[2])
  const spec = version === 2 ? chain.e2.next : version === 3 ? chain.e3.next : undefined
  if (!spec) return undefined
  const values = [...message.matchAll(/c is (\d+)/g)].map((m) => Number(m[1]))
  if (spec.invariant && (message.includes(`invariant ${spec.invariant.name} `) || (values.length && values.every((c) => c >= spec.invariant!.limit)))) return `v${version} invariant ${spec.invariant.name}`
  if (spec.unique && message.includes("c is taken")) return `v${version} unique ${spec.unique}`
  return undefined
}

describe("S1: the upgrade matrix", () => {
  it.layer(DbLive, { timeout: 900_000 })((it) => {
    it.effect(`direct upgrades equal stepwise upgrades; refusals are explained; catalogs match fresh installs; mixed cohorts equal materialised ones (${CASES} seeded cases)`, () =>
      Effect.gen(function*() {
        const stats = { direct: 0, stepwiseOnly: 0, refusedBoth: 0, timerFirings: 0, swaps: 0, conversions: 0, repairs: 0, intoAppendOnly: 0, sameStep: 0, cohortCounts: 0, mixed: 0, mixedBothCohorts: 0, reasons: {} as Record<string, number> }
        const count = (reason: string) => (stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1)
        for (let n = 0; n < CASES; n++) {
          const random = prng(1000 + n)
          const v1: Shape = {
            version: 1,
            item: { c: "int", serial: "int", k: "int", a: "intOpt", b: "textOpt" },
            aName: "a",
            states: ["S0", "S1", "S2", "S3"].slice(0, 2 + Math.floor(random() * 3)),
            itemName: "Item",
            otherName: "Other",
            log: { n: "int" },
            logName: "Log",
            mark: {},
            timers: [],
            delay: 0
          }
          const seed = worldOf(Math.floor(random() * 2 ** 31), v1)
          const e2 = evolve(random, v1, 2)
          const e3 = evolve(random, e2.next, 3)
          const mixedWrites = random() < 0.5
          const specs = [v1, e2.next, e3.next].map((s) => specOf(s, seed))
          const h = historyOf(specs, [e2.m, e3.m])
          const start = (o: Ontology) => makeEngine(o, { clock: "virtual", seed: "start", history: h })
          const label = `case ${n}: ${JSON.stringify({ v2: e2.m, v3: e3.m, t2: e2.next.timers, t3: e3.next.timers, d: [e2.next.delay, e3.next.delay], inv: [e2.next.invariant, e3.next.invariant], unique: [e2.next.unique, e3.next.unique] })}`
          if ([e2, e3].some((e) => Object.keys(e.m.renameEntities ?? {}).includes(e.next.otherName))) stats.swaps++
          if ([e2, e3].some((e) => e.m.backfill?.[e.next.itemName]?.["k"])) stats.conversions++
          if (e2.repairs || e3.repairs) stats.repairs++
          if (e3.m.backfill?.["Mark"]) stats.intoAppendOnly++
          if ([e2, e3].some((e) => Object.keys(e.next.mark).some((k) => k.startsWith("y")) && e.m.backfill?.["Mark"])) stats.sameStep++
          if ([e2, e3].some((e) => Object.keys(e.next.log).some((k) => k === `k${e.next.version}`))) stats.cohortCounts++

          yield* install(specs[0]!)
          const one = yield* Effect.exit(start(specs[2]!))
          yield* install(specs[0]!)
          const two = yield* Effect.exit(start(specs[1]!).pipe(Effect.andThen(start(specs[2]!))))
          if (Exit.isSuccess(one)) {
            stats.direct++
            expect(Exit.isSuccess(two), `${label}\nstepwise failed where direct succeeded: ${Exit.isFailure(two) ? String(two.cause) : ""}`).toBe(true)
            const stepwise = yield* outcome(Exit.isSuccess(two) ? two.value : one.value)
            yield* install(specs[0]!)
            const direct = yield* outcome(yield* start(specs[2]!))
            expect(direct, label).toEqual(stepwise)
            expect(direct.catalog, `${label}\ncatalog parity`).toEqual(yield* freshCatalogOf(specs[2]!))
            expect(yield* probeVersionedChecks, `${label}\nversioned checks`).toEqual([])
            stats.timerFirings += direct.outbox.length
          } else {
            const reason = explain(String(one.cause), true, { e2, e3 })
            expect(reason, `${label}\nunexplained direct refusal: ${String(one.cause)}`).toBeDefined()
            count(`direct: ${reason}`)
            debug(`direct refused ${n} (${reason}): ${String(one.cause).slice(0, 300)}`)
            if (Exit.isSuccess(two)) {
              stats.stepwiseOnly++
              expect((yield* outcome(two.value)).catalog, `${label}\ncatalog parity`).toEqual(yield* freshCatalogOf(specs[2]!))
            } else {
              stats.refusedBoth++
              const why = explain(String(two.cause), false, { e2, e3 })
              expect(why, `${label}\nunexplained stepwise refusal: ${String(two.cause)}`).toBeDefined()
              count(`stepwise: ${why}`)
              debug(`stepwise refused ${n} (${why}): ${String(two.cause).slice(0, 300)}`)
            }
          }

          // Mixed cohorts: the v2 engine writes rows next to the v1 rows; upgrading that to v3 gives the
          // world the same v2 world gives when every row is written at v2.
          if (mixedWrites) {
            yield* install(specs[0]!)
            const v1Logs = buildSeed(specs[0]!, seed).store.tables.get("Log")?.size ?? 0
            const atTwo = yield* Effect.exit(start(specs[1]!))
            if (Exit.isSuccess(atTwo)) {
              // Append-only rows never change: as read before the v2 engine writes, so after.
              const appendOnlyRows = (st: Store) => new Map([e2.next.logName, "Mark"].flatMap((e) => [...(st.tables.get(e)?.values() ?? [])].map((r) => [r.id, JSON.stringify(r)] as const)))
              const before = appendOnlyRows((yield* atTwo.value.snapshot).store)
              const wrote: Array<string> = []
              for (const action of ["mkItem", "mkLog", "mkItem"]) {
                const r = yield* Effect.exit(atTwo.value.run({ action, actor: { role: "System" } }))
                if (Exit.isSuccess(r) && r.value.outcome.ok) wrote.push(action)
              }
              const { store, now } = yield* atTwo.value.snapshot
              const after = appendOnlyRows(store)
              for (const [id, row] of before) expect(after.get(id), `${label}\n${id} changed when other rows were written`).toBe(row)
              const mixed = yield* Effect.exit(start(specs[2]!))
              yield* install(specs[1]!, store, now)
              const materialised = yield* Effect.exit(start(specs[2]!))
              expect(Exit.isSuccess(mixed), `${label}\nmixed: ${Exit.isFailure(mixed) ? String(mixed.cause) : ""}\nmaterialised: ${Exit.isFailure(materialised) ? String(materialised.cause) : ""}`).toBe(Exit.isSuccess(materialised))
              if (Exit.isFailure(mixed) && Exit.isFailure(materialised)) {
                // Both refused, for the same, explained reason.
                const why = explain(String(mixed.cause), false, { e2, e3 })
                expect(why, `${label}\nunexplained mixed refusal: ${String(mixed.cause)}`).toBeDefined()
                expect(explain(String(materialised.cause), false, { e2, e3 }), `${label}\nmixed and materialised refused differently`).toBe(why)
              }
              if (Exit.isSuccess(mixed) && Exit.isSuccess(materialised)) {
                stats.mixed++
                // Both cohorts are there: v1 log rows from the seed, a v2 log row the v2 engine wrote.
                if (v1Logs > 0 && wrote.includes("mkLog")) stats.mixedBothCohorts++
                const fromMaterialised = yield* worldOfEngine(materialised.value)
                // Re-run the mixed path (the materialised install replaced its database).
                yield* install(specs[0]!)
                const again = yield* start(specs[1]!)
                for (const action of ["mkItem", "mkLog", "mkItem"]) yield* Effect.exit(again.run({ action, actor: { role: "System" } }))
                const fromMixed = yield* worldOfEngine(yield* start(specs[2]!))
                expect(fromMixed, `${label}\nmixed cohorts`).toEqual(fromMaterialised)
                expect(yield* catalogOf, `${label}\ncatalog parity (mixed)`).toEqual(yield* freshCatalogOf(specs[2]!))
                expect(yield* probeVersionedChecks, `${label}\nversioned checks (mixed)`).toEqual([])
              }
            }
          }
        }
        // The matrix is only worth something if every path is exercised.
        expect(stats.direct).toBeGreaterThan(CASES / 5)
        expect(stats.timerFirings).toBeGreaterThan(0)
        expect(stats.mixed).toBeGreaterThan(0)
        expect(stats.mixedBothCohorts).toBeGreaterThan(0)
        debug(`upgrade matrix: ${CASES} cases: ${JSON.stringify(stats)}`)
      }), 900_000)
  })
})
