/**
 * Effect Schemas derived from the declarations: one row Schema per entity,
 * one input Schema per action. Fields are already Schemas; these put them
 * together, so the API, forms, agent tools and input generation all decode
 * with the same rules the spec states.
 */
import { Schema } from "effect"
import type { ActionDef, EntityDef, Ontology } from "./define.ts"
import { type Field, fieldInfo, idSchema, TimeSchema } from "./fields.ts"
import type { RefusalClass } from "./refusals.ts"

const rowSchemas = new WeakMap<EntityDef, Schema.Top>()

/** The Schema of a stored row: id, bookkeeping columns, state and every field. */
export const rowSchema = (name: string, def: EntityDef): Schema.Top => {
  const cached = rowSchemas.get(def)
  if (cached) return cached
  const members: Record<string, Schema.Top> = {
    id: idSchema(name),
    createdAt: TimeSchema,
    state: def.states.length > 0 ? Schema.Literals(def.states) : Schema.Literal(""),
    stateEnteredAt: TimeSchema
  }
  for (const [field, f] of Object.entries(def.fields)) members[field] = f.member
  const schema = Schema.Struct(members).annotate({ identifier: name })
  rowSchemas.set(def, schema)
  return schema
}

export const entitySchemas = (o: Ontology): Record<string, Schema.Top> =>
  Object.fromEntries(Object.entries(o.entities).map(([name, def]) => [name, rowSchema(name, def)]))

const inputSchemas = new WeakMap<object, Schema.Top>()

/** The Schema of an action's input (its declared fields). */
export const inputSchema = (action: ActionDef): Schema.Top => {
  const cached = inputSchemas.get(action.input)
  if (cached) return cached
  const schema = Schema.Struct(Object.fromEntries(Object.entries(action.input).map(([n, f]) => [n, (f as Field).member])))
  inputSchemas.set(action.input, schema)
  return schema
}

/** The typed refusals an action's guards declare, one per tag, in guard order. */
export const refusalsOf = (action: ActionDef): ReadonlyArray<RefusalClass<any, any>> => {
  const out = new Map<string, RefusalClass<any, any>>()
  for (const g of action.guards) for (const r of g.fails ?? []) if (!out.has(r.identifier)) out.set(r.identifier, r)
  return [...out.values()]
}

// ---------------------------------------------------------------- source code

/**
 * A field as TypeScript source building the same Schema (for generated typed
 * clients). `ids` names the module that exports `idSchema`, `TimeSchema` and `MoneySchema`.
 */
export const fieldSource = (f: Field): string => {
  const info = fieldInfo(f)
  const bounds = [
    ...(info.min !== undefined ? [`Schema.isGreaterThanOrEqualTo(${info.min})`] : []),
    ...(info.max !== undefined ? [`Schema.isLessThanOrEqualTo(${info.max})`] : [])
  ]
  const base = (() => {
    switch (info.kind) {
      case "text":
        return "Schema.String"
      case "bool":
        return "Schema.Boolean"
      case "enum":
        return `Schema.Literals(${JSON.stringify(info.values ?? [])})`
      case "ref":
        return `idSchema(${JSON.stringify(info.target)})`
      case "time":
        return "TimeSchema"
      case "int":
        return bounds.length ? `Schema.Int.check(${bounds.join(", ")})` : "Schema.Int"
      case "money":
        return bounds.length ? `Schema.Int.check(${bounds.join(", ")}).pipe(Schema.brand("Money"))` : "MoneySchema"
    }
  })()
  return info.optional ? `Schema.optional(${base})` : base
}
