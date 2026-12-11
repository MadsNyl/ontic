/**
 * Layer 3 datatypes: the ranges a relation or attribute may take (RDFS range).
 *
 * Every field is an Effect Schema. The terse `f.*` builders wrap one, and
 * everything else (exporters, forms, the shape check, input generation) reads
 * the Schema's AST: its type, its checks (ranges) and its annotations (what
 * the field means: a time, money, a reference to which entity). Values read
 * from the world are branded (`Time`, `Money`, `Id<"Session">`); values
 * written to it are the plain encoded side, checked by the ledger.
 */
import { Brand, Schema, SchemaAST } from "effect"

/**
 * Times are epoch ms between 1970 and 9000: far inside both the JS Date range and
 * Postgres timestamptz, with room for arithmetic (a membership adds 30 days).
 */
export const MIN_TIME = 0
export const MAX_TIME = 221845392000000
/**
 * Inputs stay two years inside the range, so deadlines computed from them
 * (no-shows, holds, 30-day memberships, extended freezes) never leave it (Codex R4-M).
 */
export const MAX_INPUT_TIME = MAX_TIME - 2 * 366 * 86_400_000

export type FieldKind = "text" | "int" | "money" | "time" | "bool" | "ref" | "enum"

// ---------------------------------------------------------------- branded values

/** An instant, in epoch milliseconds (stored as timestamptz). */
export type Time = number & Brand.Brand<"Time">
/** An amount in minor units (øre / cents). */
export type Money = number & Brand.Brand<"Money">
/** The id of a row of entity `E`, e.g. `Id<"Session">` (a `SessionId`). */
export type Id<E extends string> = string & Brand.Brand<`${E}Id`>

export const Id = {
  /**
   * Brand a plain string as the id of a row of `entity`, e.g. for a typed
   * refusal's field: `new NotYours({ recipe: Id.make("Recipe", row.id) })`.
   * Nothing is looked up; the string must be non-empty.
   */
  make: <E extends string>(entity: E, id: string): Id<E> => {
    if (typeof id !== "string" || id === "") throw new Error(`Id.make(${JSON.stringify(entity)}, …): an id is a non-empty string`)
    if (id.includes("\u0000")) throw new Error(`Id.make(${JSON.stringify(entity)}, …): an id cannot hold U+0000`)
    return id as Id<E>
  }
}

/** What a field means, beyond its JSON type. Read back with {@link fieldInfo}. */
export interface FieldAnnotation {
  readonly kind: FieldKind
  /** For `ref`: the target entity (RDFS range). */
  readonly target?: string
}

/** The annotation key under which a field's {@link FieldAnnotation} is stored on its Schema. */
export const FIELD = "ontic/field"

const meaning = (a: FieldAnnotation) => ({ [FIELD]: a }) as Schema.Annotations.Filter

export const TimeSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(MIN_TIME),
  Schema.isLessThanOrEqualTo(MAX_TIME)
).annotate({ ...meaning({ kind: "time" }), title: "Time" }).pipe(Schema.brand("Time"))

const moneySchema = (bounds: { readonly min?: number; readonly max?: number }) =>
  Schema.Int.check(
    ...[
      ...(bounds.min !== undefined ? [Schema.isGreaterThanOrEqualTo(bounds.min)] : []),
      ...(bounds.max !== undefined ? [Schema.isLessThanOrEqualTo(bounds.max)] : [])
    ] as [SchemaAST.Filter<number>]
  ).annotate(meaning({ kind: "money" })).pipe(Schema.brand("Money"))

export const MoneySchema = moneySchema({ min: 0 })

/** The branded id Schema of an entity: `idSchema("Session")` decodes to `Id<"Session">`. */
export const idSchema = <E extends string>(entity: E): Schema.Codec<Id<E>, string> =>
  Schema.String.annotate(meaning({ kind: "ref", target: entity })).pipe(Schema.brand(`${entity}Id` as never)) as never

// ---------------------------------------------------------------- fields

/**
 * A field: an Effect Schema for its value (`schema`), and the member that goes
 * into the entity's row Struct (`member`: the same Schema, or `Schema.optional` of it).
 * `T` is the decoded (branded) type, `E` the encoded one that writes accept.
 */
export interface Field<T = unknown, E = T> {
  readonly schema: Schema.Codec<NonNullable<T>, NonNullable<E>>
  readonly member: Schema.Top
  /** Phantom: never set at runtime. */
  readonly _T?: T
  readonly _E?: E
}

export type FieldType<F> = F extends Field<infer T, any> ? T : never
export type FieldEncoded<F> = F extends Field<any, infer E> ? E : never

export interface FieldBuilder<T, E = T> extends Field<T, E> {
  readonly opt: () => FieldBuilder<T | undefined, E | undefined>
  readonly describe: (doc: string) => FieldBuilder<T, E>
  /** Values the explorer may try when it has to invent an input. */
  readonly tryWith: (examples: ReadonlyArray<NonNullable<E>>) => FieldBuilder<T, E>
  /**
   * The value a new row gets when nothing is given (also the column's SQL
   * DEFAULT). Lets a version add a required field without every create path
   * changing; existing rows get theirs from the migration's backfill.
   */
  readonly default: (value: NonNullable<E> & (string | number | boolean)) => FieldBuilder<T, E>
}

const builder = <T, E>(schema: Schema.Top, optional: boolean): FieldBuilder<T, E> => ({
  schema: schema as never,
  member: optional ? Schema.optional(schema) : schema,
  opt: () => builder<T | undefined, E | undefined>(schema, true),
  describe: (doc) => builder<T, E>(schema.annotate({ description: doc }), optional),
  tryWith: (examples) => builder<T, E>(schema.annotate({ examples } as never), optional),
  default: (value) => builder<T, E>(schema.annotate({ [DEFAULT]: value } as never), optional)
})

const DEFAULT = "ontic/default"

/**
 * Text Postgres can store: no U+0000 (a `text` column refuses it), so the
 * interpreter refuses what the database would.
 */
const storableText = Schema.isPattern(/^[^\u0000]*$/, { message: "text cannot contain the character U+0000" })

export const f = {
  text: () => builder<string, string>(Schema.String.check(storableText).annotate(meaning({ kind: "text" })), false),
  int: (bounds: { readonly min?: number; readonly max?: number } = {}) =>
    builder<number, number>(
      Schema.Int.check(
        ...[
          ...(bounds.min !== undefined ? [Schema.isGreaterThanOrEqualTo(bounds.min)] : []),
          ...(bounds.max !== undefined ? [Schema.isLessThanOrEqualTo(bounds.max)] : [])
        ] as [SchemaAST.Filter<number>]
      ).annotate(meaning({ kind: "int" })),
      false
    ),
  /** Minor units (øre / cents). Never negative unless `min` says so. */
  money: (bounds: { readonly min?: number; readonly max?: number } = { min: 0 }) => builder<Money, number>(moneySchema(bounds), false),
  /** Epoch milliseconds. Stored as timestamptz. */
  time: () => builder<Time, number>(TimeSchema, false),
  bool: () => builder<boolean, boolean>(Schema.Boolean.annotate(meaning({ kind: "bool" })), false),
  ref: <E extends string>(target: E) => builder<Id<E>, string>(idSchema(target), false),
  enum: <const V extends ReadonlyArray<string>>(values: V) =>
    builder<V[number], V[number]>(Schema.Literals(values).annotate(meaning({ kind: "enum" })), false)
}

// ---------------------------------------------------------------- reading the AST

/** What exporters, forms and checks need to know about a field, read off its Schema. */
export interface FieldInfo {
  readonly kind: FieldKind
  readonly optional: boolean
  readonly target?: string
  readonly values?: ReadonlyArray<string>
  /** For `int` / `money`: inclusive bounds from the Schema's checks. */
  readonly min?: number
  readonly max?: number
  readonly doc?: string
  readonly examples?: ReadonlyArray<unknown>
  /** The value new rows get when none is given. */
  readonly default?: string | number | boolean
}

const bound = (ast: SchemaAST.AST, id: string, key: string): number | undefined => {
  for (const check of ast.checks ?? []) {
    const rep = (check.annotations as { readonly representation?: { readonly id?: string; readonly payload?: Record<string, unknown> } } | undefined)?.representation
    if (rep?.id === id && typeof rep.payload?.[key] === "number") return rep.payload[key] as number
  }
  return undefined
}

const infos = new WeakMap<Field<any, any>, FieldInfo>()

export const fieldInfo = (field: Field<any, any>): FieldInfo => {
  const cached = infos.get(field)
  if (cached) return cached
  const ast = field.schema.ast
  const meant = SchemaAST.resolveAt<FieldAnnotation>(FIELD)(ast)
  if (!meant) throw new Error("A field Schema must carry an ontic/field annotation; build it with f.*")
  const values = ast._tag === "Union" ? ast.types.flatMap((t) => (t._tag === "Literal" && typeof t.literal === "string" ? [t.literal] : [])) : undefined
  const ranged = meant.kind === "int" || meant.kind === "money"
  const min = ranged ? bound(ast, "effect/schema/isGreaterThanOrEqualTo", "minimum") : undefined
  const max = ranged ? bound(ast, "effect/schema/isLessThanOrEqualTo", "maximum") : undefined
  const doc = SchemaAST.resolveDescription(ast)
  const examples = SchemaAST.resolveAt<ReadonlyArray<unknown>>("examples")(ast)
  const fallback = SchemaAST.resolveAt<string | number | boolean>(DEFAULT)(ast)
  const info: FieldInfo = {
    kind: meant.kind,
    optional: SchemaAST.isOptional(field.member.ast),
    ...(meant.target ? { target: meant.target } : {}),
    ...(meant.kind === "enum" && values ? { values } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(doc ? { doc } : {}),
    ...(examples ? { examples } : {}),
    ...(fallback !== undefined ? { default: fallback } : {})
  }
  infos.set(field, info)
  return info
}

/** Fill in declared defaults for fields a new row was not given. */
export const withDefaults = (fields: Readonly<Record<string, Field<any, any>>>, data: Record<string, unknown>): Record<string, unknown> => {
  let out = data
  for (const [name, f] of Object.entries(fields)) {
    if (out[name] !== undefined) continue
    const d = fieldInfo(f).default
    if (d !== undefined) out = { ...out, [name]: d }
  }
  return out
}
