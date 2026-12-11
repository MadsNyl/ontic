/**
 * Layer 6: Behaviour. Who may do what, in which state, under which guards,
 * with which effects; and what happens on its own over time (timers).
 */
import { builders, days, f, Id, type RoleDef, type World } from "ontic"
import type { Entities, R } from "./03-relations.ts"
import { limitOf, running } from "./05-invariants.ts"
import { parameters } from "./06-policy.ts"
import { CopyNotAvailable, CopyOnShelf, LoanLimitReached, MemberSuspended, NotForOthers, OwnLoan } from "./06-refusals.ts"

const { action, guard, timer } = builders<Entities>()

export const roles: Readonly<Record<string, RoleDef>> = {
  Librarian: { description: "Staff at the desk." },
  Patron: { description: "A member acting for themselves.", identity: "Member" }
}

// ---- guards shared by several actions
const memberActive = guard<unknown, { readonly member: string }>(
  "memberActive",
  ({ world, input }) => world.must("Member", input.member).state === "Active" || new MemberSuspended({ member: Id.make("Member", input.member) }),
  { usesInput: true, fails: [MemberSuspended] }
)
const underLimit = guard<unknown, { readonly member: string }>(
  "underLimit",
  ({ world, input }) => {
    const limit = limitOf(world.must("Member", input.member))
    return world.where("Loan", (l) => l.member === input.member && running(l)).length < limit || new LoanLimitReached({ member: Id.make("Member", input.member), limit })
  },
  { usesInput: true, fails: [LoanLimitReached] }
)
const forSelf = guard<unknown, { readonly member: string }>(
  "forSelf",
  ({ actor, input }) => actor.role !== "Patron" || input.member === actor.id || new NotForOthers({ member: Id.make("Member", input.member) }),
  { usesInput: true, fails: [NotForOthers] }
)

/** Lend a copy: a loan from now until the due date, and the copy goes out. */
const lend = (world: World<R>, copy: string, member: string, now: number) => {
  world.update("Copy", copy, { state: "OnLoan", borrower: member })
  return world.create("Loan", { copy, member, start: now, dueAt: now + days(parameters.loanDays) })
}

/** A copy that comes back (or whose hold ends) goes to the next waiting hold, else to the shelf. */
const passOn = (world: World<R>, copy: string) => {
  const next = world.where("Hold", (h) => h.copy === copy && h.state === "Waiting")[0]
  if (next) world.run("readyHold", { target: next.id })
  else world.update("Copy", copy, { state: "Available" })
}

export const actions = {
  registerMember: action({ entity: "Member", creates: true, by: ["Librarian"], description: "Register a new member.", input: { name: f.text(), email: f.text() }, ui: { label: "Register member" } }),
  suspendMember: action({
    entity: "Member", from: ["Active"], to: "Suspended", by: ["Librarian"], description: "Stop a member borrowing; their holds are cancelled.",
    effect: ({ world, target }) => {
      for (const h of world.where("Hold", (h) => h.member === target.id && (h.state === "Waiting" || h.state === "Ready"))) world.run("cancelHold", { target: h.id })
    },
    ui: { label: "Suspend", tone: "danger" }
  }),
  reinstateMember: action({ entity: "Member", from: ["Suspended"], to: "Active", by: ["Librarian"], description: "Let a suspended member borrow again.", ui: { label: "Reinstate" } }),
  addBook: action({ entity: "Book", creates: true, by: ["Librarian"], description: "Add a title.", input: { title: f.text(), author: f.text() }, ui: { label: "Add book" } }),
  addCopy: action({ entity: "Copy", creates: true, by: ["Librarian"], description: "Add a copy of a book.", input: { book: f.ref("Book"), barcode: f.text(), kind: f.enum(["Print", "Audio"]) }, ui: { label: "Add copy" } }),
  withdrawCopy: action({ entity: "Copy", from: ["Available"], to: "Withdrawn", by: ["Librarian"], description: "Take a copy out of the collection.", ui: { label: "Withdraw", tone: "danger" } }),

  checkOut: action({
    entity: "Loan", creates: true, by: ["Librarian"], description: "Lend an available copy to a member.",
    input: { copy: f.ref("Copy"), member: f.ref("Member") },
    guards: [
      guard("copyOnShelf", ({ world, input }) => world.must("Copy", input.copy).state === "Available" || new CopyNotAvailable({ copy: input.copy, state: world.must("Copy", input.copy).state }), { usesInput: true, fails: [CopyNotAvailable] }),
      memberActive,
      underLimit
    ],
    effect: ({ world, input, now }) => lend(world, input.copy, input.member, now),
    writes: { Copy: ["OnLoan"] },
    ui: { label: "Check out", tone: "primary" }
  }),
  returnCopy: action({
    entity: "Loan", from: ["Open", "Overdue"], to: "Returned", by: ["Librarian"], description: "Take a lent copy back.",
    effect: ({ world, target, now }) => {
      world.update("Loan", target.id, { returnedAt: now })
      world.update("Copy", target.copy, { borrower: undefined })
      passOn(world, target.copy)
    },
    writes: { Copy: ["Available"] },
    ui: { label: "Return", tone: "primary" }
  }),
  markOverdue: action({
    entity: "Loan", from: ["Open"], to: "Overdue", by: [], internal: true, description: "Mark a loan overdue and fine the member.",
    effect: ({ world, target }) => {
      world.create("Fine", { member: target.member, loan: target.id, amount: parameters.overdueFine, reason: "Overdue" })
      world.emit("Notice", { member: target.member, text: "Your loan is overdue" })
    },
    emits: ["Notice"]
  }),

  placeHold: action({
    entity: "Hold", creates: true, by: ["Patron", "Librarian"], description: "Queue for a copy that is lent out.",
    input: { copy: f.ref("Copy"), member: f.ref("Member") },
    guards: [
      forSelf,
      memberActive,
      guard("copyIsOut", ({ world, input }) => {
        const c = world.must("Copy", input.copy)
        return c.state === "OnLoan" || c.state === "Reserved" || (c.state === "Available" ? new CopyOnShelf({ copy: c.id }) : new CopyNotAvailable({ copy: c.id, state: c.state }))
      }, { usesInput: true, fails: [CopyOnShelf, CopyNotAvailable] }),
      guard("notOwnLoan", ({ world, input }) => world.must("Copy", input.copy).borrower !== input.member || new OwnLoan({ copy: input.copy }), { usesInput: true, fails: [OwnLoan] }),
      guard("notHeldYet", ({ world, input }) => !world.where("Hold", (h) => h.copy === input.copy && h.member === input.member && (h.state === "Waiting" || h.state === "Ready")).length || "The member already holds this copy", { usesInput: true })
    ],
    ui: { label: "Place hold" }
  }),
  readyHold: action({
    entity: "Hold", from: ["Waiting"], to: "Ready", by: [], internal: true, description: "Reserve a returned copy for the first member in the queue.",
    effect: ({ world, target, now }) => {
      world.update("Hold", target.id, { readyAt: now })
      world.update("Copy", target.copy, { state: "Reserved" })
      world.emit("Notice", { member: target.member, text: "Your hold is ready to collect" })
    },
    writes: { Copy: ["Reserved"] },
    emits: ["Notice"]
  }),
  collectHold: action({
    entity: "Hold", from: ["Ready"], to: "Collected", by: ["Librarian"], description: "Lend a reserved copy to the member it waits for.",
    guards: [
      guard<R["Hold"]>("holderActive", ({ world, target }) => world.must("Member", target.member).state === "Active" || new MemberSuspended({ member: target.member }), { fails: [MemberSuspended] }),
      guard<R["Hold"]>("holderUnderLimit", ({ world, target }) => {
        const limit = limitOf(world.must("Member", target.member))
        return world.where("Loan", (l) => l.member === target.member && running(l)).length < limit || new LoanLimitReached({ member: target.member, limit })
      }, { fails: [LoanLimitReached] })
    ],
    effect: ({ world, target, now }) => {
      lend(world, target.copy, target.member, now)
    },
    writes: { Copy: ["OnLoan"] },
    ui: { label: "Collect", tone: "primary" }
  }),
  cancelHold: action({
    entity: "Hold", from: ["Waiting", "Ready"], to: "Cancelled", by: ["Patron", "Librarian"], description: "Withdraw a hold.",
    guards: [guard<R["Hold"]>("ownHold", ({ actor, target }) => actor.role !== "Patron" || target.member === actor.id || new NotForOthers({ member: target.member }), { fails: [NotForOthers] })],
    effect: ({ world, before }) => {
      if (before.state === "Ready") passOn(world, before.copy)
    },
    writes: { Copy: ["Available"] },
    ui: { label: "Cancel hold" }
  }),
  expireHold: action({
    entity: "Hold", from: ["Ready"], to: "Lapsed", by: [], internal: true, description: "End a ready hold that was not collected in time.",
    effect: ({ world, target }) => passOn(world, target.copy),
    writes: { Copy: ["Available"] }
  })
}

export const timers = {
  loanDue: timer({ entity: "Loan", state: "Open", description: "A loan not returned by its due date goes overdue.", at: (l) => l.dueAt, actions: ["markOverdue"], revision: 2 }),
  holdLapses: timer({ entity: "Hold", state: "Ready", description: "A ready hold lapses after holdDays.", at: (h) => (h.readyAt ?? h.stateEnteredAt) + holdWindow(), actions: ["expireHold"], uses: ["holdDays"] })
}

/** How long a ready hold waits, in ms. */
export const holdWindow = () => days(parameters.holdDays)
