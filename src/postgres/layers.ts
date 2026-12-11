/**
 * Database layers for the engine: Postgres (`@effect/sql-pg`) and PGlite
 * (`@effect/sql-pglite`, with the `btree_gist` extension the generated
 * exclusion constraints need). Both drivers are optional peer dependencies,
 * loaded only when a layer is built, so an application installs the one it
 * uses; a missing one fails the layer with `DriverMissing`. Any other
 * `SqlClient` layer for Postgres works too.
 */
import { Effect, Layer, Redacted, Schema } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

/** An optional driver package is not installed (or cannot be loaded). */
export class DriverMissing extends Schema.TaggedError<DriverMissing>()("DriverMissing", {
  driver: Schema.String,
  message: Schema.String
}) {}

const load = <A>(driver: string, install: string, load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: (e) => new DriverMissing({ driver, message: `${driver} could not be loaded (${e instanceof Error ? e.message : String(e)}): install ${install}` })
  })

/** PGlite in memory, or in `dataDir`. Needs `@effect/sql-pglite@4.2.1` and `@electric-sql/pglite@0.5.17`. */
export const pgliteLayer = (options: { readonly dataDir?: string } = {}): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError | DriverMissing> =>
  Layer.unwrap(Effect.map(
    load("@effect/sql-pglite", "@effect/sql-pglite@4.2.1 @electric-sql/pglite@0.5.17", () => Promise.all([import("@effect/sql-pglite"), import("@electric-sql/pglite/contrib/btree_gist")])),
    ([{ PgliteClient }, { btree_gist }]) =>
      PgliteClient.layer({ extensions: { btree_gist }, ...(options.dataDir ? { dataDir: options.dataDir } : {}) }) as Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
  ))

/** Postgres at `url`. Needs `@effect/sql-pg@4.2.1`. */
export const postgresLayer = (url: string): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError | DriverMissing> =>
  Layer.unwrap(Effect.map(
    load("@effect/sql-pg", "@effect/sql-pg@4.2.1", () => import("@effect/sql-pg")),
    ({ PgClient }) => PgClient.layer({ url: Redacted.make(url) }) as Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
  ))
