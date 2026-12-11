/**
 * `ontic/postgres/unstable` — NOT PUBLIC API. The outbox delivery worker.
 *
 * `emit`, the outbox table and its at-least-once semantics are core; this
 * worker is a reference implementation whose options and behaviour may
 * change in any release, including a patch. Use it to try delivery, or copy it.
 */
import { Context, Effect, Layer, type Scope } from "effect"
import type { SqlClient } from "effect/sql"
import type { Ontology } from "../define.ts"
import {
  type DeliveryControls,
  type DeliveryMessage,
  type DeliveryOptions,
  Engine,
  type EngineError,
  type EngineOptions,
  type EngineShape,
  type FlushResult,
  makeEngineWith
} from "./engine.ts"

export type { DeliveryControls, DeliveryMessage, DeliveryOptions, FlushResult }

/** Flush and replay of the delivering engine. */
export class Delivery extends Context.Service<Delivery, DeliveryControls>()("ontic/postgres/unstable/Delivery") {}

/** An engine with a delivery worker (one fiber, scoped to the engine). */
export const makeDeliveringEngine = (
  o: Ontology,
  options: EngineOptions & DeliveryOptions
): Effect.Effect<{ readonly engine: EngineShape; readonly delivery: DeliveryControls }, EngineError, SqlClient.SqlClient | Scope.Scope> =>
  makeEngineWith(o, options, options)

export const deliveringEngineLayer = (o: Ontology, options: EngineOptions & DeliveryOptions): Layer.Layer<Engine | Delivery, EngineError, SqlClient.SqlClient> =>
  Layer.effectContext(Effect.map(makeDeliveringEngine(o, options), ({ engine, delivery }) => Context.make(Engine, engine).pipe(Context.add(Delivery, delivery))))
