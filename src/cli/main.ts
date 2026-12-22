// @effect-diagnostics globalConsole:off
/**
 * `ontic <command>`: check and evolve a spec.
 *
 *   lint                    the ladder lint, every migration's coverage, the snapshot and fingerprints of this version
 *   scenarios               play every scenario
 *   explore | walk          bounded model checker | random walks (see COMMANDS for each one's flags)
 *   snapshot                write <snapshots>/v<version>.json and fingerprints.json for the current spec
 *   diff [old] [new]        classify what changed between two versions (numbers, snapshot paths, or "current")
 *   dump --seed s --steps f --out o   play steps (JSON, scenario format) and write the world as data
 *   migrate [--dry-run [--disposable]] [--db dir]   bring a database to the current version
 *
 * Options: --config <file> (default ontic.config.ts), read by bin.ts. Every argument is checked
 * against COMMANDS before anything runs: an unknown flag, a missing, empty or malformed value (a count
 * is a whole number from 1 up), an extra or empty argument or an invalid combination is reported, and
 * nothing is run.
 */
import { DateTime } from "effect"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { explore, formatTrace, randomWalks } from "../explore.ts"
import { fingerprintFindings, type Fingerprints, fingerprints } from "../fingerprints.ts"
import { dueTimers } from "../interpreter.ts"
import { LAYER_NAMES, lint } from "../lint.ts"
import { diffSpecs, lintHistory, lintMigration } from "../migrate.ts"
import { runScenario } from "../scenarios.ts"
import type { Scenario } from "../define.ts"
import { snapshot, snapshotFindings, type SpecSnapshot } from "../version.ts"
import { type LoadedConfig, loadHistory, snapshotFileFindings } from "./config.ts"

type Flag =
  | { readonly kind: "switch" }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "count" | "integer" | "fraction"; readonly value: string }

const SWITCH: Flag = { kind: "switch" }
const text = (value: string): Flag => ({ kind: "text", value })
const count: Flag = { kind: "count", value: "<n>" }

interface Command {
  readonly flags: Readonly<Record<string, Flag>>
  /** How many positional arguments it takes, and what they are. */
  readonly positionals?: { readonly max: number; readonly names: string }
  /** Combinations it refuses, given the flags present. */
  readonly check?: (has: (flag: string) => boolean) => ReadonlyArray<string>
}

const EXPLORE: Command = {
  flags: { "--seed": text("<seed>"), "--depth": count, "--max-states": count, "--max": count, "--actions": text("<a,b,...>"), "--samples": count, "--rng": { kind: "integer", value: "<n>" }, "--strict": SWITCH, "--internal": SWITCH },
  check: (has) => [
    ...(has("--rng") && !has("--samples") ? ["--rng needs --samples (it seeds the sampled inputs)"] : []),
    ...(has("--max") && has("--max-states") ? ["--max and --max-states are the same limit: give one"] : [])
  ]
}

/** Every command and the arguments it takes. */
export const COMMANDS: Readonly<Record<string, Command>> = {
  lint: { flags: { "--strict": SWITCH } },
  scenarios: { flags: {} },
  explore: EXPLORE,
  walk: { flags: { "--seed": text("<seed>"), "--walks": count, "--length": count, "--rng": { kind: "integer", value: "<n>" }, "--ticks": { kind: "fraction", value: "<0..1>" }, "--samples": count, "--internal": SWITCH } },
  snapshot: { flags: { "--accept-code-changes": SWITCH } },
  diff: { flags: { "--raw": SWITCH }, positionals: { max: 2, names: "[old] [new]" } },
  dump: { flags: { "--seed": text("<seed>"), "--steps": text("<file>"), "--out": text("<file>") }, check: (has) => (has("--steps") ? [] : ["`ontic dump` needs --steps <file>"]) },
  migrate: {
    flags: { "--dry-run": SWITCH, "--disposable": SWITCH, "--db": text("<dir>") },
    check: (has) => (has("--disposable") && !has("--dry-run") ? ["--disposable needs --dry-run (it runs the dry run on a copy; alone it would apply)"] : [])
  },
  all: EXPLORE
}

/** The flags a command takes, as its usage shows them. */
export const flagsOf = (command: string): string =>
  Object.entries(COMMANDS[command]?.flags ?? {}).map(([name, f]) => (f.kind === "switch" ? name : `${name} ${f.value}`)).join(", ")

export interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | true>
  readonly positional: ReadonlyArray<string>
}

/**
 * What is wrong with a flag's value, if anything. Text is never empty (or blank); a count is a whole
 * number from 1 to Number.MAX_SAFE_INTEGER written in plain digits (no sign, point or exponent: "1e3"
 * and "2.0" are refused rather than read); an integer is a safe whole number, signed; a fraction is
 * a plain decimal from 0 to 1.
 */
const valueProblem = (name: string, flag: Flag, value: string): string | undefined => {
  const shown = JSON.stringify(value)
  switch (flag.kind) {
    case "switch":
      return undefined
    case "text":
      return value.trim() === "" ? `${name} needs a value, not an empty one (${name} ${flag.value})` : undefined
    case "count":
      return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 1
        ? undefined
        : `${name} needs a whole number from 1 to ${Number.MAX_SAFE_INTEGER}, not ${shown}`
    case "integer":
      return /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : `${name} needs a whole number, not ${shown}`
    case "fraction":
      return /^(\d+(\.\d*)?|\.\d+)$/.test(value) && Number(value) <= 1 ? undefined : `${name} needs a number from 0 to 1, not ${shown}`
  }
}

/** Every argument of `ontic <command> ...args` checked against COMMANDS; the errors, or what was given. */
export const parseArgs = (command: string, args: ReadonlyArray<string>): { readonly errors: ReadonlyArray<string> } | ParsedArgs => {
  const spec = COMMANDS[command]
  if (!spec) return { errors: [`Unknown command ${command}. Commands: ${Object.keys(COMMANDS).join(", ")}`] }
  const errors: Array<string> = []
  const flags = new Map<string, string | true>()
  const positional: Array<string> = []
  const valid = flagsOf(command)
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith("--")) {
      if (a.trim() === "") errors.push(`an empty argument for \`ontic ${command}\``)
      else positional.push(a)
      continue
    }
    const flag = spec.flags[a]
    if (!flag) {
      const [name] = a.split("=")
      const hint = a.includes("=") && spec.flags[name!] ? `; write ${name} <value>, with a space` : ""
      errors.push(`unknown flag ${a} for \`ontic ${command}\` (${valid ? `valid: ${valid}` : "it takes no flags"})${hint}`)
      continue
    }
    if (flags.has(a)) errors.push(`${a} is given twice`)
    if (flag.kind === "switch") {
      flags.set(a, true)
      continue
    }
    const value = args[i + 1]
    if (value === undefined || value.startsWith("--")) {
      errors.push(`${a} needs a value (${a} ${flag.value})`)
      continue
    }
    i++
    const problem = valueProblem(a, flag, value)
    if (problem) errors.push(problem)
    flags.set(a, value)
  }
  const max = spec.positionals?.max ?? 0
  for (const extra of positional.slice(max)) {
    errors.push(`unexpected argument ${JSON.stringify(extra)} for \`ontic ${command}\` (${max ? `it takes at most ${max}: ${spec.positionals!.names}` : "it takes none"})`)
  }
  if (!errors.length) errors.push(...(spec.check?.((f) => flags.has(f)) ?? []))
  return errors.length ? { errors } : { flags, positional }
}

/** Run one command; resolves to whether it succeeded. Nothing runs unless every argument is valid. */
export const runCli = async (argv: ReadonlyArray<string>, config: LoadedConfig): Promise<boolean> => {
  const [command = "lint", ...args] = argv
  const parsed = parseArgs(command, args)
  if ("errors" in parsed) {
    for (const e of parsed.errors) console.log(`✗ ${e}`)
    console.log(`nothing was run`)
    return false
  }
  const has = (name: string) => parsed.flags.has(`--${name}`)
  const flag = (name: string, fallback: number) => {
    const value = parsed.flags.get(`--${name}`)
    return typeof value === "string" ? Number(value) : fallback
  }
  const arg = (name: string, fallback: string) => {
    const value = parsed.flags.get(`--${name}`)
    return typeof value === "string" ? value : fallback
  }
  const positional = parsed.positional
  const spec = config.spec
  const dir = config.snapshotDir
  const fingerprintsFile = join(dir, "fingerprints.json")
  const snapshotFile = (version: number) => join(dir, `v${version}.json`)
  const history = () => loadHistory(dir, config.migrations ?? [])
  const readSnapshot = (ref: string): SpecSnapshot => {
    if (ref === "current") return snapshot(spec)
    const read = JSON.parse(readFileSync(/^\d+$/.test(ref) ? snapshotFile(Number(ref)) : ref, "utf8")) as unknown
    const findings = snapshotFindings(read)
    if (findings.length) throw new Error(`Snapshot ${ref} cannot be used: ${findings.join("; ")}`)
    return read as SpecSnapshot
  }
  let failed = false

  if (command === "lint" || command === "all") {
    const findings = lint(spec)
    const errors = findings.filter((f) => f.severity === "error")
    for (const f of findings) console.log(`${f.severity === "error" ? "✗" : "!"} L${f.layer} ${LAYER_NAMES[f.layer]} [${f.rule}] ${f.message}`)
    console.log(`lint: ${errors.length} errors, ${findings.length - errors.length} warnings`)
    if (errors.length) failed = true
    // Every recorded snapshot is checked first: its whole format, and its body against its hash.
    // Nothing else is linted over a history that cannot be trusted.
    const untrusted = snapshotFileFindings(dir)
    for (const finding of untrusted) console.log(`✗ migrations: ${finding}`)
    if (untrusted.length) {
      console.log(`migrations: not checked: the recorded snapshots cannot be trusted`)
      return false
    }
    // Migrations: the snapshot of this version is up to date, and every migration covers its diff.
    const h = history()
    const current = snapshot(spec)
    // Snapshots are asked for once the spec is versioned: migrations configured, a snapshot recorded,
    // or asked for (--strict, requireSnapshots). A spec not yet stored anywhere needs none.
    const versioned = has("strict") || config.requireSnapshots === true || h.migrations.length > 0 || h.snapshots.length > 0
    if (!versioned) {
      console.log(`migrations: none configured and no snapshot recorded: snapshot checks skipped (run \`ontic snapshot\` once the spec is stored, or lint --strict to require it)`)
    } else {
    const committed = h.snapshots.find((s) => s.version === current.version)
    if (!committed) {
      failed = true
      console.log(`✗ migrations: no snapshot of v${current.version}; run \`ontic snapshot\``)
    } else if (committed.hash !== current.hash) {
      failed = true
      console.log(`✗ migrations: the spec changed since v${current.version}.json (hash ${committed.hash} → ${current.hash}); bump \`version\` and write a migration, or re-snapshot if v${current.version} was never deployed`)
    }
    let migrationErrors = 0
    // Rule and timer code is not in the hash: its fingerprints (recorded by `ontic snapshot`) catch a change without a revision.
    if (!existsSync(fingerprintsFile)) {
      migrationErrors++
      console.log(`✗ migrations: no fingerprints.json; run \`ontic snapshot\``)
    } else {
      let found: Array<string>
      try {
        found = fingerprintFindings(spec, JSON.parse(readFileSync(fingerprintsFile, "utf8")) as Fingerprints)
      } catch (e) {
        found = [(e as Error).message]
      }
      for (const f of found) {
        migrationErrors++
        console.log(`✗ migrations ${f}`)
      }
    }
    for (const m of h.migrations) {
      const from = h.snapshots.find((s) => s.version === m.from)
      const to = m.to === current.version ? current : h.snapshots.find((s) => s.version === m.to)
      if (!from || !to) {
        migrationErrors++
        console.log(`✗ migration ${m.from}→${m.to}: missing snapshot`)
        continue
      }
      for (const f of lintMigration(from, to, m, m.to === current.version ? spec : undefined)) {
        if (f.severity === "error") migrationErrors++
        console.log(`${f.severity === "error" ? "✗" : "!"} migration ${m.from}→${m.to} [${f.subject}] ${f.message}`)
      }
    }
    for (const f of lintHistory(h, current)) {
      migrationErrors++
      console.log(`✗ migrations [${f.subject}] ${f.message}`)
    }
    console.log(`migrations: ${h.migrations.length} declared, ${migrationErrors} errors`)
    if (migrationErrors) failed = true
    }
  }

  if (command === "scenarios" || command === "all") {
    let passed = 0
    for (const s of spec.scenarios) {
      const r = runScenario(spec, s, config.newId ? { newId: config.newId } : {})
      console.log(`${r.passed ? "✓" : "✗"} ${r.name}`)
      if (r.passed) passed++
      else {
        failed = true
        for (const p of r.seedProblems) console.log(`    seed: ${p.message}`)
        for (const st of r.steps.filter((x) => !x.passed)) console.log(`    step ${st.step + 1} ${st.action}: ${st.note ?? ""}`)
        for (const t of r.then.filter((x) => !x.passed)) console.log(`    then: ${t.name}`)
      }
    }
    console.log(`scenarios: ${passed} of ${spec.scenarios.length} passed`)
  }

  if (command === "explore" || command === "walk" || command === "all") {
    const seed = arg("seed", config.explore?.seed ?? Object.keys(spec.seeds)[0] ?? "")
    if (!spec.seeds[seed]) {
      console.log(`✗ no seed ${JSON.stringify(seed)} (the spec has ${Object.keys(spec.seeds).join(", ") || "none"})`)
      return false
    }
    const t = performance.now()
    const inputs = has("samples") ? { inputs: { samples: flag("samples", 2), rng: flag("rng", 7) } } : {}
    const internal = has("internal") || config.explore?.internal === true
    const report = command === "walk"
      ? randomWalks(spec, seed, { walks: flag("walks", config.explore?.walks ?? 200), length: flag("length", config.explore?.length ?? 40), seed: flag("rng", 7), tickBias: flag("ticks", 0.15), internal, ...inputs })
      : explore(spec, seed, {
        depth: flag("depth", config.explore?.depth ?? 4),
        maxStates: flag("max-states", flag("max", config.explore?.maxStates ?? 200_000)),
        ...(has("actions") ? { actions: arg("actions", "").split(",") } : {}),
        internal,
        ...inputs
      })
    console.log(`${report.mode} seed=${seed} depth=${report.depth}: ${report.states} states, ${report.transitions} transitions, ${report.attempted} attempts in ${Math.round(performance.now() - t)} ms${report.truncated ? " (truncated)" : ""}`)
    for (const ce of report.counterexamples) {
      failed = true
      console.log(`\n✗ ${ce.kind} ${ce.rule}: ${ce.message}`)
      for (const line of formatTrace(ce.trace)) console.log(`    ${line}`)
    }
    console.log(`\nreached ${report.reachedStates.length} entity states; fired ${report.firedActions.length} actions; ${report.counterexamples.length} counterexamples`)
    const untried = (reason: string) => report.untriedActions.filter((u) => u.reason === reason).map((u) => u.action).join(", ")
    if (untried("system")) console.log(`not tried, only the system runs them (pass --internal to try them as System): ${untried("system")}`)
    if (untried("noMove")) console.log(`not tried, no actor, target or input for them in any state reached: ${untried("noMove")}`)
  }

  if (command === "snapshot") {
    // The old baseline is checked before it is replaced: code that changed without a new revision is
    // refused (--accept-code-changes records it anyway, for changes that do not change behaviour).
    if (existsSync(fingerprintsFile) && !has("accept-code-changes")) {
      const previous = JSON.parse(readFileSync(fingerprintsFile, "utf8")) as Fingerprints
      let found: Array<string> = []
      try {
        found = previous.toolchain ? fingerprintFindings(spec, previous) : []
      } catch (e) {
        found = [(e as Error).message]
      }
      if (found.length) {
        for (const f of found) console.log(`✗ ${f}`)
        console.log(`snapshot refused: nothing written (--accept-code-changes records code changes that do not change behaviour)`)
        return false
      }
    }
    const current = snapshot(spec)
    const file = snapshotFile(current.version)
    const previous = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SpecSnapshot) : undefined
    // A recorded version is never rewritten with another body: databases may already be stamped with it.
    if (previous && previous.hash !== current.hash) {
      console.log(`✗ v${current.version} is already recorded (hash ${previous.hash}); the spec now hashes to ${current.hash}`)
      console.log(`snapshot refused: nothing written. Bump \`version\` and write a migration (a version that was never deployed anywhere can be re-recorded by deleting ${file} first)`)
      return false
    }
    mkdirSync(dir, { recursive: true })
    // Keys only the file has (an application's own annotations) are kept.
    writeFileSync(file, JSON.stringify({ ...previous, ...current }, null, 2) + "\n")
    writeFileSync(fingerprintsFile, JSON.stringify(fingerprints(spec), null, 2) + "\n")
    console.log(`wrote ${file} (v${current.version}, hash ${current.hash}) and ${fingerprintsFile}`)
  }

  if (command === "diff") {
    const h = history()
    const from = readSnapshot(positional[0] ?? String(Math.max(1, snapshot(spec).version - 1)))
    const to = readSnapshot(positional[1] ?? "current")
    // --raw: the plain diff, before the migration's renames (shows renames as ambiguous changes).
    const raw = has("raw")
    const m = h.migrations.find((x) => x.from === from.version && x.to === to.version)
    console.log(`${from.name} v${from.version} → v${to.version}${m && !raw ? ` (as renamed by the migration: ${m.description})` : raw ? " (raw: before any migration's renames)" : ""}`)
    const changes = diffSpecs(from, to, raw ? undefined : m)
    for (const c of changes) console.log(`  [${c.class}] ${c.subject}: ${c.detail}`)
    if (changes.length === 0) console.log("  no changes")
    if (m) {
      console.log(`\nCoverage by the ${m.from}→${m.to} migration:`)
      const findings = lintMigration(from, to, m, to.version === snapshot(spec).version ? spec : undefined)
      for (const f of findings) console.log(`  ${f.severity === "error" ? "✗" : "!"} [${f.subject}] ${f.message}`)
      console.log(`  ${findings.filter((f) => f.severity === "error").length} errors, ${findings.filter((f) => f.severity === "warning").length} warnings`)
      if (findings.some((f) => f.severity === "error")) failed = true
    } else if (changes.some((c) => c.class === "needs-data" || c.class === "ambiguous")) {
      console.log(`✗ needs-data and ambiguous changes need a migration ${from.version}→${to.version}`)
      failed = true
    }
  }

  if (command === "dump") {
    const seed = arg("seed", Object.keys(spec.seeds)[0] ?? "")
    const steps = JSON.parse(readFileSync(arg("steps", ""), "utf8")) as Scenario["steps"]
    const r = runScenario(spec, { name: `dump ${seed}`, description: "", seed, steps, covers: [] }, config.newId ? { newId: config.newId } : {})
    if (!r.passed) {
      failed = true
      for (const st of r.steps.filter((x) => !x.passed)) console.log(`✗ step ${st.step + 1} ${st.action}: ${st.note ?? ""}`)
    } else {
      const world = {
        spec: spec.name,
        version: snapshot(spec).version,
        hash: snapshot(spec).hash,
        now: r.now,
        seq: r.store.seq,
        ids: r.ids,
        tables: Object.fromEntries([...r.store.tables].map(([e, rows]) => [e, [...rows.values()]])),
        schedule: dueTimers(spec, r.store, Number.MAX_SAFE_INTEGER)
      }
      writeFileSync(arg("out", "world.json"), JSON.stringify(world, null, 2) + "\n")
      console.log(`wrote ${arg("out", "world.json")}: ${[...r.store.tables.values()].reduce((n, t) => n + t.size, 0)} rows at ${DateTime.formatIso(DateTime.makeUnsafe(r.now))}`)
    }
  }

  if (command === "migrate") {
    const { runMigrate } = await import("./migrate.ts")
    failed = !(await runMigrate(config, history(), { dryRun: has("dry-run"), disposable: has("disposable"), ...(has("db") ? { dataDir: arg("db", "") } : {}) }))
  }

  return !failed
}
