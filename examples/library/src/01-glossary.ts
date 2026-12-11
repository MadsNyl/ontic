/**
 * Layer 1: Glossary. Every word the library uses, defined once. Everything
 * above must use these words (the ladder lint checks it).
 */
import type { Glossary } from "ontic"

export const glossary = {
  // ---- top concepts
  Party: { kind: "concept", definition: "Someone the library deals with.", vocab: "schema:Person" },
  Holding: { kind: "concept", definition: "Something the library owns and lends.", vocab: "schema:CreativeWork" },
  Agreement: { kind: "concept", definition: "A promise between a member and the library that has a lifecycle." },
  Record: { kind: "concept", definition: "An entry documenting something that happened. Never edited." },

  // ---- entities
  Member: { kind: "entity", definition: "A person registered to borrow.", labels: { en: "Member", da: "Låner" }, synonyms: ["patron", "borrower", "reader"] },
  Book: { kind: "entity", definition: "A title in the catalogue.", synonyms: ["title", "work"], vocab: "schema:Book" },
  Copy: { kind: "entity", definition: "One physical or digital item of a book that can be lent.", synonyms: ["item", "exemplar"] },
  PrintCopy: { kind: "concept", definition: "A copy printed on paper." },
  AudioCopy: { kind: "concept", definition: "A copy as an audiobook." },
  Loan: { kind: "entity", definition: "A copy lent to a member until a due date.", synonyms: ["borrowing", "checkout"] },
  Hold: { kind: "entity", definition: "A member's place in the queue for a copy that is lent out.", synonyms: ["reservation", "request"] },
  Fine: { kind: "entity", definition: "An amount a member owes for a late return. Never changed once written.", synonyms: ["charge", "penalty"] },

  // ---- roles
  Librarian: { kind: "role", definition: "Staff who run the desk." },
  Patron: { kind: "role", definition: "A member acting for themselves." },

  // ---- states
  Active: { kind: "state", definition: "The member may borrow." },
  Suspended: { kind: "state", definition: "The member may not borrow or hold until reinstated." },
  Available: { kind: "state", definition: "The copy is on the shelf." },
  OnLoan: { kind: "state", definition: "The copy is with a borrower." },
  Reserved: { kind: "state", definition: "The copy waits at the desk for the member whose hold is ready." },
  Withdrawn: { kind: "state", definition: "The copy has left the collection." },
  Open: { kind: "state", definition: "The loan runs and is not yet due." },
  Overdue: { kind: "state", definition: "The loan is past its due date." },
  Returned: { kind: "state", definition: "The copy came back." },
  Waiting: { kind: "state", definition: "The hold waits for the copy to come back." },
  Ready: { kind: "state", definition: "The copy is reserved for the member, for a few days." },
  Collected: { kind: "state", definition: "The member collected the reserved copy." },
  Lapsed: { kind: "state", definition: "The member did not collect the copy in time." },
  Cancelled: { kind: "state", definition: "The hold was withdrawn." },

  // ---- actions
  registerMember: { kind: "action", definition: "Register a new member.", synonyms: ["sign up", "join"] },
  suspendMember: { kind: "action", definition: "Stop a member borrowing; their holds are cancelled." },
  reinstateMember: { kind: "action", definition: "Let a suspended member borrow again." },
  addBook: { kind: "action", definition: "Add a title to the catalogue." },
  addCopy: { kind: "action", definition: "Add a copy of a book to the collection." },
  withdrawCopy: { kind: "action", definition: "Take a copy out of the collection." },
  checkOut: { kind: "action", definition: "Lend an available copy to a member.", synonyms: ["borrow", "lend"] },
  returnCopy: { kind: "action", definition: "Take a lent copy back; it goes to the next hold or the shelf.", synonyms: ["return", "bring back"] },
  markOverdue: { kind: "action", definition: "Mark a loan overdue and fine the member." },
  placeHold: { kind: "action", definition: "Queue for a copy that is lent out.", synonyms: ["reserve", "request"] },
  readyHold: { kind: "action", definition: "Reserve a returned copy for the first member in the queue." },
  collectHold: { kind: "action", definition: "Lend a reserved copy to the member it waits for." },
  cancelHold: { kind: "action", definition: "Withdraw a hold." },
  expireHold: { kind: "action", definition: "End a ready hold that was not collected in time." },

  // ---- other concepts
  Notice: { kind: "concept", definition: "A message to a member (email or push)." },
  Tier: { kind: "concept", definition: "How much a member may borrow at once: Standard or Plus." }
} satisfies Glossary
