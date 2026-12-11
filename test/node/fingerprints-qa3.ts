// Run under Node by spec-hash.test.ts (QA3 F110): fingerprints from a real tokenizer and free identifiers.
// Under Node the source text is exactly as written (types stripped), unlike under vitest's transform.
import { codeFingerprint } from "../../src/fingerprints.ts"

const helpers = { freeCopies: (n: number) => n - 1, unused: () => 1 }
const changed = { freeCopies: (n: number) => n - 2, unused: () => 1 }
const unusedChanged = { freeCopies: (n: number) => n - 1, unused: () => 2 }
const same = (f: (...a: Array<any>) => unknown, g: (...a: Array<any>) => unknown, h1: object = helpers, h2: object = helpers) =>
  codeFingerprint(f, h1 as Record<string, unknown>) === codeFingerprint(g, h2 as Record<string, unknown>)

process.stdout.write(JSON.stringify({
  // A helper named only inside a string is not used: changing it does not matter.
  stringOnly: same((r: { n: number }) => r.n > 0 || "freeCopies is not called", (r: { n: number }) => r.n > 0 || "freeCopies is not called", helpers, changed),
  // A local that shadows a helper is not the helper.
  shadowed: same((r: { n: number }) => { const freeCopies = (x: number) => x; return freeCopies(r.n) > 0 || "none" }, (r: { n: number }) => { const freeCopies = (x: number) => x; return freeCopies(r.n) > 0 || "none" }, helpers, changed),
  // A used helper changing matters; an unused one does not.
  usedChanged: !same((r: { n: number }) => freeCopies(r.n) > 0 || "none", (r: { n: number }) => freeCopies(r.n) > 0 || "none", helpers, changed),
  unusedChanged: same((r: { n: number }) => freeCopies(r.n) > 0 || "none", (r: { n: number }) => freeCopies(r.n) > 0 || "none", helpers, unusedChanged),
  // Regex literals with quotes do not derail the tokenizer; operator spacing is irrelevant; literal text is not.
  regex: same((r: { x: string }) => /"/.test(r.x) ? "a  b" : true, (r: { x: string }) => /"/.test(r.x)?"a  b":true),
  regexLiteralText: !same((r: { x: string }) => /"/.test(r.x) ? "a  b" : true, (r: { x: string }) => /"/.test(r.x) ? "a b" : true),
  spacing: same((a: number, b: number) => a+b, (a: number, b: number) => a + b)
}))
declare const freeCopies: (n: number) => number
