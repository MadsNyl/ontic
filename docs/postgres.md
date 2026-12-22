# The Postgres engine and the CLI

**Status: experimental.** `ontic/postgres` runs a spec on Postgres 16 or
PGlite 0.5. It is tested by the interpreter-conformance suites, a seeded
upgrade matrix and catalog parity checks, not yet in production.

## What an action does

Every engine call runs in one transaction under the application's advisory
lock: check that the database is still at the version this engine runs, load
the whole world, run the interpreter, write the changes back (updates first,
then inserts), store the outbox messages, the id sequence and the timer
schedule. Postgres then checks the generated constraints, some of them
deferred to commit.

## Startup

`makeEngine(spec, options)` decides, under the lock and from the stamp in the
meta table and every table any known version had:

| The database holds | The engine |
|---|---|
| nothing (no stamp, no rows) | creates the schema and stamps the version; seeds it only if `seed` is given |
| the current version, with its hash | starts, unless the stored data breaks a rule (`allowBrokenData` starts anyway and logs it) |
| an older version with the hash the history has for it, and a valid path | migrates (see [Migrations](migrations.md)), then starts |
| no stamp, but data an `adopt` adapter recognises | stamps it as that version, then as above |
| anything else | refuses to start, saying why; nothing is ever rebuilt over data |

Every later transaction checks the stamp again, so an engine refuses to write
once another process has migrated the database.

### A role that may only read and write rows

Where the application's database role may not change the schema (no CREATE
on the schema, owns no table), give it `startup: "check"` and run the
migration as a separate step, as the role that owns the schema, with an
engine on the default `startup: "apply"` (or `ontic migrate`, which creates
the schema on an empty database the same way). The `check`
engine runs no DDL: it starts only on data stamped with the current version,
and refuses an empty database, older data and unstamped data, saying to run
the `apply` step first. Grant the application's role `USAGE` on the schema,
`SELECT, INSERT, UPDATE, DELETE` on the tables and `USAGE, SELECT` on the
sequences, for example with `ALTER DEFAULT PRIVILEGES FOR ROLE <owner>`.

## Options

| Option | Default | |
|---|---|---|
| `history` | the current version only | snapshots and migrations (`loadHistory(dir, migrations)` from `ontic/cli` reads a snapshot directory) |
| `clock` | `"wall"` | or `"virtual"` (below) |
| `seed` | none | seed an empty database with this seed |
| `allowReset` | false | enables `engine.reset(seed)`: truncate and reseed, a demo's operation |
| `newId` | `<entity>-<seq>` | ids for new rows, e.g. `() => crypto.randomUUID()` |
| `storage` | the `Storage` reference (prefix `ontic`) | `{ prefix, lockKey }` |
| `adopt` | none | an `UnstampedAdapter` for data written before Ontic stamped it |
| `allowBrokenData` | false | start on current-version data that breaks a rule |
| `startup` | `"apply"` | `"check"`: run no DDL, and start only on data already at the current version (above) |

## Storage names

One prefix names everything Ontic owns in the database: `<prefix>_meta`
(stamp, clock, id sequence, lock key, migration records), `<prefix>_timers`
(the pending schedule), `<prefix>_outbox`, `<prefix>_row_seq` (the order
rows were created in, kept in every entity table's `created_seq`), the
trigger function `<prefix>_append_only()`, the indexes behind unique and
no-overlap rules (`<prefix>_<rule>`: index names are schema-wide), temporary
names during migrations and the comment marking versioned checks. Every
identifier in the generated SQL is quoted, and `sqlFindings` (`ontic/sql`)
reports names that would collide or that Postgres would truncate (63 bytes);
the engine refuses to start on such a spec.

The advisory lock key is the 53-bit hash of the prefix unless given. A
database records the key it was created with, and refuses an engine or a
migration configured with another: two keys would not exclude each other.
Two applications can share a database (or a schema) when their prefixes, and
so their lock keys, differ and their entity tables do not collide; to keep an
application in its own Postgres schema, set `search_path` on its connection.

Unique and no-overlap rules are constraints Ontic marks as its own (a
COMMENT, `<prefix>:rule`). A stamped database whose bookkeeping is not in
0.1.0's format (no recorded `lock_key`, no `<prefix>_row_seq`, an entity
table without `created_seq`, a rule constraint missing or without the
marker) was created by the unreleased pre-0.1.0 preview, which 0.1.0 does not
upgrade: startup and `ontic migrate` refuse it, in every mode, before
anything changes. Recreate it, or adopt its data (see
[Migrations](migrations.md#adopting-unstamped-data)). The check reads the
catalog only.

Ontic never drops or empties what it does not own: an unstamped database
that already has tables of the spec's names is refused unless they are
exactly a fresh install (then kept), and `reset` truncates exactly the
spec's tables and the outbox, without CASCADE. That comparison, like the one
before adopting unstamped data, builds a fresh install in a scratch schema
inside the transaction, so it needs CREATE on the database (see
[Limits](limits.md#permissions)).

## Clocks and timers

**Wall clock** (`clock: "wall"`, the default): time is Effect's `Clock`,
never earlier than the stored high-water mark (the latest time something was
written at). **Virtual clock** (`clock: "virtual"`): time is stored in the
database and moves only with `advance`.

| Method | Wall clock | Virtual clock |
|---|---|---|
| `now` | the later of `Clock` and the stored mark; a read | the stored clock; a read |
| `snapshot` | the persisted world at `now`, and `due`: the timers due by then. Fires nothing, writes nothing | the same, at the stored clock |
| `explain`, `available` | judged on the persisted world at `now`; due timers do not fire, so when `due` is not empty the next `run` may answer differently | judged at the stored clock |
| `run` | fires the timers due by `now` first, then the action, in one transaction; `RunResult.timers` reports both what fired and what is stuck | the action at the stored clock |
| `execute` | `run`, failing with `Refused`, `LedgerViolation` or `ActionCrashed` (as `Interpreter.execute` does) instead of returning a refused outcome; timers that fired first are committed as with `run` | the same |
| `tick` | fires what is due by `now`; writes nothing when nothing fires | retries what is overdue at the stored clock |
| `advance` | refused | moves the clock to `to`, the next deadline (`"next"`), or `{ by }`, firing everything due on the way |
| `nextDeadline` | the earliest deadline in the stored schedule (kept by every commit), possibly in the past (overdue or stuck work); no timer code runs | the same |
| `reset` (with `allowReset`) | empties the spec's tables and the outbox and loads a seed; the clock keeps its mark | the same; the clock moves to the seed's `now` |
| `outbox` | the stored messages; a read | the same |

Due work that cannot run (a timer none of whose actions passes, or more
than 10,000 occurrences in one go) does not hold anything up: the action
runs, the stuck timers are reported in `RunResult.timers.stuck` (and by
`tick`), and they stay due until a later transaction can fire them.

A timer no action reaches fires when something calls `tick`. Run
`scheduler(engine)` in a fiber: it ticks, logs stuck work (and passes each
tick's report to `onTick`), then sleeps until `nextDeadline` or at most
`maxWait` (default a minute); when work stays due it backs off (one second,
doubling up to `maxWait`) instead of spinning. It refuses a virtual-clock
engine. Or call `tick` on your own schedule, from one process or several
(the lock serialises them).

## The delivery worker (unstable)

`ontic/postgres/unstable` adds a worker that delivers committed outbox
messages at least once: one fiber per engine, outside every transaction,
claiming one message at a time with a token and a renewed lease, backing off
on failure and setting a message aside after `maxAttempts`. It is a reference
implementation, not public API in 0.1.0. Without it, messages wait in the
outbox for your own delivery (`engine.outbox` lists them).

## The CLI

`ontic` reads `ontic.config.ts` (or `--config <file>`). Node loads it
directly, through its built-in type stripping (Node 22.18 or later), so the
config and every module it imports must be TypeScript Node can run as it
is: erasable syntax only (no `enum`, `namespace`, parameter properties or
`import x = require(...)`), relative imports with their `.ts` extension, and
packages that resolve from the config's directory. A plain `ontic.config.js`
works too.

```ts
import { defineConfig } from "ontic/cli"
import { library, migrations } from "./src/index.ts"

export default defineConfig({
  spec: library,
  migrations,
  snapshots: "./snapshots",                         // v<N>.json and fingerprints.json
  database: { urlEnv: "DATABASE_URL", pglite: "./data" },
  storage: { prefix: "library" },
  clock: "virtual",
  explore: { seed: "tiny", depth: 8 }
})
```

| Command | Does |
|---|---|
| `ontic lint` | the ladder lint; then the snapshot directory (every file checked against the format and its hash first), this version's snapshot, the fingerprints, every migration's coverage |
| `ontic scenarios` | play every scenario |
| `ontic explore [--seed s] [--depth n] [--samples n] [--internal]` | the bounded model checker; `--internal` also tries the actions only the system runs, as System |
| `ontic walk [--seed s] [--walks n] [--length n] [--internal]` | seeded random walks |
| `ontic snapshot [--accept-code-changes]` | record `v<N>.json` and `fingerprints.json`; refuses to rewrite a recorded version or to record code changed without a revision |
| `ontic diff [old] [new] [--raw]` | classify what changed between two versions |
| `ontic dump --seed s --steps f --out o` | play steps and write the world as JSON (fixtures) |
| `ontic migrate [--dry-run [--disposable]] [--db dir]` | bring the database (`--db`, else the URL variable, else the config's PGlite directory) to this version; on an empty database, create its schema as the engine's `startup: "apply"` does |

The commands exit non-zero on any error, and check every argument before they
open a database: a flag's value is never empty, and a count (`--depth`,
`--max`, `--walks`, ...) is a whole number from 1 up, in plain digits.
`ontic migrate` uses `--db` when given, else the URL variable, else the
config's PGlite directory, and says which. On a PGlite directory, it reads
the `postmaster.pid` first. When the file says the directory is open, every
mode (the apply, the dry run, the disposable dry run) refuses before opening
it: the file names a running process; or it holds `-42`, the placeholder
PGlite writes while any process has the directory open (it names no process,
so it cannot be told from a file a crashed process left behind); or it cannot
be read or names no process. Stop the process that uses the directory; remove
the file only when you are sure nothing has it open. A file naming a process
that is no longer running was left behind: every mode warns and goes ahead
(the disposable dry run copies the directory, after checking it again once
copied).
