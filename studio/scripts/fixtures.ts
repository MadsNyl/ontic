/**
 * Writes the JSON the studio reads: `describe(spec)` plus what the studio
 * draws that describe does not say (under `studio`):
 *
 * - `reads`: the entities each invariant and guard reads, found in its code
 *   and the code of the helpers it calls (string literals that name an entity);
 * - `effects`: the entities each action's effect creates or updates, and the
 *   actions it runs as cascades;
 * - `traces`: every scenario played step by step, with the rows each step
 *   created or moved and the rule that refused it.
 *
 * No fixture is committed: each is generated here, the library example from
 * this repository and other specs from local checkouts (gitignored).
 *
 * Run from studio/ after `pnpm build` at the repository root:
 *
 *   node scripts/fixtures.ts                      # library, and Snaddr/Rally if checked out
 *   SNADDR=… RALLY=… node scripts/fixtures.ts     # other checkouts
 *
 * A spec is played by the engine it was written against (Snaddr's own copy of
 * ontic, Rally's @rally/ontology), so a fixture shows what that spec does.
 */
import { existsSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../..")
const out = (name: string) => join(here, "../fixtures", `${name}.json`)
const snaddrDir = process.env["SNADDR"] ?? resolve(root, "../snaddr")
const rallyDir = process.env["RALLY"] ?? resolve(root, "../rally")

type Any = any

/** What the studio needs from an engine: Ontic's own, or a copy a spec was written against. */
interface Engine {
  readonly buildSeed: (o: Any, seed: Any) => { store: Any; names: Record<string, string> }
  readonly execute: (o: Any, store: Any, req: Any) => Any
  readonly advance: (o: Any, store: Any, now: number, options: Any) => { store: Any; report: Any; changes: ReadonlyArray<Any> }
  readonly viewOf: (o: Any, store: Any) => Any
}

// ---------------------------------------------------------------- what code reads

const helperSources = (o: Any): Map<string, string> => {
  const map = new Map<string, string>()
  for (const [name, value] of Object.entries(o.helpers ?? {})) if (typeof value === "function") map.set(name, String(value))
  return map
}

/** The source of `fn` and of every helper it calls, transitively (by name; good enough for a picture). */
const reach = (fn: unknown, helpers: Map<string, string>): string => {
  const seen = new Set<string>()
  const parts: Array<string> = []
  const visit = (src: string) => {
    parts.push(src)
    for (const [name, body] of helpers) {
      if (seen.has(name) || !new RegExp(`\\b${name}\\b`).test(src)) continue
      seen.add(name)
      visit(body)
    }
  }
  visit(String(fn))
  return parts.join("\n")
}

const literals = (src: string): Set<string> => new Set([...src.matchAll(/["'`]([A-Za-z_][\w]*)["'`]/g)].map((m) => m[1]!))
const entitiesIn = (src: string, entities: ReadonlyArray<string>) => {
  const found = literals(src)
  return entities.filter((e) => found.has(e))
}
const calls = (src: string, method: string) => new Set([...src.matchAll(new RegExp(`\\.${method}\\(\\s*["'\`](\\w+)["'\`]`, "g"))].map((m) => m[1]!))

const analyse = (o: Any) => {
  const helpers = helperSources(o)
  const entities = Object.keys(o.entities)
  const invariants = Object.fromEntries(o.invariants.map((i: Any) => [i.name, entitiesIn(reach(i.holds, helpers), entities)]))
  const guards: Record<string, Record<string, ReadonlyArray<string>>> = {}
  const effects: Record<string, { creates: ReadonlyArray<string>; updates: ReadonlyArray<string>; runs: ReadonlyArray<string> }> = {}
  for (const [name, a] of Object.entries<Any>(o.actions)) {
    guards[name] = Object.fromEntries(a.guards.map((g: Any) => [g.name, entitiesIn(reach(g.check, helpers), entities)]))
    const src = a.effect ? reach(a.effect, helpers) : ""
    effects[name] = {
      creates: [...calls(src, "create")].filter((e) => entities.includes(e)),
      updates: [...new Set([...calls(src, "update")].filter((e) => entities.includes(e)).concat(Object.keys(a.writes ?? {})))],
      runs: [...calls(src, "run")].filter((n) => n in o.actions)
    }
  }
  const timers = Object.fromEntries(Object.entries<Any>(o.timers).map(([name, t]) => [name, entitiesIn(reach(t.at, helpers), entities)]))
  return { invariants, guards, effects, timers }
}

// ---------------------------------------------------------------- scenarios, step by step

const resolveRef = (value: unknown, ids: Record<string, string>): unknown =>
  typeof value === "string" && value.startsWith("@") ? (ids[value.slice(1)] ?? value) : value

const trace = (o: Any, engine: Engine) =>
  o.scenarios.map((scenario: Any) => {
    const seed = o.seeds[scenario.seed]
    const built = engine.buildSeed(o, seed)
    let store = built.store
    let now: number = seed.now
    const ids: Record<string, string> = { ...built.names }
    const alias = (id: string | undefined) => {
      if (id === undefined) return undefined
      const name = Object.entries(ids).find(([, v]) => v === id)?.[0]
      return name ? `@${name}` : id
    }
    const change = (c: Any) =>
      c.op === "create"
        ? { entity: c.entity, row: alias(c.row.id), to: c.row.state, created: true, by: c.by }
        : { entity: c.entity, row: alias(c.id), from: c.before.state, to: c.after.state, by: c.by, own: !!c.own }
    let passed = true
    const steps = scenario.steps.map((step: Any) => {
      let fired: Array<Any> = []
      if (step.after) {
        const advanced = engine.advance(o, store, now + step.after, { from: now })
        now += step.after
        store = advanced.store
        fired = [
          ...advanced.report.fired.map((f: Any) => ({ timer: f.timer, action: f.action, row: alias(f.id) })),
          ...advanced.changes.filter((c: Any) => c.op === "update" && c.before.state !== c.after.state).map((c: Any) => ({ change: change(c) }))
        ]
      }
      if (step.action === "tick") return { action: "tick", ok: true, expected: "ok", passed: true, after: step.after, fired, changes: [], refused: [] }
      const target = typeof step.target === "function" ? step.target(engine.viewOf(o, store), ids) : (resolveRef(step.target, ids) as string | undefined)
      const input = step.input ? Object.fromEntries(Object.entries(step.input).map(([k, v]) => [k, resolveRef(v, ids)])) : undefined
      const actor = step.as ? { ...step.as, ...(step.as.id ? { id: resolveRef(step.as.id, ids) } : {}) } : { role: "System" }
      const entity = o.actions[step.action]?.entity
      const before = target ? store.tables.get(entity)?.get(target)?.state : undefined
      const outcome = engine.execute(o, store, { action: step.action, actor, target, input, now })
      const expected = step.expect ?? "ok"
      let ok = false
      if (outcome.ok) {
        ok = true
        store = outcome.store
        if (step.save && outcome.subject) ids[step.save] = outcome.subject
      }
      const refused = outcome.ok ? [] : outcome.violations.map((v: Any) => ({ layer: v.layer, rule: v.rule, ...(v.refusal ? { tag: v.refusal._tag ?? v.refusal.tag } : {}) }))
      const stepPassed = outcome.ok
        ? expected === "ok"
        : expected !== "ok" && refused.some((v: Any) => v.rule === expected.rejectedBy || v.layer === expected.rejectedBy)
      passed &&= stepPassed
      const subject = outcome.ok ? outcome.subject : target
      return {
        action: step.action,
        entity,
        role: actor.role,
        actor: alias(actor.id),
        subject: alias(subject),
        from: before,
        to: outcome.ok && subject ? store.tables.get(entity)?.get(subject)?.state : undefined,
        ok,
        expected,
        passed: stepPassed,
        ...(step.after ? { after: step.after } : {}),
        fired,
        changes: outcome.ok ? outcome.changes.filter((c: Any) => c.op === "create" || c.before.state !== c.after.state).map(change) : [],
        ran: outcome.ok ? outcome.ran : [],
        refused
      }
    })
    return { scenario: scenario.name, seed: scenario.seed, passed, steps }
  })

// ---------------------------------------------------------------- the fixtures

const write = (name: string, json: Any) => {
  writeFileSync(out(name), JSON.stringify(json, null, 1) + "\n")
  const s = json.studio
  console.log(
    `${name}: ${json.entities.length} entities, ${json.actions.length} actions, ${json.scenarios.length} scenarios` +
      ` (${s.traces.filter((t: Any) => t.passed).length} replayed as written)`
  )
}

const fixture = (o: Any, describe: (o: Any) => Any, engine: Engine, source: string) => ({
  ...describe(o),
  studio: { source, ...analyse(o), traces: trace(o, engine) }
})

const ontic = await import(join(root, "dist/index.js")).catch(() => {
  throw new Error("Build Ontic first: pnpm build at the repository root")
})

{
  const { library } = await import(join(root, "examples/library/src/index.ts"))
  write("library", fixture(library, ontic.describe, ontic, "examples/library"))
}

if (existsSync(join(snaddrDir, "packages/spec/src/index.ts"))) {
  const { snaddr } = await import(join(snaddrDir, "packages/spec/src/index.ts"))
  // Snaddr's own copy of ontic plays its scenarios; this branch's describe writes the JSON.
  const own = await import(join(snaddrDir, "packages/spec/node_modules/ontic/dist/index.js"))
  write("snaddr", fixture(snaddr, ontic.describe, own, "snaddr/packages/spec"))
} else console.log(`snaddr: skipped (no spec at ${snaddrDir})`)

if (existsSync(join(rallyDir, "packages/domain/src/index.ts"))) {
  const { rally } = await import(join(rallyDir, "packages/domain/src/index.ts"))
  const engine = await import(join(rallyDir, "packages/ontology/src/index.ts"))
  // Rally's fields carry Rally's annotation, so they are re-expressed as Ontic fields for describe.
  const field = (x: Any) => {
    const i = engine.fieldInfo(x)
    let b = i.kind === "ref" ? ontic.f.ref(i.target) : i.kind === "enum" ? ontic.f.enum(i.values) : i.kind === "int" ? ontic.f.int({ ...(i.min !== undefined ? { min: i.min } : {}), ...(i.max !== undefined ? { max: i.max } : {}) }) : ontic.f[i.kind]()
    if (i.doc) b = b.describe(i.doc)
    return i.optional ? b.opt() : b
  }
  const fields = (fs: Any) => Object.fromEntries(Object.entries(fs).map(([n, x]) => [n, field(x)]))
  const shim = {
    ...rally,
    entities: Object.fromEntries(Object.entries<Any>(rally.entities).map(([n, e]) => [n, { ...e, fields: fields(e.fields) }])),
    actions: Object.fromEntries(Object.entries<Any>(rally.actions).map(([n, a]) => [n, { ...a, input: fields(a.input) }]))
  }
  write("rally", { ...ontic.describe(shim), studio: { source: "rally/packages/domain", ...analyse(rally), traces: trace(rally, engine) } })
} else console.log(`rally: skipped (no domain at ${rallyDir})`)
