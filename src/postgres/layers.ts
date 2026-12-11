/**
 * Database layers for the engine: Postgres (`@effect/sql-pg`) and PGlite
 * (`@effect/sql-pglite`, with the `btree_gist` extension the generated
 * exclusion constraints need). Both drivers are optional peer dependencies,
 * loaded only when a layer is built, so an application installs the one it uses.
 * Any other `SqlClient` layer for Postgres works too.
 */
import { Effect, Layer, Redacted } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

/** PGlite in memory, or in `dataDir`. Needs `@effect/sql-pglite` and `@electric-sql/pglite`. */
export const pgliteLayer = (options: { readonly dataDir?: string } = {}): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> =>
  Layer.unwrap(Effect.promise(async () => {
    const [{ PgliteClient }, { btree_gist }] = await Promise.all([import("@effect/sql-pglite"), import("@electric-sql/pglite/contrib/btree_gist")])
    return PgliteClient.layer({ extensions: { btree_gist }, ...(options.dataDir ? { dataDir: options.dataDir } : {}) }) as Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
  }))

/** Postgres at `url`. Needs `@effect/sql-pg`. */
export const postgresLayer = (url: string): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> =>
  Layer.unwrap(Effect.promise(async () => {
    const { PgClient } = await import("@effect/sql-pg")
    return PgClient.layer({ url: Redacted.make(url) }) as Layer.Layer<SqlClient.SqlClient, SqlError.SqlError>
  }))
