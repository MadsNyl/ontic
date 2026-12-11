/**
 * `ontic/fingerprints`: code fingerprints of rules and timers (`ontic
 * snapshot` records them, `ontic lint` compares them; both under Node). A
 * separate entry point, so the parser (acorn) stays out of apps that only
 * run the spec.
 *
 * A fingerprint is computed from the function's tokens (acorn's tokenizer:
 * comments and spacing do not count, string, template and regex literals
 * count exactly) and from the free identifiers it uses: each one bound in the
 * spec's `helpers` registry is fingerprinted the same way, transitively.
 * Names inside strings, names shadowed by a local, and helpers the code does
 * not use do not count.
 *
 * Function source text depends on the toolchain (Node's type stripping,
 * vitest's transform, a bundler): fingerprints record a canary and are only
 * compared under the toolchain that recorded them.
 */
import { type Node, parse } from "acorn"
import type { Ontology } from "./define.ts"
import { contentHash } from "./version.ts"

export interface Fingerprints {
  readonly version: number
  readonly toolchain?: string
  readonly invariants: Readonly<Record<string, { readonly revision: number; readonly description: string; readonly code: string }>>
  readonly timers: Readonly<Record<string, { readonly revision: number; readonly description: string; readonly code: string }>>
}

const OPTIONS = { ecmaVersion: "latest" as const, allowReturnOutsideFunction: true }

/** The source as something acorn parses: an arrow or function expression, or a method `name(…) {…}`. */
const parseable = (src: string): { readonly text: string; readonly ast: Node } => {
  for (const text of [`(${src})`, `({${src}})`]) {
    try {
      return { text, ast: parse(text, OPTIONS) as unknown as Node }
    } catch {
      // try the next form
    }
  }
  throw new Error(`Cannot parse function source: ${src.slice(0, 80)}`)
}

/**
 * The parsed program as text: every node and its structure, without positions;
 * literals by their raw text. Spacing and comments do not count; statement
 * structure does (`return` + newline + `true` is two statements).
 */
const structure = (ast: Node): string =>
  JSON.stringify(ast, (key, value) => (key === "start" || key === "end" ? undefined : key === "value" && value instanceof RegExp ? String(value) : typeof value === "bigint" ? `${value}n` : value))

type Scope = { readonly names: Set<string>; readonly parent?: Scope }
const bound = (scope: Scope | undefined, name: string): boolean => !!scope && (scope.names.has(name) || bound(scope.parent, name))
const isNode = (x: unknown): x is Record<string, unknown> & { type: string } => typeof x === "object" && x !== null && typeof (x as { type?: unknown }).type === "string"

/** Names a binding pattern introduces (`a`, `{ a, b: c }`, `[d, ...e]`, `f = 1`). */
const patternNames = (p: unknown, into: Set<string>): void => {
  if (!isNode(p)) return
  switch (p.type) {
    case "Identifier":
      into.add(p["name"] as string)
      break
    case "ObjectPattern":
      for (const prop of p["properties"] as Array<Record<string, unknown>>) patternNames(prop["type"] === "RestElement" ? prop["argument"] : prop["value"], into)
      break
    case "ArrayPattern":
      for (const el of p["elements"] as Array<unknown>) patternNames(el, into)
      break
    case "RestElement":
      patternNames(p["argument"], into)
      break
    case "AssignmentPattern":
      patternNames(p["left"], into)
      break
  }
}

/** `var` declarations anywhere in a function body, not crossing into nested functions (they are function-scoped). */
const varsIn = (node: unknown, into: Set<string>): void => {
  if (Array.isArray(node)) {
    for (const n of node) varsIn(n, into)
    return
  }
  if (!isNode(node)) return
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration") return
  if (node.type === "VariableDeclaration" && node["kind"] === "var") for (const d of node["declarations"] as Array<Record<string, unknown>>) patternNames(d["id"], into)
  for (const [key, value] of Object.entries(node)) if (key !== "type" && key !== "start" && key !== "end") varsIn(value, into)
}

/** Declarations made directly in a block or function body (hoisted for lookup). */
const declared = (statements: ReadonlyArray<unknown>, into: Set<string>) => {
  for (const s of statements) {
    if (!isNode(s)) continue
    if (s.type === "VariableDeclaration") for (const d of s["declarations"] as Array<Record<string, unknown>>) patternNames(d["id"], into)
    if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && isNode(s["id"])) into.add(s["id"]["name"] as string)
  }
}

/** Identifiers the code reads that it does not bind itself. */
export const freeIdentifiers = (src: string): Set<string> => {
  const free = new Set<string>()
  const visit = (node: unknown, scope: Scope): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n, scope)
      return
    }
    if (!isNode(node)) return
    switch (node.type) {
      case "Identifier":
        if (!bound(scope, node["name"] as string)) free.add(node["name"] as string)
        return
      case "ArrowFunctionExpression":
      case "FunctionExpression":
      case "FunctionDeclaration": {
        const names = new Set<string>()
        if (node.type === "FunctionExpression" && isNode(node["id"])) names.add(node["id"]["name"] as string)
        for (const p of node["params"] as Array<unknown>) patternNames(p, names)
        const inner: Scope = { names, parent: scope }
        // Defaults in parameters are expressions evaluated in the function's scope.
        for (const p of node["params"] as Array<unknown>) visitPattern(p, inner)
        const body = node["body"]
        if (isNode(body) && body.type === "BlockStatement") {
          declared(body["body"] as Array<unknown>, names)
          varsIn(body["body"], names)
        }
        visit(body, inner)
        return
      }
      case "SwitchStatement": {
        // The cases share one block scope.
        visit(node["discriminant"], scope)
        const names = new Set<string>()
        for (const c of node["cases"] as Array<Record<string, unknown>>) declared(c["consequent"] as Array<unknown>, names)
        visit(node["cases"], { names, parent: scope })
        return
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const names = new Set<string>()
        if (isNode(node["id"])) names.add(node["id"]["name"] as string)
        visit(node["superClass"], scope)
        visit(node["body"], { names, parent: scope })
        return
      }
      case "BlockStatement":
      case "StaticBlock": {
        const names = new Set<string>()
        declared(node["body"] as Array<unknown>, names)
        visit(node["body"], { names, parent: scope })
        return
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const names = new Set<string>()
        const init = node["init"] ?? node["left"]
        if (isNode(init) && init.type === "VariableDeclaration") declared([init], names)
        const inner: Scope = { names, parent: scope }
        for (const key of ["init", "test", "update", "left", "right", "body"]) visit(node[key], inner)
        return
      }
      case "CatchClause": {
        const names = new Set<string>()
        patternNames(node["param"], names)
        const inner: Scope = { names, parent: scope }
        // Like a function parameter: a destructured catch parameter reads its computed keys and defaults.
        visitPattern(node["param"], inner)
        visit(node["body"], inner)
        return
      }
      case "VariableDeclarator":
        visitPattern(node["id"], scope)
        visit(node["init"], scope)
        return
      case "MemberExpression":
        visit(node["object"], scope)
        if (node["computed"]) visit(node["property"], scope)
        return
      case "Property":
      case "PropertyDefinition":
      case "MethodDefinition":
        if (node["computed"]) visit(node["key"], scope)
        visit(node["value"], scope)
        return
      case "LabeledStatement":
        visit(node["body"], scope)
        return
      case "BreakStatement":
      case "ContinueStatement":
        return
      default:
        for (const [key, value] of Object.entries(node)) if (key !== "type" && key !== "start" && key !== "end") visit(value, scope)
    }
  }
  // In a binding pattern only defaults and computed keys are read.
  const visitPattern = (p: unknown, scope: Scope): void => {
    if (!isNode(p)) return
    if (p.type === "AssignmentPattern") {
      visitPattern(p["left"], scope)
      visit(p["right"], scope)
    } else if (p.type === "ObjectPattern") {
      for (const prop of p["properties"] as Array<Record<string, unknown>>) {
        if (prop["computed"]) visit(prop["key"], scope)
        visitPattern(prop["type"] === "RestElement" ? prop["argument"] : prop["value"], scope)
      }
    } else if (p.type === "ArrayPattern") for (const el of p["elements"] as Array<unknown>) visitPattern(el, scope)
    else if (p.type === "RestElement") visitPattern(p["argument"], scope)
  }
  visit(parseable(src).ast, { names: new Set() })
  return free
}

const own = (helpers: Readonly<Record<string, unknown>>, name: string) => Object.prototype.hasOwnProperty.call(helpers, name)

/** A function's fingerprint: its tokens, and the fingerprints of the registered helpers and constants it uses. */
export const codeFingerprint = (fn: (...args: Array<any>) => unknown, helpers: Readonly<Record<string, unknown>> = {}): string => {
  const parts = new Map<string, string>()
  const visitFunction = (src: string): string => {
    const text = structure(parseable(src).ast)
    for (const name of [...freeIdentifiers(src)].sort()) {
      if (parts.has(name) || !own(helpers, name)) continue
      const value = helpers[name]
      parts.set(name, "…") // cycles
      parts.set(name, typeof value === "function" ? visitFunction(value.toString()) : JSON.stringify(value) ?? String(value))
    }
    return text
  }
  const self = visitFunction(fn.toString())
  return contentHash([self, ...[...parts].sort(([a], [b]) => a.localeCompare(b)).map(([n, t]) => `${n}=${t}`)].join("\n"))
}

/** A function whose source text tells toolchains apart (types are stripped differently). */
const canary = (value: number, label?: string): string => `${label ?? ""}${value}`
/**
 * Which toolchain loaded the code. The canary tells apart how this module was
 * built; since a published Ontic is compiled JavaScript, the spec's own loader
 * is told apart by the test runner it runs under (vitest rewrites function
 * source, so fingerprints recorded there are never compared under Node).
 */
export const toolchainMark = (): string => {
  const env = (globalThis as { readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> } }).process?.env
  return contentHash(`${canary.toString()}|${env?.["VITEST"] ? "vitest" : "node"}`)
}

export const fingerprints = (o: Ontology): Fingerprints => ({
  version: o.version ?? 1,
  toolchain: toolchainMark(),
  invariants: Object.fromEntries(o.invariants.map((i) => [i.name, { revision: i.revision ?? 1, description: i.description, code: codeFingerprint(i.holds, o.helpers ?? {}) }])),
  timers: Object.fromEntries(Object.entries(o.timers).map(([n, t]) => [n, { revision: t.revision ?? 1, description: t.description, code: codeFingerprint(t.at, o.helpers ?? {}) }]))
})

/**
 * Rules and timers whose code (or a registered helper or constant it uses)
 * changed since `recorded` while their revision and description did not.
 * Throws when `recorded` was made under another toolchain.
 */
export const fingerprintFindings = (o: Ontology, recorded: Fingerprints): Array<string> => {
  if (recorded.toolchain !== toolchainMark()) {
    throw new Error(`These fingerprints were recorded under another toolchain (${recorded.toolchain ?? "unknown"}, here ${toolchainMark()}): compare them with \`ontic lint\` under the loader that ran \`ontic snapshot\``)
  }
  const now = fingerprints(o)
  const out: Array<string> = []
  for (const kind of ["invariants", "timers"] as const) {
    for (const [name, f] of Object.entries(now[kind])) {
      const was = recorded[kind][name]
      if (was && was.code !== f.code && was.revision === f.revision && was.description === f.description) {
        out.push(`${kind === "invariants" ? "Invariant" : "Timer"} ${name}: its code changed (or a helper or constant it uses) but its revision (${f.revision}) and description did not; raise its revision (it changes the spec hash) and run \`ontic snapshot\``)
      }
    }
  }
  return out
}
