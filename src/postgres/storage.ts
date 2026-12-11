/**
 * Which names the engine and the migrator use in the database (see
 * `ontic/sql`'s `names`). A `Context.Reference`: without it everything uses
 * the default prefix `ontic`; provide it to change the prefix or the lock key.
 *
 * ```ts
 * applyMigration(spec, history).pipe(withStorage({ prefix: "shop", lockKey: 42 }))
 * ```
 */
import { Context, Effect, Layer } from "effect"
import { type Names, names, type StorageConfig } from "../sql/names.ts"

export const Storage: Context.Reference<Names> = Context.Reference<Names>("ontic/postgres/Storage", { defaultValue: () => names() })

/** Run `effect` with these storage names. */
export const withStorage = (config: StorageConfig) => <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Storage, names(config))

/** A layer setting the storage names for everything built on it. */
export const storageLayer = (config: StorageConfig): Layer.Layer<never> => Layer.succeed(Storage, names(config))
