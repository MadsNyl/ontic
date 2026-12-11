import { defineConfig } from "ontic/cli"
import { library, migrations } from "./src/index.ts"

export default defineConfig({
  spec: library,
  migrations,
  snapshots: "./snapshots",
  database: { pglite: "./data" },
  storage: { prefix: "library" },
  clock: "virtual",
  explore: { seed: "tiny", depth: 8 }
})
