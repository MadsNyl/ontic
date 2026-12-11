/** Layer 2: Taxonomy (SKOS broader). Every entity and role sits under a root; copy kinds under Copy. */
import type { Taxonomy } from "ontic"

export const taxonomy = {
  Party: "Thing",
  Holding: "Thing",
  Agreement: "Thing",
  Record: "Thing",
  Member: "Party",
  Librarian: "Party",
  Patron: "Member",
  Book: "Holding",
  Copy: "Holding",
  PrintCopy: "Copy",
  AudioCopy: "Copy",
  Loan: "Agreement",
  Hold: "Agreement",
  Fine: "Record",
  Notice: "Record",
  Tier: "Party"
} satisfies Taxonomy
