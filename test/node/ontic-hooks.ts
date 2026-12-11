/**
 * `node --import ./test/node/ontic-hooks.ts script.ts`: resolve `ontic` and
 * `ontic/*` to the sources (as vitest.config.ts does), so a script run under
 * plain Node loads the example spec without a built dist/.
 */
import { registerHooks } from "node:module"

const entries: Readonly<Record<string, string>> = {
  "ontic": "index.ts",
  "ontic/fingerprints": "fingerprints.ts",
  "ontic/sql": "sql/index.ts",
  "ontic/migrations": "migrations.ts",
  "ontic/postgres": "postgres/index.ts",
  "ontic/postgres/unstable": "postgres/unstable.ts",
  "ontic/cli": "cli/index.ts"
}

registerHooks({
  resolve: (specifier, context, next) => {
    const entry = entries[specifier]
    return entry ? { url: new URL(`../../src/${entry}`, import.meta.url).href, shortCircuit: true } : next(specifier, context)
  }
})
