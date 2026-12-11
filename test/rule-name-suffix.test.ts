/**
 * Last check before 0.1.0: the DDL told foreign keys and append-only
 * triggers apart from rules by name suffix, so a unique rule named
 * `dedupeFk` (`…_dedupe_fk`) was created without Ontic's marker, and the
 * new format guard then refused the database 0.1.0 had just made. Rules are
 * now classified by what they are; every index-backed rule gets its marker
 * whatever it is called.
 */
import { describe, expect, it } from "vitest"
import { ddl, schemaOf } from "./lib.ts"
import { library, N } from "./support.ts"

const renamed = (to: string) => ({
  ...library,
  constraints: library.constraints.map((c) => (c.name === "barcodeIsUnique" ? { ...c, name: to } : c))
})

describe("rules are classified by kind, not by name", () => {
  for (const name of ["dedupeFk", "copyAppendOnly"]) {
    it(`a unique rule named ${name} is created and marked as Ontic's`, () => {
      const spec = renamed(name) as typeof library
      const rule = schemaOf(spec, N).constraints.find((c) => c.index && c.create.includes("barcode"))!
      expect(rule.mark).toBeDefined()
      const { statements } = ddl(spec, N)
      expect(statements).toContain(rule.create)
      expect(statements).toContain(rule.mark)
      expect(statements.indexOf(rule.mark!)).toBe(statements.indexOf(rule.create) + 1)
    })
  }
})
