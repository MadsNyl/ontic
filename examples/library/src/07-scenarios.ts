/** Seeds (starting worlds) and scenarios (stories that must play out exactly as written). */
import { days, type Scenario, type Seed, type World } from "ontic"
import type { R } from "./03-relations.ts"

/** Monday 4 January 2027, 09:00 UTC: "now" in every seed. */
export const T0 = Date.UTC(2027, 0, 4, 9, 0)

const Librarian = { role: "Librarian" }

const collection = (w: World<R>) => {
  const dune = w.create("Book", { title: "Dune", author: "Frank Herbert" })
  const emma = w.create("Book", { title: "Emma", author: "Jane Austen" })
  const c1 = w.create("Copy", { book: dune.id, barcode: "D-1", kind: "Print" })
  const c2 = w.create("Copy", { book: dune.id, barcode: "D-2", kind: "Audio" })
  const c3 = w.create("Copy", { book: emma.id, barcode: "E-1", kind: "Print" })
  return { dune: dune.id, emma: emma.id, c1: c1.id, c2: c2.id, c3: c3.id }
}

export const seeds: Record<string, Seed> = {
  small: {
    description: "Three members, two books, three copies",
    now: T0,
    build: (world) => {
      const w = world as World<R>
      const ann = w.create("Member", { name: "Ann", email: "ann@example.com", tier: "Standard" })
      const ben = w.create("Member", { name: "Ben", email: "ben@example.com", tier: "Standard" })
      const cy = w.create("Member", { name: "Cy", email: "cy@example.com", tier: "Plus" })
      return { ann: ann.id, ben: ben.id, cy: cy.id, ...collection(w) }
    }
  },
  tiny: {
    description: "Two members and one copy: small enough for a deep model check",
    now: T0,
    build: (world) => {
      const w = world as World<R>
      const ann = w.create("Member", { name: "Ann", email: "ann@example.com", tier: "Standard" })
      const ben = w.create("Member", { name: "Ben", email: "ben@example.com", tier: "Standard" })
      const book = w.create("Book", { title: "Dune", author: "Frank Herbert" })
      const copy = w.create("Copy", { book: book.id, barcode: "D-1", kind: "Print" })
      return { ann: ann.id, ben: ben.id, copy: copy.id }
    }
  }
}

const as = (member: string) => ({ role: "Patron", id: `@${member}` })

export const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "Borrow and return",
    description: "A copy goes out and comes back to the shelf.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" }, save: "loan" },
      { action: "returnCopy", as: Librarian, target: "@loan", after: days(3) }
    ],
    then: [{ name: "the copy is back on the shelf", holds: (w, ids) => w.must("Copy", ids["c1"]!).state === "Available" }],
    covers: ["checkOut", "returnCopy", "borrowerOnlyWhileLent", "lentCopyHasOneRunningLoan", "loanStartsBeforeDue"]
  },
  {
    name: "A lent copy cannot be lent twice",
    description: "The guard refuses before the constraint would.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" } },
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ben" }, expect: { rejectedBy: "copyOnShelf" } }
    ],
    covers: ["oneOpenLoanPerCopy", "loansOfACopyDoNotOverlap"]
  },
  {
    name: "The loan limit",
    description: "A fourth loan is refused.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" } },
      { action: "checkOut", as: Librarian, input: { copy: "@c2", member: "@ann" } },
      { action: "checkOut", as: Librarian, input: { copy: "@c3", member: "@ann" } },
      { action: "addCopy", as: Librarian, input: { book: "@emma", barcode: "E-2", kind: "Audio" }, save: "c4" },
      { action: "checkOut", as: Librarian, input: { copy: "@c4", member: "@ann" }, expect: { rejectedBy: "underLimit" } }
    ],
    covers: ["loanLimit", "addCopy", "barcodeIsUnique"]
  },
  {
    name: "Plus members borrow more",
    description: "Cy, on the Plus tier, takes a fourth loan.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@cy" } },
      { action: "checkOut", as: Librarian, input: { copy: "@c2", member: "@cy" } },
      { action: "checkOut", as: Librarian, input: { copy: "@c3", member: "@cy" } },
      { action: "addCopy", as: Librarian, input: { book: "@emma", barcode: "E-2", kind: "Audio" }, save: "c4" },
      { action: "checkOut", as: Librarian, input: { copy: "@c4", member: "@cy" } }
    ],
    covers: ["loanLimit"]
  },
  {
    name: "A hold is readied on return and collected",
    description: "Ben queues for Ann's copy, is told it is ready, and collects it.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" }, save: "loan" },
      { action: "placeHold", as: as("ben"), input: { copy: "@c1", member: "@ben" }, save: "hold" },
      { action: "placeHold", as: as("ann"), input: { copy: "@c1", member: "@ann" }, expect: { rejectedBy: "notOwnLoan" } },
      { action: "returnCopy", as: Librarian, target: "@loan", after: days(1) },
      { action: "collectHold", as: Librarian, target: "@hold", after: days(1) }
    ],
    then: [{ name: "Ben has the copy", holds: (w, ids) => w.must("Copy", ids["c1"]!).borrower === ids["ben"] }],
    covers: ["placeHold", "readyHold", "collectHold", "readyHoldReservesItsCopy", "reservedCopyHasOneReadyHold", "noHoldOnOwnLoan", "oneHoldPerMemberAndCopy"]
  },
  {
    name: "An uncollected hold lapses and passes on",
    description: "Ben does not collect; the copy goes to Cy, next in the queue.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" }, save: "loan" },
      { action: "placeHold", as: as("ben"), input: { copy: "@c1", member: "@ben" }, save: "benHold" },
      { action: "placeHold", as: as("cy"), input: { copy: "@c1", member: "@cy" }, save: "cyHold" },
      { action: "returnCopy", as: Librarian, target: "@loan" },
      { action: "tick", after: days(4) }
    ],
    then: [
      { name: "Ben's hold lapsed", holds: (w, ids) => w.must("Hold", ids["benHold"]!).state === "Lapsed" },
      { name: "Cy's hold is ready", holds: (w, ids) => w.must("Hold", ids["cyHold"]!).state === "Ready" }
    ],
    covers: ["expireHold", "holdLapses"]
  },
  {
    name: "An overdue loan is fined",
    description: "Past the due date the loan goes overdue, a fine is written and the member is told.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c3", member: "@cy" }, save: "loan" },
      { action: "returnCopy", as: Librarian, target: "@loan", after: days(15) }
    ],
    then: [{ name: "Cy was fined once", holds: (w, ids) => w.where("Fine", (f: R["Fine"]) => f.member === ids["cy"]).length === 1 }],
    covers: ["markOverdue", "loanDue"]
  },
  {
    name: "Suspending a member cancels their holds",
    description: "A suspended member holds nothing and cannot borrow until reinstated.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@ann" } },
      { action: "placeHold", as: as("ben"), input: { copy: "@c1", member: "@ben" }, save: "hold" },
      { action: "suspendMember", as: Librarian, target: "@ben" },
      { action: "checkOut", as: Librarian, input: { copy: "@c2", member: "@ben" }, expect: { rejectedBy: "memberActive" } },
      { action: "reinstateMember", as: Librarian, target: "@ben" },
      { action: "checkOut", as: Librarian, input: { copy: "@c2", member: "@ben" } }
    ],
    then: [{ name: "Ben's hold was cancelled", holds: (w, ids) => w.must("Hold", ids["hold"]!).state === "Cancelled" }],
    covers: ["suspendMember", "reinstateMember", "cancelHold", "suspendedMembersHoldNothing"]
  },
  {
    name: "Patrons act only for themselves",
    description: "Ann cannot place a hold in Ben's name; a withdrawn copy cannot be held.",
    seed: "small",
    steps: [
      { action: "checkOut", as: Librarian, input: { copy: "@c1", member: "@cy" } },
      { action: "placeHold", as: as("ann"), input: { copy: "@c1", member: "@ben" }, expect: { rejectedBy: "forSelf" } },
      { action: "withdrawCopy", as: Librarian, target: "@c3" },
      { action: "placeHold", as: as("ann"), input: { copy: "@c3", member: "@ann" }, expect: { rejectedBy: "copyIsOut" } },
      { action: "registerMember", as: Librarian, input: { name: "Dee", email: "dee@example.com" } },
      { action: "addBook", as: Librarian, input: { title: "Ulysses", author: "James Joyce" } }
    ],
    covers: ["withdrawCopy", "registerMember", "addBook"]
  }
]
