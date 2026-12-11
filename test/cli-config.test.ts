/**
 * Adoption feedback D and G (Snaddr): `ontic lint` asks for snapshots only
 * when the spec is versioned (migrations configured, snapshots recorded, or
 * --strict / requireSnapshots); explore and walk limits come from the config
 * (`explore.maxStates`, `walks`, `length`) and flags.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { type LoadedConfig, loadConfig } from "../src/cli/config.ts"
import { runCli } from "../src/cli/main.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let config: LoadedConfig
beforeAll(async () => {
  config = await loadConfig(join(root, "examples/library/ontic.config.ts"))
})
afterEach(() => vi.restoreAllMocks())

const ontic = async (argv: ReadonlyArray<string>, overrides: Partial<LoadedConfig> = {}) => {
  const lines: Array<string> = []
  vi.spyOn(console, "log").mockImplementation((...args: Array<unknown>) => void lines.push(args.map(String).join(" ")))
  const ok = await runCli(argv, { ...config, ...overrides })
  return { ok, out: lines.join("\n") }
}
const unversioned = (): Partial<LoadedConfig> => ({ migrations: [], snapshotDir: mkdtempSync(join(tmpdir(), "ontic-unversioned-")) })

describe("lint without versioning (feedback D)", () => {
  it("passes a spec with no migrations and no snapshots, saying the snapshot checks were skipped", async () => {
    const r = await ontic(["lint"], unversioned())
    expect(r.out).toMatch(/snapshot checks skipped/)
    expect(r.ok).toBe(true)
  })
  it("--strict requires the snapshot anyway", async () => {
    const r = await ontic(["lint", "--strict"], unversioned())
    expect(r.out).toMatch(/no snapshot of v2/)
    expect(r.ok).toBe(false)
  })
  it("requireSnapshots in the config requires it too", async () => {
    expect((await ontic(["lint"], { ...unversioned(), requireSnapshots: true })).ok).toBe(false)
  })
  it("configured migrations require the snapshots", async () => {
    const r = await ontic(["lint"], { snapshotDir: mkdtempSync(join(tmpdir(), "ontic-unversioned-")) })
    expect(r.out).toMatch(/no snapshot of v2/)
    expect(r.ok).toBe(false)
  })
})

describe("explore and walk limits (feedback G)", () => {
  it("explore.maxStates in the config bounds the search", async () => {
    const r = await ontic(["explore", "--depth", "9"], { explore: { seed: "tiny", maxStates: 40 } })
    expect(r.out).toMatch(/: (4\d|50) states.*\(truncated\)/)
  })
  it("--max-states overrides it", async () => {
    const r = await ontic(["explore", "--depth", "9", "--max-states", "25"], { explore: { seed: "tiny", maxStates: 40 } })
    expect(r.out).toMatch(/: 2\d states.*\(truncated\)/)
  })
  it("walks and length come from the config", async () => {
    const r = await ontic(["walk"], { explore: { seed: "tiny", walks: 3, length: 5 } })
    expect(r.out).toMatch(/random seed=tiny depth=5:/)
    const transitions = Number(/(\d+) transitions/.exec(r.out)![1])
    expect(transitions).toBeLessThanOrEqual(15)
  })
})
