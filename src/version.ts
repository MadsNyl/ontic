/**
 * Spec versions.
 *
 * A spec carries a `version`. What the database depends on (layers 3–5 and
 * the timers) is summarised by a content hash, and written down per version
 * as a snapshot: plain JSON of every entity, field, state, constraint,
 * invariant and timer, as the Schemas and declarations say. Snapshots are
 * committed next to the spec (`ontic snapshot`); the diff between two of
 * them is what a migration has to cover (`ontic/migrations`).
 */
import type { Constraint, Ontology } from "./define.ts"
import { type FieldInfo, fieldInfo } from "./fields.ts"

export interface FieldSnapshot extends FieldInfo {
  readonly name: string
}

export interface EntitySnapshot {
  readonly name: string
  readonly fields: ReadonlyArray<FieldSnapshot>
  readonly states: ReadonlyArray<string>
  readonly initial?: string
  readonly final: ReadonlyArray<string>
  readonly appendOnly: boolean
}

export interface SpecSnapshot {
  readonly name: string
  readonly version: number
  /** Content hash of `entities`, `constraints`, `invariants`, `timers` and `parameters`, independent of declaration order. */
  readonly hash: string
  readonly entities: ReadonlyArray<EntitySnapshot>
  readonly constraints: ReadonlyArray<Constraint>
  /**
   * Invariants and timers as declared. Their bodies are code, and function
   * source differs between toolchains (Node's type stripping, vitest, a
   * bundler), so it is not hashed. Instead each carries a `revision`, raised
   * when its code changes, and `ontic lint` compares the code with the
   * fingerprints recorded by `ontic snapshot` (fingerprints.json) to catch a
   * change without one.
   */
  readonly invariants: ReadonlyArray<{ readonly name: string; readonly over: string; readonly whenStates?: ReadonlyArray<string>; readonly description: string; readonly revision?: number; readonly uses?: ReadonlyArray<string> }>
  readonly timers: ReadonlyArray<{ readonly name: string; readonly entity: string; readonly state: string; readonly description: string; readonly actions: ReadonlyArray<string>; readonly priority: number; readonly revision?: number; readonly uses?: ReadonlyArray<string> }>
  /** Policy values rules and timers read (Ontology.parameters). */
  readonly parameters?: Readonly<Record<string, number | string | boolean>>
}

/** cyrb53: a small, stable, non-cryptographic string hash (hex). Enough to tell versions apart. */
export const contentHash = (text: string): string => {
  let h1 = 0xdeadbeef ^ 0
  let h2 = 0x41c6ce57 ^ 0
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0")
}

const stable = (value: unknown): string => JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v))

const byName = <T extends { readonly name: string }>(xs: ReadonlyArray<T>) => [...xs].sort((a, b) => a.name.localeCompare(b.name))
const set = (xs: ReadonlyArray<string> | undefined) => (xs ? [...xs].sort() : xs)

/** A declaration as the hash and the diff both see it: set-valued lists sorted, defaults made explicit. */
export const canonicalConstraint = (c: Constraint): Constraint => ("whenStates" in c && c.whenStates ? { ...c, whenStates: set(c.whenStates)! } : c) as Constraint
export const canonicalInvariant = (i: SpecSnapshot["invariants"][number]) => ({ ...i, whenStates: set(i.whenStates), uses: set(i.uses), revision: i.revision ?? 1 })
export const canonicalTimer = (t: SpecSnapshot["timers"][number]) => ({ ...t, uses: set(t.uses), revision: t.revision ?? 1 })

/** Whether two declarations are the same, exactly as the hash decides it. */
export const sameCanonical = (a: unknown, b: unknown): boolean => stable(a) === stable(b)

/**
 * The hash of a snapshot body, independent of the order things are declared
 * in: entities, fields, rules and timers are sets keyed by name, and state
 * and value lists are sets too. The diff compares declarations through the
 * same canonical forms.
 */
export const canonicalHash = (body: Pick<SpecSnapshot, "entities" | "constraints" | "invariants" | "timers" | "parameters">): string =>
  contentHash(stable({
    entities: byName(body.entities).map((e) => ({ ...e, fields: byName(e.fields).map((f) => ({ ...f, values: set(f.values) })), states: set(e.states), final: set(e.final) })),
    constraints: byName(body.constraints).map(canonicalConstraint),
    invariants: byName(body.invariants).map(canonicalInvariant),
    timers: byName(body.timers).map(canonicalTimer),
    parameters: body.parameters ?? {}
  }))

/** The parts of a spec the database depends on, as data. */
export const snapshot = (o: Ontology): SpecSnapshot => {
  const body = {
    entities: Object.entries(o.entities).map(([name, e]): EntitySnapshot => ({
      name,
      // Documentation and explorer hints do not change what the database holds.
      fields: Object.entries(e.fields).map(([field, f]) => {
        const { doc: _doc, examples: _examples, ...info } = fieldInfo(f)
        return { name: field, ...info }
      }),
      states: e.states,
      ...(e.initial ? { initial: e.initial } : {}),
      final: e.final ?? [],
      appendOnly: !!e.appendOnly
    })),
    constraints: o.constraints,
    invariants: o.invariants.map((i) => ({
      name: i.name,
      over: i.over,
      ...(i.whenStates ? { whenStates: i.whenStates } : {}),
      description: i.description,
      ...(i.revision !== undefined ? { revision: i.revision } : {}),
      ...(i.uses ? { uses: i.uses } : {})
    })),
    timers: Object.entries(o.timers).map(([name, t]) => ({
      name,
      entity: t.entity,
      state: t.state,
      description: t.description,
      actions: t.actions,
      priority: t.priority ?? 0,
      ...(t.revision !== undefined ? { revision: t.revision } : {}),
      ...(t.uses ? { uses: t.uses } : {})
    })),
    parameters: o.parameters ?? {}
  }
  return { name: o.name, version: o.version ?? 1, hash: canonicalHash(body), ...body }
}

export const specHash = (o: Ontology): string => snapshot(o).hash

const isObject = (u: unknown): u is Record<string, unknown> => typeof u === "object" && u !== null && !Array.isArray(u)
const strings = (u: unknown) => Array.isArray(u) && u.every((x) => typeof x === "string")

/**
 * What is wrong with a snapshot read from a file or handed in as history:
 * its shape, and whether its body hashes to the hash it records. A snapshot
 * is only used when this is empty (the engine and the CLI check every one).
 */
export const snapshotFindings = (u: unknown): Array<string> => {
  if (!isObject(u)) return ["malformed: not an object"]
  const label = `v${String(u["version"])}`
  const out: Array<string> = []
  const bad = (what: string) => out.push(`${label} is malformed: ${what}`)
  if (typeof u["name"] !== "string") bad("name is not a string")
  if (!Number.isSafeInteger(u["version"]) || (u["version"] as number) < 1) bad("version is not a positive integer")
  if (typeof u["hash"] !== "string" || !/^[0-9a-f]{1,32}$/.test(u["hash"])) bad("hash is not a hex string")
  if (!Array.isArray(u["entities"])) bad("entities is not a list")
  else {
    for (const e of u["entities"] as ReadonlyArray<unknown>) {
      if (!isObject(e) || typeof e["name"] !== "string") {
        bad("an entity has no name")
        continue
      }
      if (!Array.isArray(e["fields"]) || !(e["fields"] as ReadonlyArray<unknown>).every((x) => isObject(x) && typeof x["name"] === "string" && typeof x["kind"] === "string" && typeof x["optional"] === "boolean")) {
        bad(`entities: ${e["name"]}'s fields are not a list of { name, kind, optional }`)
      }
      if (!strings(e["states"]) || !strings(e["final"]) || typeof e["appendOnly"] !== "boolean" || (e["initial"] !== undefined && typeof e["initial"] !== "string")) {
        bad(`entities: ${e["name"]}'s states, final, initial or appendOnly`)
      }
    }
  }
  if (!Array.isArray(u["constraints"]) || !(u["constraints"] as ReadonlyArray<unknown>).every((c) => isObject(c) && typeof c["kind"] === "string" && typeof c["name"] === "string")) bad("constraints are not a list of { kind, name, … }")
  if (!Array.isArray(u["invariants"]) || !(u["invariants"] as ReadonlyArray<unknown>).every((i) => isObject(i) && typeof i["name"] === "string" && typeof i["over"] === "string")) bad("invariants are not a list of { name, over, … }")
  if (!Array.isArray(u["timers"]) || !(u["timers"] as ReadonlyArray<unknown>).every((t) => isObject(t) && typeof t["name"] === "string" && typeof t["entity"] === "string" && typeof t["state"] === "string" && strings(t["actions"]))) bad("timers are not a list of { name, entity, state, actions, … }")
  if (u["parameters"] !== undefined && (!isObject(u["parameters"]) || !Object.values(u["parameters"]).every((v) => ["number", "string", "boolean"].includes(typeof v)))) bad("parameters are not numbers, strings or booleans")
  if (out.length) return out
  const actual = canonicalHash(u as unknown as SpecSnapshot)
  if (actual !== u["hash"]) out.push(`${label}'s body hashes to ${actual}, not to its recorded hash ${String(u["hash"])}: the snapshot was edited or written by another algorithm`)
  return out
}
