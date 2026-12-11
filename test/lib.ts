/** Everything the suites use, from every entry point (tests are not consumers; they see it all). */
import { Effect } from "effect"
import type { Ontology } from "../src/index.ts"
import { type DeliveryOptions, type EngineOptions, makeEngineWith } from "../src/postgres/engine.ts"

export * from "../src/index.ts"
export * from "../src/migrations.ts"
export * from "../src/sql/index.ts"
// The engine package's internals too (ontic/postgres exports a supported subset).
export * from "../src/postgres/engine.ts"
export * from "../src/postgres/migrator.ts"
export * from "../src/postgres/catalog.ts"
export * from "../src/postgres/layers.ts"
export * from "../src/postgres/storage.ts"
export * from "../src/fingerprints.ts"
export type { DeliveryControls, DeliveryMessage, DeliveryOptions, FlushResult } from "../src/postgres/unstable.ts"
export { Delivery, deliveringEngineLayer, makeDeliveringEngine } from "../src/postgres/unstable.ts"

/**
 * The engine with its (unstable) delivery controls in one object, as Rally's
 * suites used it: `deliver` and the worker options start the delivery worker;
 * `flush` and `replay` are there either way. Shadows `ontic/postgres`' makeEngine.
 */
export const makeEngine = (o: Ontology, options: EngineOptions & Partial<DeliveryOptions> = {}) =>
  Effect.map(makeEngineWith(o, options, options.deliver ? (options as DeliveryOptions) : undefined), ({ engine, delivery }) => ({ ...engine, ...delivery }))
