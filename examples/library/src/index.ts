/**
 * The library: a small lending library as one Ontic spec. Members borrow
 * copies of books, queue for copies that are out, and are fined when late.
 */
import { defineOntology } from "ontic"
import { glossary } from "./01-glossary.ts"
import { taxonomy } from "./02-taxonomy.ts"
import { entities } from "./03-relations.ts"
import { constraints } from "./04-constraints.ts"
import { invariants, limitOf, running } from "./05-invariants.ts"
import { actions, holdWindow, roles, timers } from "./06-behaviour.ts"
import { parameters } from "./06-policy.ts"
import { services } from "./06-services.ts"
import { scenarios, seeds } from "./07-scenarios.ts"

export const library = defineOntology({
  name: "Library",
  version: 2,
  namespace: "https://example.org/library#",
  glossary,
  taxonomy,
  entities,
  roles,
  constraints,
  invariants,
  actions,
  timers,
  seeds,
  scenarios,
  services,
  parameters,
  // What rules and timers call, so a change to them shows in the code fingerprints.
  helpers: { running, limitOf, holdWindow },
  // Patrons are tried only as themselves: the forSelf guard refuses the rest.
  explore: { selfInputs: { Patron: "member" } }
})

export { migrations } from "./08-migrations.ts"
export { serviceHistory } from "./06-services.ts"
export { T0 } from "./07-scenarios.ts"
export type { R } from "./03-relations.ts"
