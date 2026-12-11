// Run under Node by spec-hash.test.ts (QA4 F122): statement structure and lexical scopes.
import { codeFingerprint, freeIdentifiers } from "../../src/fingerprints.ts"

const fp = (f: (...a: Array<any>) => unknown) => codeFingerprint(f, { freeCopies: () => 1 })
process.stdout.write(JSON.stringify({
  // ASI: `return\ntrue` returns undefined; it is not `return true`.
  asi: fp(function() {
    return true
  }) !== fp(function() {
    return
    true
  }),
  // A helper declared inside a switch case is local.
  switchLocal: [...freeIdentifiers(`(x) => { switch (x) { case 1: const freeCopies = () => 2; return freeCopies() } return 0 }`)],
  // var is function-scoped.
  varHoisted: [...freeIdentifiers(`(x) => { if (x) { var freeCopies = 1 } return freeCopies }`)],
  // A class name and its methods' locals are bound.
  classLocal: [...freeIdentifiers(`(x) => { class freeCopies { m(a) { return a } } return new freeCopies().m(x) }`)],
  // A free helper is still free.
  free: [...freeIdentifiers(`(x) => freeCopies(x)`)]
}))
