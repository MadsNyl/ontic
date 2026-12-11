/** The studio's model and messages: which spec, how deep, which layers, and what the pointer is over. */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"

export const LAYERS = ["Glossary", "Taxonomy", "Relations", "Constraints", "Invariants", "Behaviour", "Scenarios"] as const
export const Layer = { glossary: 0, taxonomy: 1, relations: 2, constraints: 3, invariants: 4, behaviour: 5, scenarios: 6 } as const

export const Tip = Schema.Struct({ lines: Schema.Array(Schema.String), x: Schema.Number, y: Schema.Number })
export type Tip = typeof Tip.Type

export const Model = Schema.Struct({
  specs: Schema.Array(Schema.String),
  spec: Schema.String,
  ready: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  entity: Schema.NullOr(Schema.String),
  action: Schema.NullOr(Schema.String),
  scenario: Schema.NullOr(Schema.Number),
  step: Schema.Number,
  playing: Schema.Boolean,
  playSeq: Schema.Number,
  layers: Schema.Array(Schema.Boolean),
  /** What the pointer is over, as `kind:name` (`e:Recipe`, `r:Author`, `i:loanLimit`, `a:checkOut`). */
  hot: Schema.NullOr(Schema.String),
  tip: Schema.NullOr(Tip),
  portrait: Schema.Boolean,
  fitSeq: Schema.Number,
  zoomSeq: Schema.Number,
  zoomBy: Schema.Number
})
export type Model = typeof Model.Type

export const Msg = UiSchema.TaggedEnum({
  Restored: {
    spec: Schema.String,
    entity: Schema.NullOr(Schema.String),
    action: Schema.NullOr(Schema.String),
    scenario: Schema.NullOr(Schema.Number),
    step: Schema.Number,
    layers: Schema.NullOr(Schema.Array(Schema.Boolean))
  },
  LoadedSpec: { id: Schema.String },
  FailedSpec: { message: Schema.String },
  PickedSpec: { id: Schema.String },
  Opened: { entity: Schema.String },
  OpenedAction: { entity: Schema.String, action: Schema.String },
  WentUp: {},
  WentHome: {},
  Toggled: { layer: Schema.Number },
  PickedScenario: { index: Schema.NullOr(Schema.Number) },
  Stepped: { step: Schema.Number },
  SteppedBy: { by: Schema.Number },
  PressedPlay: {},
  Ticked: { seq: Schema.Number },
  Hovered: { hot: Schema.NullOr(Schema.String), lines: Schema.Array(Schema.String), x: Schema.Number, y: Schema.Number },
  Left: {},
  Zoomed: { by: Schema.Number },
  Fitted: {},
  ChangedOrientation: { portrait: Schema.Boolean },
  Dove: { entity: Schema.String },
  Surfaced: {}
})
export type Msg = typeof Msg.Type
