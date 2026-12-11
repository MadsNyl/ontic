#!/usr/bin/env node
// @effect-diagnostics globalConsole:off
/** The `ontic` command. See main.ts for the commands. */
import { loadConfig } from "./config.ts"
import { runCli } from "./main.ts"

const argv = process.argv.slice(2)
const i = argv.indexOf("--config")
const configPath = i >= 0 ? argv[i + 1] : undefined
const rest = i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv
if (rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") {
  console.log(`ontic <command> [--config ontic.config.ts]

  lint                               the ladder lint, migration coverage, snapshot and fingerprints
  scenarios                          play every scenario
  explore [--seed s] [--depth n]     bounded model checker
  walk [--seed s] [--walks n]        seeded random walks
  snapshot [--accept-code-changes]   record this version (v<N>.json, fingerprints.json)
  diff [old] [new] [--raw]           classify what changed between two versions
  dump --seed s --steps f --out o    play steps and write the world as JSON
  migrate [--dry-run [--disposable]] [--db dir]   bring a database to this version`)
  process.exit(0)
}
try {
  const config = await loadConfig(configPath)
  process.exitCode = (await runCli(rest, config)) ? 0 : 1
} catch (e) {
  console.error(`ontic: ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
}
