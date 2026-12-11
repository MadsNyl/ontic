/** Layer 3: Relations. Entities, their fields (Effect Schemas through `f.*`) and lifecycles. */
import { entity, f, type RowsOf } from "ontic"

export const entities = {
  Member: entity({
    fields: { name: f.text(), email: f.text() },
    states: ["Active", "Suspended"],
    initial: "Active",
    title: "name"
  }),
  Book: entity({ fields: { title: f.text(), author: f.text() }, title: "title" }),
  Copy: entity({
    fields: {
      book: f.ref("Book"),
      barcode: f.text().describe("Printed on the copy; unique in the collection."),
      kind: f.enum(["Print", "Audio"]),
      borrower: f.ref("Member").opt().describe("Who has it, while it is on loan.")
    },
    states: ["Available", "OnLoan", "Reserved", "Withdrawn"],
    initial: "Available",
    final: ["Withdrawn"],
    title: "barcode"
  }),
  Loan: entity({
    fields: { copy: f.ref("Copy"), member: f.ref("Member"), start: f.time(), due: f.time(), returnedAt: f.time().opt() },
    states: ["Open", "Overdue", "Returned"],
    initial: "Open",
    final: ["Returned"]
  }),
  Hold: entity({
    fields: { copy: f.ref("Copy"), member: f.ref("Member"), readyAt: f.time().opt() },
    states: ["Waiting", "Ready", "Collected", "Expired", "Cancelled"],
    initial: "Waiting",
    final: ["Collected", "Expired", "Cancelled"]
  }),
  Fine: entity({
    fields: { member: f.ref("Member"), loan: f.ref("Loan"), amount: f.money({ min: 1 }) },
    appendOnly: true
  })
}

export type Entities = typeof entities
export type R = RowsOf<Entities>
