/** Policy parameters: data, so part of the spec's version and hash. Rules and timers list the ones they read in `uses`. */
export const parameters = {
  /** Days a loan runs. */
  loanDays: 14,
  /** Days a ready hold waits at the desk. */
  holdDays: 3,
  /** Running loans a member may have. */
  maxLoans: 3,
  /** The fine for a loan that goes overdue, in cents. */
  overdueFine: 2_00
}
