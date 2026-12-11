/**
 * Pre-publish review, Low 16: the README's quickstarts run as written (a
 * pure Interpreter one, and one on PGlite), and every link in it works from
 * the npm page (docs and the example are not in the tarball): absolute
 * GitHub URLs. package.json says where the repository, homepage and issues are.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const root = new URL("../", import.meta.url)
const readme = readFileSync(new URL("README.md", root), "utf8")
const blocks = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!)
const BASE = "https://github.com/MadsNyl/ontic"

/** Write a README block as a module under test/readme/ and import it (vitest resolves `ontic` to the sources). */
const run = async (name: string, code: string) => {
  const dir = new URL("readme/", import.meta.url)
  mkdirSync(dir, { recursive: true })
  const file = new URL(`${name}.ts`, dir)
  writeFileSync(file, code)
  return import(/* @vite-ignore */ file.href)
}

describe("the README (review L16)", () => {
  it("has a quickstart without a database that runs and is refused as it says", async () => {
    await run("tasks", blocks.find((b) => b.includes("export const tasks"))!)
    const pure = blocks.find((b) => b.includes("Interpreter.execute") && !b.includes("ontic/postgres"))
    expect(pure).toBeDefined()
    const logs: Array<unknown> = []
    const log = console.log
    console.log = (...args: Array<unknown>) => void logs.push(args.join(" "))
    try {
      await run("pure", pure!)
    } finally {
      console.log = log
    }
    expect(logs.join("\n")).toMatch(/Refused.*Nobody approves their own task/)
  })

  it("has a quickstart on PGlite that runs", async () => {
    await run("tasks", blocks.find((b) => b.includes("export const tasks"))!)
    const engine = blocks.find((b) => b.includes("ontic/postgres"))
    expect(engine).toBeDefined()
    const logs: Array<unknown> = []
    const log = console.log
    console.log = (...args: Array<unknown>) => void logs.push(args.join(" "))
    try {
      await run("engine", engine!)
    } finally {
      console.log = log
    }
    expect(logs.join("\n")).toMatch(/Nobody approves their own task/)
  }, 60_000)

  it("links only to absolute URLs, the repository's at v0.1.0", () => {
    const links = [...readme.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]!)
    expect(links.filter((l) => !/^https?:\/\//.test(l))).toEqual([])
    for (const l of links.filter((x) => x.startsWith(BASE))) expect(l).toMatch(new RegExp(`^${BASE}/(blob|tree)/v0\\.1\\.0/`))
    expect(links.some((l) => l.startsWith(`${BASE}/blob/v0.1.0/docs/`))).toBe(true)
  })

  it("package.json names the repository, homepage and issue tracker", () => {
    const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as Record<string, unknown>
    expect(pkg["repository"]).toEqual({ type: "git", url: `git+${BASE}.git` })
    expect(pkg["homepage"]).toBe(`${BASE}#readme`)
    expect(pkg["bugs"]).toEqual({ url: `${BASE}/issues` })
  })
})
