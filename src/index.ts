/**
 * Ontic: an ontology-first DSL on Effect. A spec is a ladder of layers
 * (glossary → taxonomy → relations → constraints → invariants → behaviour →
 * scenarios); everything here reads, checks or runs one.
 *
 * Stable. Migrations are experimental and live in `ontic/migrations`; the
 * Postgres engine in `ontic/postgres`.
 */
export * from "./define.ts"
export * from "./fields.ts"
export * from "./interpreter.ts"
export * from "./rules.ts"
export * from "./world.ts"
export * from "./explore.ts"
export * from "./lint.ts"
export * from "./scenarios.ts"
export * from "./describe.ts"
export * from "./export.ts"
export * from "./testgen.ts"
export * from "./refusals.ts"
export * from "./schema.ts"
export * from "./inputs.ts"
export * as Interpreter from "./run.ts"
export { ActionCrashed, LedgerViolation, Refused, servicesAt, type ServiceHistory, ViolationSchema, type ActionError } from "./run.ts"
export * from "./version.ts"
