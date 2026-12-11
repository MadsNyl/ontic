/**
 * Pre-publish review, Medium 14: SQL identifiers are quoted everywhere (an
 * entity named Order or User is a reserved word in Postgres), and generated
 * names are checked: no two tables, columns or schema-wide names collide
 * after normalisation, none is longer than Postgres keeps (63 bytes).
 */
// @effect-diagnostics anyUnknownInErrorContext:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { builders, ddl, entity, f, makeEngine, migration, type Ontology, sqlFindings, System } from "./lib.ts"
import { DbLive, historyOf, resetSchema, rowsOf } from "./support.ts"

const reserved = {
  User: entity({ fields: { name: f.text() } }),
  Order: entity({ fields: { user: f.ref("User"), total: f.money(), group: f.text().opt() }, states: ["Open", "Paid"], initial: "Open" })
}
const { action } = builders<typeof reserved>()
const spec = (version: number, entities: Ontology["entities"] = reserved, actions: Ontology["actions"] = {
  register: action({ entity: "User", creates: true, by: [], description: "", input: { name: f.text() } }),
  order: action({ entity: "Order", creates: true, by: [], description: "", input: { user: f.ref("User"), total: f.int({ min: 0 }) } }),
  pay: action({ entity: "Order", from: ["Open"], to: "Paid", by: [], description: "" })
}): Ontology => ({
  name: "Reserved", namespace: "urn:reserved:", version, glossary: {}, taxonomy: {}, roles: {}, entities,
  constraints: [{ kind: "unique", name: "oneOpenOrderPerGroup", entity: "Order", fields: ["user", "group"], whenStates: ["Open"], message: "one open order per group" }],
  invariants: [], actions, timers: {}, scenarios: [], seeds: {}
})

describe("SQL names (review M14)", () => {
  it("names that collide after normalisation, or are too long, are reported, and ddl refuses them", () => {
    const o: Ontology = {
      ...spec(1),
      entities: {
        OrderItem: entity({ fields: { createdAt: f.time(), fooBar: f.text(), foo_bar: f.text() } }),
        Order_item: entity({ fields: {} }),
        [`A${"b".repeat(70)}`]: entity({ fields: {} })
      },
      constraints: [], actions: {}
    }
    const found = sqlFindings(o).join("\n")
    expect(found).toMatch(/order_item.*OrderItem.*Order_item|OrderItem.*Order_item/)
    expect(found).toMatch(/created_at/)
    expect(found).toMatch(/foo_bar/)
    expect(found).toMatch(/63/)
    expect(() => ddl(o)).toThrow(/order_item/)
    expect(sqlFindings(spec(1))).toEqual([])
  })

  it.layer(DbLive, { timeout: 180_000 })((it) => {
    it.effect("entities named User and Order (reserved words) install, run and migrate", () =>
      Effect.gen(function*() {
        yield* resetSchema
        const v1 = spec(1)
        const engine = yield* makeEngine(v1, { clock: "virtual" })
        const user = (yield* engine.run({ action: "register", actor: System, input: { name: "Ann" } })).outcome
        expect(user.ok).toBe(true)
        const order = (yield* engine.run({ action: "order", actor: System, input: { user: user.ok ? user.subject : "", total: 100 } })).outcome
        expect(order.ok).toBe(true)
        expect((yield* engine.run({ action: "pay", actor: System, target: order.ok ? order.subject : "" })).outcome.ok).toBe(true)
        expect((yield* rowsOf(`"order"`)).map((r) => r["state"])).toEqual(["Paid"])
        // v2 renames the entity and a field: the structural SQL quotes them too.
        const renamed = {
          User: reserved.User,
          Purchase: entity({ fields: { buyer: f.ref("User"), total: f.money(), group: f.text().opt() }, states: ["Open", "Paid"], initial: "Open" })
        }
        const v2: Ontology = { ...spec(2, renamed, {}), constraints: [{ kind: "unique", name: "oneOpenOrderPerGroup", entity: "Purchase", fields: ["buyer", "group"], whenStates: ["Open"], message: "one open order per group" }] }
        const h = historyOf([v1, v2], [migration({ from: 1, to: 2, description: "orders are purchases", renameEntities: { Order: "Purchase" }, rename: { Purchase: { user: "buyer" } } })])
        const exit = yield* Effect.exit(makeEngine(v2, { clock: "virtual", history: h }))
        expect(Exit.isSuccess(exit) ? "ok" : String(exit.cause)).toBe("ok")
        expect((yield* rowsOf("purchase")).map((r) => r["buyer"])).toEqual([user.ok ? user.subject : ""])
      }))
  })
})
