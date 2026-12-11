/**
 * Ported from Rally's spec-hash.test.ts (review F87 and QA rounds 2–5), on the
 * library example: the spec hash sees what changes what the database holds
 * and ignores what does not; rule and timer code, which the hash leaves out,
 * is caught by fingerprints; `ontic snapshot` and `ontic lint` refuse what
 * cannot be trusted.
 *
 * Fingerprints depend on the toolchain that loaded the code. Under vitest the
 * spec's source is vitest's transform of it, so fingerprints recorded and
 * compared here are vitest's; the committed fingerprints.json is compared
 * under Node (test/node/library-fingerprints.ts, run with the `ontic` names
 * resolved to the sources). The tokenizer checks that depend on source text
 * exactly as written run under Node too (test/node/fingerprints-qa*.ts).
 *
 * Not ported: Rally's "`onto lint` passes" under Node ran Rally's own CLI
 * against fingerprints recorded by the same loader. The committed library
 * fingerprints were recorded by the built CLI (dist/), whose toolchain mark
 * differs from the sources' under Node, so the Node check here compares the
 * code fingerprints (not the mark); cli.test.ts runs `ontic lint` in-process.
 */
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/cli/main.ts"
import { type LoadedConfig, loadConfig } from "../src/cli/config.ts"
import { diffSpecs, fingerprintFindings, type Fingerprints, fingerprints, type Invariant, type Ontology, snapshot, toolchainMark } from "./lib.ts"
import { library } from "./support.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const committedDir = join(root, "examples/library/snapshots")
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"))
const node = (args: ReadonlyArray<string>) => execFileSync(process.execPath, args, { cwd: root, encoding: "utf8" })

let config: LoadedConfig
beforeAll(async () => {
  config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
})
afterEach(() => {
  vi.restoreAllMocks()
})

/** Run `ontic <argv>` in-process on a snapshot directory; what it printed, and whether it succeeded. */
const ontic = async (argv: ReadonlyArray<string>, snapshotDir: string) => {
  const lines: Array<string> = []
  const log = vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
  try {
    const ok = await runCli(argv, { ...config, snapshotDir })
    return { ok, out: lines.join("\n") }
  } finally {
    log.mockRestore()
  }
}

/** A temp copy of the committed snapshots, with fingerprints recorded here (under vitest). */
const scratchSnapshots = (edit: (fp: Fingerprints) => Fingerprints = (fp) => fp) => {
  const dir = mkdtempSync(join(tmpdir(), "ontic-snap-"))
  for (const file of ["v1.json", "v2.json"]) copyFileSync(join(committedDir, file), join(dir, file))
  writeFileSync(join(dir, "fingerprints.json"), JSON.stringify(edit(fingerprints(library))))
  return dir
}

describe("the spec hash (F87)", () => {
  it("does not depend on the order entities, fields, rules and timers are declared in", () => {
    const entities = Object.fromEntries(Object.entries(library.entities).reverse().map(([n, e]) => [n, { ...e, fields: Object.fromEntries(Object.entries(e.fields).reverse()) }]))
    expect(snapshot({ ...library, entities: entities as never }).hash).toBe(snapshot(library).hash)
    expect(snapshot({ ...library, invariants: [...library.invariants].reverse() }).hash).toBe(snapshot(library).hash)
    expect(snapshot({ ...library, constraints: [...library.constraints].reverse() }).hash).toBe(snapshot(library).hash)
    expect(snapshot({ ...library, timers: Object.fromEntries(Object.entries(library.timers).reverse()) }).hash).toBe(snapshot(library).hash)
    const states = Object.fromEntries(Object.entries(library.entities).map(([n, e]) => [n, { ...e, states: [...e.states].reverse() }]))
    expect(snapshot({ ...library, entities: states as never }).hash).toBe(snapshot(library).hash)
  })

  it("is the committed v2 snapshot's, and ignores what the database does not depend on", () => {
    const committed = readJson(join(committedDir, "v2.json"))
    expect(snapshot(library)).toMatchObject({ version: 2, hash: committed.hash })
    // The version number is recorded beside the hash, not in it; docs, glossary, checker bounds and helpers are not in it.
    expect(snapshot({ ...library, version: 3 }).hash).toBe(committed.hash)
    const Member = library.entities.Member
    const undocumented = { ...library.entities, Member: { ...Member, fields: { ...Member.fields, tier: Member.fields.tier.describe("Another sentence.") } } }
    expect(snapshot({ ...library, entities: undocumented as never }).hash).toBe(committed.hash)
    expect(snapshot({ ...library, glossary: {}, explore: {}, helpers: {} } as Ontology).hash).toBe(committed.hash)
  })

  it("sees a changed hold window (a policy parameter) and names the timer that uses it", () => {
    const changed = { ...library, parameters: { ...library.parameters, holdDays: 5 } }
    expect(snapshot(changed).hash).not.toBe(snapshot(library).hash)
    expect(diffSpecs(snapshot(library), snapshot(changed)).map((c) => `${c.kind} ${c.subject}`)).toEqual(["parameter.changed holdDays", "timer.changed holdLapses"])
  })

  it("sees a changed loan limit and names the invariant that uses it", () => {
    const changed = { ...library, parameters: { ...library.parameters, maxLoans: 4 } }
    expect(diffSpecs(snapshot(library), snapshot(changed)).map((c) => `${c.kind} ${c.subject}`)).toEqual(["parameter.changed maxLoans", "invariant.changed loanLimit"])
  })

  it("sees a rule whose revision is raised", () => {
    const [first, ...rest] = library.invariants
    const changed = { ...library, invariants: [{ ...first!, revision: 2, holds: () => true as const }, ...rest] }
    expect(snapshot(changed).hash).not.toBe(snapshot(library).hash)
    expect(diffSpecs(snapshot(library), snapshot(changed)).map((c) => c.subject)).toEqual([first!.name])
  })
})

describe("rule code without a revision (F87)", () => {
  const recorded = fingerprints(library)
  const [first, ...rest] = library.invariants as ReadonlyArray<Invariant>
  const body = (() => "always broken") as Invariant["holds"]

  it("a rule or timer whose code changed without a new revision is found", () => {
    expect(fingerprintFindings(library, recorded)).toEqual([])
    expect(fingerprintFindings({ ...library, invariants: [{ ...first!, holds: body }, ...rest] }, recorded)).toEqual([expect.stringMatching(/^Invariant lentCopyHasOneRunningLoan: its code changed/)])
    expect(fingerprintFindings({ ...library, invariants: [{ ...first!, holds: body, revision: 2 }, ...rest] }, recorded)).toEqual([])
    const timer = { ...library, timers: { ...library.timers, loanDue: { ...library.timers["loanDue"]!, at: () => 0 } } }
    expect(fingerprintFindings(timer, recorded)).toEqual([expect.stringMatching(/^Timer loanDue: its code changed/)])
  })

  it("the committed fingerprints match the spec's code under Node", () => {
    const out = JSON.parse(node(["--import", "./test/node/ontic-hooks.ts", "test/node/library-fingerprints.ts"])) as { toolchain: string; recorded: Fingerprints }
    const committed = readJson(join(committedDir, "fingerprints.json")) as Fingerprints
    expect(out.recorded.invariants).toEqual(committed.invariants)
    expect(out.recorded.timers).toEqual(committed.timers)
  }, 60_000)
})

describe("fingerprints (QA2 F101)", () => {
  it("see a changed helper a rule calls, and whitespace inside a string literal", () => {
    const recorded = fingerprints(library)
    // `running` changes (a returned loan counts as running); loanLimit and lentCopyHasOneRunningLoan call it, nothing else changed.
    const running = (..._: Array<unknown>) => true
    const found = fingerprintFindings({ ...library, helpers: { ...library.helpers, running } }, recorded)
    expect(found.map((f) => f.split(":")[0]).sort()).toEqual(["Invariant lentCopyHasOneRunningLoan", "Invariant loanLimit"])
    // A helper a timer calls.
    const holdWindow = () => 0
    expect(fingerprintFindings({ ...library, helpers: { ...library.helpers, holdWindow } }, recorded)).toEqual([expect.stringMatching(/^Timer holdLapses:/)])
    // Whitespace inside a string literal changes (the message people read), nothing else.
    const spaced = (src: (row: never) => true | string) => src
    const a = { ...library, invariants: [{ ...library.invariants[0]!, holds: spaced(() => "two  spaces") } as unknown as Invariant, ...library.invariants.slice(1)] }
    const b = { ...library, invariants: [{ ...library.invariants[0]!, holds: spaced(() => "two spaces") } as unknown as Invariant, ...library.invariants.slice(1)] }
    expect(fingerprintFindings(b, fingerprints(a))).toHaveLength(1)
  })

  it("follow the helpers registry transitively", () => {
    // loanLimit calls limitOf, which here calls capOf (a name the registry binds): a change to capOf is a change to loanLimit.
    const limitOf = (m: { readonly tier: string }) => capOf(m)
    const capA = (m: { readonly tier: string }) => (m.tier === "Plus" ? 6 : 3)
    const capB = (m: { readonly tier: string }) => (m.tier === "Plus" ? 6 : 4)
    const recorded = fingerprints({ ...library, helpers: { ...library.helpers, limitOf, capOf: capA } })
    expect(fingerprintFindings({ ...library, helpers: { ...library.helpers, limitOf, capOf: capA } }, recorded)).toEqual([])
    expect(fingerprintFindings({ ...library, helpers: { ...library.helpers, limitOf, capOf: capB } }, recorded)).toEqual([expect.stringMatching(/^Invariant loanLimit:/)])
  })

  it("`ontic snapshot` refuses to record code that changed without a revision", async () => {
    const dir = scratchSnapshots((fp) => ({ ...fp, invariants: { ...fp.invariants, loanLimit: { ...fp.invariants["loanLimit"]!, code: "0000" } } }))
    const before = readFileSync(join(dir, "v2.json"), "utf8")
    const r = await ontic(["snapshot"], dir)
    expect(r.ok).toBe(false)
    expect(r.out).toMatch(/loanLimit: its code changed/)
    expect(r.out).toMatch(/snapshot refused: nothing written/)
    expect(readJson(join(dir, "fingerprints.json")).invariants.loanLimit.code).toBe("0000")
    expect(readFileSync(join(dir, "v2.json"), "utf8")).toBe(before)
  })

  it("`ontic snapshot` refuses to overwrite a version already recorded with another hash (QA5 F129)", async () => {
    const dir = scratchSnapshots()
    writeFileSync(join(dir, "v2.json"), JSON.stringify({ ...readJson(join(committedDir, "v2.json")), hash: "00000000000000" }))
    const r = await ontic(["snapshot"], dir)
    expect(r.ok).toBe(false)
    expect(r.out).toMatch(/v2 is already recorded \(hash 00000000000000\)/)
    expect(readJson(join(dir, "v2.json")).hash).toBe("00000000000000")
  })

  it("`ontic snapshot` records the spec when nothing changed", async () => {
    const dir = scratchSnapshots()
    const r = await ontic(["snapshot"], dir)
    expect(r.ok).toBe(true)
    expect(readJson(join(dir, "v2.json"))).toEqual(readJson(join(committedDir, "v2.json")))
  })

  it("`ontic lint` stops at a snapshot with a malformed nested value, without throwing (QA6 F142)", async () => {
    const dir = scratchSnapshots()
    const v1 = readJson(join(dir, "v1.json"))
    v1.entities.find((e: { name: string }) => e.name === "Copy").fields.find((f: { name: string }) => f.name === "kind").values = 42
    writeFileSync(join(dir, "v1.json"), JSON.stringify(v1))
    const r = await ontic(["lint"], dir)
    expect(r.ok).toBe(false)
    expect(r.out).toMatch(/v1 is malformed/)
    expect(r.out).toMatch(/migrations: not checked/)
    expect(r.out).not.toMatch(/TypeError|at .*\.ts:\d+/)
  })

  it("are only compared under the toolchain that recorded them", () => {
    // The committed ones (recorded by the built CLI under Node) are refused here, under vitest.
    expect(() => fingerprintFindings(library, readJson(join(committedDir, "fingerprints.json")))).toThrow(/another toolchain/)
    // So are ones recorded from the sources under Node: the mark tells vitest's transform from Node's type stripping.
    const out = JSON.parse(node(["--import", "./test/node/ontic-hooks.ts", "test/node/library-fingerprints.ts"])) as { toolchain: string; recorded: Fingerprints }
    expect(out.toolchain).not.toBe(toolchainMark())
    expect(out.recorded.toolchain).toBe(out.toolchain)
    expect(() => fingerprintFindings(library, out.recorded)).toThrow(/another toolchain/)
    // And a record without a mark is never compared.
    const { toolchain: _mark, ...unmarked } = fingerprints(library)
    expect(() => fingerprintFindings(library, unmarked)).toThrow(/another toolchain \(unknown/)
  }, 60_000)
})

describe("fingerprints from a tokenizer and free identifiers (QA3 F110)", () => {
  it("ignore strings, shadowed names and unused helpers; see used helpers and literal text; handle regex literals", () => {
    const out = JSON.parse(node(["test/node/fingerprints-qa3.ts"])) as Record<string, boolean>
    expect(out).toEqual({ stringOnly: true, shadowed: true, usedChanged: true, unusedChanged: true, regex: true, regexLiteralText: true, spacing: true })
  }, 60_000)
})

describe("hash and diff agree (QA3 F111)", () => {
  it("an omitted revision and an explicit revision 1 are the same, in the hash and in the diff", () => {
    const explicit = {
      ...library,
      invariants: library.invariants.map((i) => ({ ...i, revision: i.revision ?? 1 })),
      timers: Object.fromEntries(Object.entries(library.timers).map(([n, t]) => [n, { ...t, revision: t.revision ?? 1 }]))
    }
    expect(library.invariants.some((i) => i.revision === undefined)).toBe(true)
    expect(snapshot(explicit).hash).toBe(snapshot(library).hash)
    expect(diffSpecs(snapshot(library), snapshot(explicit))).toEqual([])
  })

  it("an invariant and a timer with the same name are reported separately", () => {
    const base = {
      ...library,
      parameters: { ...library.parameters, p: 1 },
      invariants: [...library.invariants, { name: "same", over: "Member", description: "x", holds: () => true as const }],
      timers: { ...library.timers, same: { entity: "Member", state: "Suspended", description: "y", at: () => 0, actions: ["reinstateMember"], uses: ["p"] } }
    }
    const next = { ...base, parameters: { ...base.parameters, p: 2 }, invariants: base.invariants.map((i) => (i.name === "same" ? { ...i, revision: 2 } : i)) }
    const changes = diffSpecs(snapshot(base), snapshot(next)).map((c) => `${c.kind} ${c.subject}`)
    expect(changes).toContain("invariant.changed same")
    expect(changes).toContain("timer.changed same")
  })
})

describe("fingerprints keep statement structure and lexical scopes (QA4 F122)", () => {
  it("see automatic semicolon insertion; bind switch, var and class declarations", () => {
    const out = JSON.parse(node(["test/node/fingerprints-qa4.ts"]))
    expect(out).toEqual({ asi: true, switchLocal: [], varHoisted: [], classLocal: [], free: ["freeCopies"] })
  }, 60_000)
})

describe("diff aggregates per reader (QA4 F123)", () => {
  it("a reader of two changed parameters is reported once, naming both", () => {
    const changed = { ...library, parameters: { ...library.parameters, maxLoans: 4, maxLoansPlus: 8 } }
    const found = diffSpecs(snapshot(library), snapshot(changed)).filter((c) => c.kind === "invariant.changed" && c.subject === "loanLimit")
    expect(found).toHaveLength(1)
    expect(found[0]!.detail).toMatch(/maxLoans, maxLoansPlus|maxLoans and maxLoansPlus/)
  })

  it("a reader that changed and reads a changed parameter is reported once, naming the parameter (QA5 F134)", () => {
    const next = {
      ...library,
      parameters: { ...library.parameters, holdDays: 5, maxLoans: 4 },
      invariants: library.invariants.map((i) => (i.name === "loanLimit" ? { ...i, revision: 3 } : i)),
      timers: { ...library.timers, holdLapses: { ...library.timers["holdLapses"]!, priority: 1 } }
    }
    const changes = diffSpecs(snapshot(library), snapshot(next))
    for (const [kind, subject, parameter] of [["invariant.changed", "loanLimit", "maxLoans"], ["timer.changed", "holdLapses", "holdDays"]] as const) {
      const found = changes.filter((c) => c.kind === kind && c.subject === subject)
      expect(found).toHaveLength(1)
      expect(found[0]!.detail).toMatch(new RegExp(`reads ${parameter}, which changed`))
    }
  })
})

/** Bound by the helpers registry in "follow the helpers registry transitively"; never called. */
declare const capOf: (m: { readonly tier: string }) => number
