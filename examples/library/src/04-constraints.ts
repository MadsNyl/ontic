/** Layer 4: Constraints. Each also becomes a database rule where SQL can say it. */
import type { Constraint } from "ontic"

export const constraints: ReadonlyArray<Constraint> = [
  { kind: "unique", name: "barcodeIsUnique", entity: "Copy", fields: ["barcode"], message: "Another copy has this barcode" },
  { kind: "unique", name: "oneOpenLoanPerCopy", entity: "Loan", fields: ["copy"], whenStates: ["Open", "Overdue"], message: "The copy is already on loan" },
  { kind: "unique", name: "oneHoldPerMemberAndCopy", entity: "Hold", fields: ["copy", "member"], whenStates: ["Waiting", "Ready"], message: "The member already holds this copy" },
  { kind: "ordered", name: "loanStartsBeforeDue", entity: "Loan", before: "start", after: "dueAt", message: "A loan must start before it is due" },
  { kind: "noOverlap", name: "loansOfACopyDoNotOverlap", entity: "Loan", key: ["copy"], start: "start", end: "dueAt", whenStates: ["Open", "Overdue"], message: "Two running loans of one copy overlap" },
  { kind: "disjoint", name: "noHoldOnOwnLoan", entity: "Hold", left: ["member"], right: ["copy", "borrower"], whenStates: ["Waiting", "Ready"], message: "A member cannot hold a copy they have borrowed" }
]
