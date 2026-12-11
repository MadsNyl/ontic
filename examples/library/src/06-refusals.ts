/** Typed refusals: what a guard answers when it says no, with the facts behind it. */
import { f, refusal } from "ontic"
import { Schema } from "effect"

export const CopyNotAvailable = refusal("CopyNotAvailable", { copy: f.ref("Copy").schema, state: Schema.String }, ({ state }) => `The copy is ${state}, not on the shelf`)
export const CopyOnShelf = refusal("CopyOnShelf", { copy: f.ref("Copy").schema }, () => "The copy is on the shelf: borrow it instead")
export const LoanLimitReached = refusal("LoanLimitReached", { member: f.ref("Member").schema, limit: Schema.Int }, ({ limit }) => `The member already has ${limit} loans`)
export const MemberSuspended = refusal("MemberSuspended", { member: f.ref("Member").schema }, () => "The member is suspended")
export const NotForOthers = refusal("NotForOthers", { member: f.ref("Member").schema }, () => "Patrons act only for themselves")
export const OwnLoan = refusal("OwnLoan", { copy: f.ref("Copy").schema }, () => "You have this copy already")
