/**
 * `ontic/cli`: the config the `ontic` command reads, and the pieces it is
 * made of (Node only).
 */
export { at, defineConfig, type LoadedConfig, loadConfig, loadHistory, type OnticConfig, readSnapshots } from "./config.ts"
export { runCli } from "./main.ts"
