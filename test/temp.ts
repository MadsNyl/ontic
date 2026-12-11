/**
 * Temp directories for tests: each is removed when the test that made it
 * ends, or, when made outside a test (a `beforeAll`), when its file ends. The
 * global setup (test/global-setup.ts) points the run at its own temp root and
 * fails the run if anything is left in it.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, onTestFinished } from "vitest"

const made = new Set<string>()
const remove = (dir: string) => {
  rmSync(dir, { recursive: true, force: true })
  made.delete(dir)
}
afterAll(() => {
  for (const dir of [...made]) remove(dir)
})

export const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.add(dir)
  try {
    onTestFinished(() => remove(dir))
  } catch {
    // Made outside a test: removed when the file ends.
  }
  return dir
}
