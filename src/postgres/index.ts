/**
 * `ontic/postgres` — EXPERIMENTAL. The engine on Effect's `SqlClient`: load
 * the world, run the interpreter, write the change log back, in one locked
 * transaction; the startup policy (create, check, migrate or refuse); the
 * migrator and its dry run. Migrations are experimental: upgrade one version
 * at a time in production.
 *
 * Limits: the whole world is loaded per action and per migration step, under
 * one advisory lock per database (one action at a time per application).
 */
export {
  type ActionInput,
  Engine,
  EngineError,
  type EngineExecuted,
  engineLayer,
  type EngineOptions,
  type EngineShape,
  makeEngine,
  type OutboxEntry,
  type RunResult,
  scheduler
} from "./engine.ts"
export { DriverMissing, pgliteLayer, postgresLayer } from "./layers.ts"
export {
  applyMigration,
  createSchema,
  dryRunMigration,
  formatPlan,
  installWorld,
  isFreshDatabase,
  loadWorld,
  MigrationError,
  type MigrationOptions,
  type MigrationPlan,
  type MigrationStep,
  planMigration,
  startup,
  type StartupOptions,
  type StartupResult,
  type UnstampedAdapter,
  writeWorld
} from "./migrator.ts"
export { Storage, storageLayer, withStorage } from "./storage.ts"
