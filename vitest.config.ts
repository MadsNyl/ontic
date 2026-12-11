import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

// Tests and the example import `ontic`; both resolve to the sources, so one copy of the library is loaded.
const src = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      { find: /^ontic$/, replacement: src("index.ts") },
      { find: /^ontic\/fingerprints$/, replacement: src("fingerprints.ts") },
      { find: /^ontic\/sql$/, replacement: src("sql/index.ts") },
      { find: /^ontic\/migrations$/, replacement: src("migrations.ts") },
      { find: /^ontic\/postgres$/, replacement: src("postgres/index.ts") },
      { find: /^ontic\/postgres\/unstable$/, replacement: src("postgres/unstable.ts") },
      { find: /^ontic\/cli$/, replacement: src("cli/index.ts") }
    ]
  },
  test: {
    include: ["test/**/*.test.ts"],
    // A temp root per run, checked to be empty at the end (test/global-setup.ts).
    globalSetup: ["test/global-setup.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000
  }
})
