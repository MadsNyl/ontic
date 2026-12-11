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

## Storage names

One prefix names everything Ontic owns in the database: `<prefix>_meta`
(stamp, clock, id sequence, migration records), `<prefix>_timers` (the
pending schedule), `<prefix>_outbox`, the trigger function
`<prefix>_append_only()`, temporary names during migrations and the comment
marking versioned checks. The advisory lock key is derived from the prefix
unless given. Two applications can share a database when their prefixes (and
so their lock keys) differ and their entity tables do not collide; to keep an
application in its own Postgres schema, set `search_path` on its connection.

## Clocks and timers

**Wall clock** (`clock: "wall"`): time is Effect's `Clock`, never earlier
than the stored high-water mark. The contract:

- every engine transaction first fires the timers due by now, in the same
  transaction, so an overdue timer never loses to an action (`RunResult.timers`
  reports them);
- a timer no action reaches fires when something calls `engine.tick`. Run
  `scheduler(engine)` in a fiber (it ticks, then sleeps until
  `engine.nextDeadline` or at most a minute), or call `tick` on your own
  schedule, from one process or several (the lock serialises them);
- `engine.advance` is refused.

**Virtual clock** (`clock: "virtual"`): time is stored in the database and
moves only with `engine.advance(to | "next" | { by })`, firing everything due
on the way; `tick` retries what is overdue at the stored time.

## The delivery worker (unstable)

`ontic/postgres/unstable` adds a worker that delivers committed outbox
messages at least once: one fiber per engine, outside every transaction,
claiming one message at a time with a token and a renewed lease, backing off
on failure and setting a message aside after `maxAttempts`. It is a reference
implementation, not public API in 0.1.0. Without it, messages wait in the
outbox for your own delivery (`engine.outbox` lists them).

## The CLI

`ontic` reads `ontic.config.ts` (or `--config <file>`), loaded through Node's
type stripping:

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
| `ontic explore [--seed s] [--depth n] [--samples n]` | the bounded model checker |
| `ontic walk [--seed s] [--walks n] [--length n]` | seeded random walks |
| `ontic snapshot [--accept-code-changes]` | record `v<N>.json` and `fingerprints.json`; refuses to rewrite a recorded version or to record code changed without a revision |
| `ontic diff [old] [new] [--raw]` | classify what changed between two versions |
| `ontic dump --seed s --steps f --out o` | play steps and write the world as JSON (fixtures) |
| `ontic migrate [--dry-run [--disposable]] [--db dir]` | bring the database (the URL variable, else the PGlite directory) to this version |

The commands exit non-zero on any error.
