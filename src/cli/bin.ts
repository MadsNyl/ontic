#!/usr/bin/env node
// @effect-diagnostics globalConsole:off
/** The `ontic` command. See main.ts for the commands. */
import { loadConfig } from "./config.ts"
import { flagsOf, runCli } from "./main.ts"

const USAGE: ReadonlyArray<readonly [string, string]> = [
  ["lint", "the ladder lint, migration coverage, snapshot and fingerprints"],
  ["scenarios", "play every scenario"],
  ["explore", "bounded model checker"],
  ["walk", "seeded random walks"],
  ["snapshot", "record this version (v<N>.json, fingerprints.json)"],
  ["diff [old] [new]", "classify what changed between two versions"],
  ["dump", "play the steps in --steps <file> (required) and write the world as JSON"],
  ["migrate", "bring a database to this version (--disposable needs --dry-run; --db wins over the URL variable)"],
  ["all", "lint, scenarios and explore"]
]

const argv = process.argv.slice(2)
const i = argv.indexOf("--config")
const configPath = i >= 0 ? argv[i + 1] : undefined
const rest = i >= 0 ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv
if (rest.includes("--help") || rest.includes("-h") || rest[0] === "help") {
  console.log(`ontic <command> [--config ontic.config.ts]\n`)
  for (const [command, what] of USAGE) {
    const flags = flagsOf(command.split(" ")[0]!)
    console.log(`  ${command}${flags ? ` [${flags}]` : ""}\n      ${what}`)
  }
  process.exit(0)
}
if (i >= 0 && (configPath === undefined || configPath.startsWith("--"))) {
  console.log(`✗ --config needs a value (--config <file>)\nnothing was run`)
  process.exit(1)
}
if (configPath !== undefined && configPath.trim() === "") {
  console.log(`✗ --config needs a value, not an empty one (--config <file>)\nnothing was run`)
  process.exit(1)
}
if (argv.indexOf("--config", i + 1) >= 0) {
  console.log(`✗ --config is given twice\nnothing was run`)
  process.exit(1)
}
try {
  const config = await loadConfig(configPath)
  process.exitCode = (await runCli(rest, config)) ? 0 : 1
} catch (e) {
  console.error(`ontic: ${e instanceof Error ? e.message : String(e)}`)
  process.exitCode = 1
}
