/**
 * QA round 5 (F134): what a destructured catch parameter reads (computed keys
 * and defaults) are free identifiers of the code, like a function parameter's.
 */
import { describe, expect, it } from "vitest"
import { freeIdentifiers } from "../src/fingerprints.ts"

describe("free identifiers in catch parameters (QA5 F134)", () => {
  it("computed keys and defaults are read; the bound names are not free", () => {
    const free = freeIdentifiers(`(row) => { try { return row.x } catch ({ [keyOf(row)]: message = fallback, ...rest }) { return message + rest } }`)
    expect([...free].sort()).toEqual(["fallback", "keyOf"])
  })
})
