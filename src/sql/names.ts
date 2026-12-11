/**
 * The names Ontic gives its own objects in a database: the bookkeeping
 * tables, the append-only trigger function, temporary names used while
 * migrating, the marker on its versioned checks, and the advisory lock.
 *
 * All of them derive from one prefix (default `ontic`), so two applications
 * can share a database (or a schema) as long as their prefixes differ.
 * Entity tables are named after the entities (`snake_case`); to keep an
 * application in its own Postgres schema, set the connection's `search_path`:
 * every statement works in `current_schema()`.
 */
import { contentHash } from "../version.ts"

export interface StorageConfig {
  /** Prefix of the bookkeeping tables (`<prefix>_meta`, `<prefix>_timers`, `<prefix>_outbox`) and every other name Ontic owns. Default `ontic`. */
  readonly prefix?: string
  /**
   * The advisory lock every engine transaction and migration takes. Default:
   * derived from the prefix, so applications with different prefixes never
   * share a lock. Two engines of the same application must use the same key.
   */
  readonly lockKey?: number
}

export interface Names {
  readonly prefix: string
  /** `<prefix>_meta`: the version stamp, the virtual clock, the id sequence, migration records. */
  readonly meta: string
  /** `<prefix>_timers`: when each pending timer is due, after the last commit. */
  readonly timers: string
  /** `<prefix>_outbox`: messages for services, written in the action's transaction. */
  readonly outbox: string
  /** `<prefix>_row_seq`: the sequence every entity table's `created_seq` (the order rows were created in) is drawn from. */
  readonly rowSequence: string
  /** The trigger function that refuses updates and deletes of append-only rows. */
  readonly appendOnlyFunction: string
  /** The comment marking a unique or no-overlap rule's constraint as Ontic's (`<prefix>:rule`). */
  readonly ruleMark: string
  /** The comment marking a CHECK as the engine's own versioned NOT NULL check. */
  readonly versionedNotNull: string
  /** A temporary table name used while renaming tables that trade names. */
  readonly tempTable: (n: number) => string
  /** A temporary column name used while renaming columns that trade names. */
  readonly tempColumn: (n: number) => string
  /** The schema-wide name of an index-backed rule (unique, no-overlap): `<prefix>_<rule>`. */
  readonly indexName: (rule: string) => string
  /** The name of a disposable copy of database `db` for a dry run. */
  readonly dryRunDatabase: (db: string, suffix: string) => string
  readonly lockKey: number
  /**
   * A lock fixed by the prefix alone, taken while a database's lock key is
   * registered or checked: engines configured with different keys (which
   * would not exclude each other) still serialise on it there.
   */
  readonly bootstrapLockKey: number
}

export const DEFAULT_PREFIX = "ontic"

/** The lock key a prefix gets when none is given: the whole (53-bit) content hash of the prefix. */
export const lockKeyOf = (prefix: string): number => Number.parseInt(contentHash(`ontic-lock:${prefix}`), 16)

export const DEFAULT_LOCK_KEY = lockKeyOf(DEFAULT_PREFIX)

const cache = new Map<string, Names>()

/** The names for a storage configuration (validated: the prefix is a plain lower-case identifier). */
export const names = (config: StorageConfig = {}): Names => {
  const prefix = config.prefix ?? DEFAULT_PREFIX
  const lockKey = config.lockKey ?? lockKeyOf(prefix)
  const key = `${prefix}:${lockKey}`
  const hit = cache.get(key)
  if (hit) return hit
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(prefix)) throw new Error(`Storage prefix ${JSON.stringify(prefix)} must be a lower-case identifier (a-z, 0-9, _), at most 31 characters`)
  if (!Number.isSafeInteger(lockKey)) throw new Error(`Storage lockKey ${lockKey} must be an integer`)
  const out: Names = {
    prefix,
    meta: `${prefix}_meta`,
    timers: `${prefix}_timers`,
    outbox: `${prefix}_outbox`,
    rowSequence: `${prefix}_row_seq`,
    appendOnlyFunction: `${prefix}_append_only`,
    versionedNotNull: `${prefix}:versioned-not-null`,
    ruleMark: `${prefix}:rule`,
    tempTable: (n) => `__${prefix}_table_${n}`,
    tempColumn: (n) => `__${prefix}_rename_${n}`,
    indexName: (rule) => `${prefix}_${rule}`,
    dryRunDatabase: (db, suffix) => `${db}_${prefix}_dry_${suffix}`,
    lockKey,
    bootstrapLockKey: lockKeyOf(`bootstrap:${prefix}`)
  }
  cache.set(key, out)
  return out
}
