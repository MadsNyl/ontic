// Run under Node by spec-hash.test.ts (with --import ./ontic-hooks.ts): the library's fingerprints as Node computes them.
import { fingerprints, toolchainMark } from "../../src/fingerprints.ts"
import { library } from "../../examples/library/src/index.ts"

process.stdout.write(JSON.stringify({ toolchain: toolchainMark(), recorded: fingerprints(library) }))
