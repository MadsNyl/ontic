/** Layer 5: Invariants. Rules over the whole world, checked before every commit (and by the model checker). */
import { builders } from "ontic"
import type { Entities, R } from "./03-relations.ts"
import { parameters } from "./06-policy.ts"

const { invariant } = builders<Entities>()

/** Loans still running (open or overdue). */
export const running = (l: R["Loan"]) => l.state === "Open" || l.state === "Overdue"

/** How many running loans a member may have, by tier. */
export const limitOf = (m: R["Member"]) => (m.tier === "Plus" ? parameters.maxLoansPlus : parameters.maxLoans)

export const invariants = [
  invariant({
    name: "lentCopyHasOneRunningLoan",
    description: "A copy on loan has exactly one running loan, to its borrower.",
    over: "Copy",
    whenStates: ["OnLoan"],
    holds: (c, w) => {
      const loans = w.where("Loan", (l) => l.copy === c.id && running(l))
      return (loans.length === 1 && loans[0]!.member === c.borrower) || `copy ${c.barcode} is on loan but has ${loans.length} running loan(s) to its borrower`
    }
  }),
  invariant({
    name: "borrowerOnlyWhileLent",
    description: "A copy names a borrower exactly while it is on loan.",
    over: "Copy",
    holds: (c) => (c.borrower !== undefined) === (c.state === "OnLoan") || `copy ${c.barcode} is ${c.state} with borrower ${String(c.borrower)}`
  }),
  invariant({
    name: "loanLimit",
    description: "A member has at most maxLoans running loans (maxLoansPlus on the Plus tier).",
    over: "Member",
    uses: ["maxLoans", "maxLoansPlus"],
    revision: 2,
    holds: (m, w) => w.where("Loan", (l) => l.member === m.id && running(l)).length <= limitOf(m) || `${m.name} has more than ${limitOf(m)} loans`
  }),
  invariant({
    name: "readyHoldReservesItsCopy",
    description: "A ready hold's copy waits at the desk.",
    over: "Hold",
    whenStates: ["Ready"],
    holds: (h, w) => w.must("Copy", h.copy).state === "Reserved" || `hold ${h.id} is ready but its copy is ${w.must("Copy", h.copy).state}`
  }),
  invariant({
    name: "reservedCopyHasOneReadyHold",
    description: "A reserved copy has exactly one ready hold.",
    over: "Copy",
    whenStates: ["Reserved"],
    holds: (c, w) => w.where("Hold", (h) => h.copy === c.id && h.state === "Ready").length === 1 || `copy ${c.barcode} is reserved without exactly one ready hold`
  }),
  invariant({
    name: "suspendedMembersHoldNothing",
    description: "A suspended member has no waiting or ready holds.",
    over: "Member",
    whenStates: ["Suspended"],
    holds: (m, w) => w.where("Hold", (h) => h.member === m.id && (h.state === "Waiting" || h.state === "Ready")).length === 0 || `${m.name} is suspended but still holds copies`
  })
]
