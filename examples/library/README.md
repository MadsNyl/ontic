# Example: a lending library

A small spec that uses every layer of Ontic: members borrow copies of books,
queue (hold) copies that are out, and are fined when late. It is at version 2;
version 1 exists only as its snapshot (`snapshots/v1.json`) and a recorded v1
world (`fixtures/v1-world.json`), as an old version does in a real project.
The commit history of this folder shows the change from v1 to v2.

| Layer | Here |
|---|---|
| 1 Glossary | `src/01-glossary.ts`: every word, with synonyms and labels |
| 2 Taxonomy | `src/02-taxonomy.ts`: roots, copy kinds under `Copy` |
| 3 Relations | `src/03-relations.ts`: Member, Book, Copy, Loan, Hold, Fine (append-only) |
| 4 Constraints | `src/04-constraints.ts`: unique, ordered, noOverlap, disjoint |
| 5 Invariants | `src/05-invariants.ts`: six rules over the whole world |
| 6 Behaviour | `src/06-*.ts`: actions, guards with typed refusals, cascades, two timers, a Notice service, policy parameters |
| 7 Scenarios | `src/07-scenarios.ts`: two seeds, nine stories |
| Migrations | `src/08-migrations.ts`: v1 → v2 (a rename, a state mapping, two backfills, one of them on the append-only ledger) |

From the repository root, after `pnpm build`:

```sh
cd examples/library
node ../../dist/cli/bin.js lint          # the ladder lint, migration coverage, snapshots, fingerprints
node ../../dist/cli/bin.js scenarios     # the nine stories
node ../../dist/cli/bin.js explore       # model check the tiny seed to depth 8
node ../../dist/cli/bin.js diff 1 2      # what changed, classified

node scripts/install-v1.ts               # a PGlite database (./data) holding the v1 world
node ../../dist/cli/bin.js migrate --dry-run               # the plan, applied and rolled back
node ../../dist/cli/bin.js migrate --dry-run --disposable  # applied for real on a copy
node ../../dist/cli/bin.js migrate                         # apply
```

In an application, `ontic` is a dependency and the commands are `npx ontic lint` and so on.
The config is `ontic.config.ts`. Rally (https://github.com/MadsNyl/rally) is the large case study.
