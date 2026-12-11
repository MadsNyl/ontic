/**
 * Migrations: how data written under one version becomes data of the next.
 * `ontic diff 1 2` lists what changed; `ontic lint` fails until every change
 * that needs data, or could be a rename, is covered here.
 */
import { migration } from "ontic/migrations"
import type { R } from "./03-relations.ts"

export const migrations = [
  migration({
    from: 1,
    to: 2,
    description: "Member tiers; loans say dueAt; expired holds are called lapsed; fines carry a reason",
    rename: { Loan: { due: "dueAt" } },
    mapStates: { Hold: { Expired: "Lapsed" } },
    backfill: {
      // Every backfill of this step reads the world as v1 left it, renamed (loans already say dueAt).
      Member: { tier: (m, w) => (w.where("Loan", (l: R["Loan"]) => l.member === m.id).length >= 2 ? "Plus" : "Standard") },
      // Fines are append-only: stored v1 rows keep their form and get this when read.
      Fine: { reason: () => "Overdue" }
    }
  })
]
