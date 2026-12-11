/**
 * Ontic Studio: one canvas, four depths.
 *
 *   map      every entity as a card, grouped by taxonomy, with references, rules and roles
 *   entity   one card opened into its fields and state machine, its neighbours around it
 *   action   an action's inspector beside the machine: roles, inputs, guards, what it writes
 *   board    a scenario played step by step over the machines it moves
 *
 * The camera mount moves the world; the view only says what to fit.
 */
import { Effect, Schema } from "effect"
import { Command, Mount } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import {
  BookOpen, ChevronRight, Fingerprint, Footprints, Hexagon, Link2, Map as MapIcon, Maximize, Minus, Network, Pause, Play,
  Plus, SkipBack, SkipForward, Workflow, X
} from "lucide"
import { Camera } from "./camera.ts"
import {
  type Child, type H, avatar, card, chromeIcon, CONSTRAINT_ICON, fieldGlyph, fieldLines, hexagon, icon, inspector, link, machine, refEdge, rowColour, tip
} from "./draw.ts"
import { textWidth } from "./measure.ts"
import { type Box, centre, exit, pad, r, union } from "./geometry.ts"
import { type Board, type EntityScene, type MapLayout, boardLayout, entityScene, mapLayout } from "./layout.ts"
import { LAYERS, Layer, Model, Msg } from "./model.ts"
import { type Spec, type StepJson, fixtureIds, loadSpec, specOf } from "./spec.ts"

// ---------------------------------------------------------------- commands

const LoadSpec = Command.make("LoadSpec", { args: { id: Schema.String } }, ({ id }) =>
  Effect.tryPromise(() => loadSpec(id)).pipe(
    Effect.match({
      onSuccess: () => Msg.LoadedSpec({ id }),
      onFailure: (e) => Msg.FailedSpec({ message: String(e.cause ?? e) })
    })
  ))

const Wait = Command.make("Wait", { args: { ms: Schema.Number, seq: Schema.Number } }, ({ ms, seq }) =>
  Effect.sleep(ms).pipe(Effect.as(Msg.Ticked({ seq }))))

// The URL keeps where you are: #spec/Entity/action?scenario=2&step=3&layers=1111111
const ReadLocation = Command.make("ReadLocation", {}, () =>
  Effect.sync(() => {
    const [path = "", query = ""] = location.hash.replace(/^#/, "").split("?")
    const [spec, entity, action] = path.split("/").map(decodeURIComponent)
    const q = new URLSearchParams(query)
    const scenario = q.get("scenario")
    const layers = q.get("layers")
    return Msg.Restored({
      spec: spec && fixtureIds.includes(spec) ? spec : (fixtureIds[0] ?? "library"),
      entity: entity || null,
      action: action || null,
      scenario: scenario !== null && scenario !== "" ? Number(scenario) : null,
      step: Number(q.get("step") ?? 0) || 0,
      layers: layers && /^[01]{7}$/.test(layers) ? [...layers].map((c) => c === "1") : null
    })
  }))

const WriteLocation = Command.make("WriteLocation", { args: { hash: Schema.String } }, ({ hash }) =>
  Effect.sync(() => {
    if (location.hash !== hash) history.replaceState(null, "", hash || location.pathname)
  }))

/** Keeps the address in step with the model. */
const write = (m: Model) => WriteLocation.make({ hash: hashOf(m) }).pipe(Command.asNoop)

const hashOf = (m: Model) => {
  const path = [m.spec, m.entity, m.entity ? m.action : null].filter((x): x is string => !!x).map(encodeURIComponent).join("/")
  const q = new URLSearchParams()
  if (m.scenario !== null) {
    q.set("scenario", String(m.scenario))
    if (m.step) q.set("step", String(m.step))
  }
  if (m.layers.some((l) => !l)) q.set("layers", m.layers.map((l) => (l ? "1" : "0")).join(""))
  const qs = q.toString()
  return `#${path}${qs ? `?${qs}` : ""}`
}

// ---------------------------------------------------------------- scenes (cached per spec and shape)

const maps = new Map<string, MapLayout>()
const mapOf = (spec: Spec, portrait: boolean) => {
  const key = `${spec.id}|${portrait}`
  let hit = maps.get(key)
  if (!hit) maps.set(key, (hit = mapLayout(spec, portrait)))
  return hit
}
const scenes = new Map<string, EntityScene>()
const sceneOf = (spec: Spec, map: MapLayout, entity: string, action: string | null, portrait: boolean) => {
  const key = `${spec.id}|${entity}|${action}|${portrait}`
  let hit = scenes.get(key)
  if (!hit) scenes.set(key, (hit = entityScene(spec, entity, centre(map.cards.get(entity)!), action ?? undefined, portrait)))
  return hit
}
const boards = new Map<string, Board>()
const boardOf = (spec: Spec, scenario: number, portrait: boolean) => {
  const key = `${spec.id}|${scenario}|${portrait}`
  let hit = boards.get(key)
  if (!hit) boards.set(key, (hit = boardLayout(spec, scenario, portrait)))
  return hit
}

type Level = "map" | "entity" | "action" | "board"
const levelOf = (m: Model, spec: Spec | undefined): Level =>
  m.scenario !== null && spec?.studio?.traces?.[m.scenario] ? "board" : m.entity && spec?.entity.has(m.entity) ? (m.action && spec.action.has(m.action) ? "action" : "entity") : "map"

const insets = (m: Model) =>
  m.portrait
    ? { insetTop: 60, insetRight: 14, insetLeft: 14, insetBottom: m.scenario !== null ? 150 : 104 }
    : { insetTop: 64, insetRight: 64, insetLeft: 64, insetBottom: m.scenario !== null ? 104 : 40 }

const fitBox = (m: Model, spec: Spec): Box => {
  const map = mapOf(spec, m.portrait)
  switch (levelOf(m, spec)) {
    case "map": return map.bounds
    case "board": return pad(boardOf(spec, m.scenario!, m.portrait).bounds, 10)
    case "entity": {
      // A phone fits the panel; its neighbours are a pan away.
      const s = sceneOf(spec, map, m.entity!, null, m.portrait)
      return pad(m.portrait ? union([s.panel, ...[...s.roles.values()].map((p) => ({ x: p.x - 14, y: p.y - 14, w: 28, h: 28 }))]) : s.bounds, 10)
    }
    case "action": {
      const s = sceneOf(spec, map, m.entity!, m.action, m.portrait)
      return pad(m.portrait ? union([s.panel, ...(s.inspector ? [s.inspector.box] : [])]) : s.bounds, 10)
    }
  }
}

// ---------------------------------------------------------------- the scenario's rows over time

interface Row {
  readonly entity: string
  readonly state: string
}

/** Every row the scenario has touched by `step`, and the state it is in. */
const rowsAt = (steps: ReadonlyArray<StepJson>, step: number): Map<string, Row> => {
  const rows = new Map<string, Row>()
  for (const s of steps.slice(0, step + 1)) {
    for (const f of s.fired) if (f.change) rows.set(f.change.row, { entity: f.change.entity, state: f.change.to })
    for (const c of s.changes) rows.set(c.row, { entity: c.entity, state: c.to })
  }
  return rows
}

// ---------------------------------------------------------------- the component

const initial: Model = {
  specs: fixtureIds,
  spec: fixtureIds[0] ?? "library",
  ready: false,
  error: null,
  entity: null,
  action: null,
  scenario: null,
  step: 0,
  playing: false,
  playSeq: 0,
  layers: LAYERS.map(() => true),
  hot: null,
  tip: null,
  portrait: typeof window !== "undefined" && window.matchMedia("(max-width: 720px)").matches,
  fitSeq: 0,
  zoomSeq: 0,
  zoomBy: 1
}

const STEP_MS = 1100

/** Another place: the camera refits and the address follows. */
const goTo = (m: Model, patch: Partial<Model>): Model => ({ ...m, ...patch, tip: null, hot: null, fitSeq: m.fitSeq + 1 })
const wait = (seq: number) => Wait.make({ ms: STEP_MS, seq })
/** One level up: out of a scenario, then the action, then the entity. */
const up = (m: Model): Model | undefined =>
  m.scenario !== null
    ? goTo(m, { scenario: null, playing: false })
    : m.action
      ? goTo(m, { action: null })
      : m.entity
        ? goTo(m, { entity: null })
        : undefined

export const App = Html.component({
  name: "Studio",
  model: Model,
  message: Msg
}).make({
  init: ($) => $.set(initial).run(ReadLocation.make({})),
  update: {
    Restored: ($, r) =>
      $.evolve({ spec: r.spec, entity: r.entity, action: r.action, scenario: r.scenario, step: r.step, layers: r.layers ?? $.model.layers })
        .run(LoadSpec.make({ id: r.spec })),
    LoadedSpec: ($, { id }) => {
      if (id !== $.model.spec) return $
      const spec = specOf(id)!
      // Drop parts of a restored address the spec doesn't have.
      const entity = $.model.entity && spec.entity.has($.model.entity) ? $.model.entity : null
      const action = entity && $.model.action && spec.action.has($.model.action) ? $.model.action : null
      const scenario = $.model.scenario !== null && spec.studio?.traces?.[$.model.scenario] ? $.model.scenario : null
      const next = { ...$.model, ready: true, error: null, fitSeq: $.model.fitSeq + 1, entity, action, scenario, playing: false }
      return $.set(next).run(write(next))
    },
    FailedSpec: ($, { message }) => $.evolve({ error: message }),
    PickedSpec: ($, { id }) =>
      id === $.model.spec
        ? $
        : $.evolve({ spec: id, ready: false, entity: null, action: null, scenario: null, step: 0, playing: false, tip: null, hot: null })
          .run(LoadSpec.make({ id })),
    Opened: ($, { entity }) => {
      const next = goTo($.model, { entity, action: null, scenario: null, playing: false })
      return $.set(next).run(write(next))
    },
    OpenedAction: ($, { entity, action }) => {
      const same = $.model.entity === entity && $.model.action === action
      const next = goTo($.model, same ? { action: null } : { entity, action, scenario: null, playing: false })
      return $.set(next).run(write(next))
    },
    WentUp: ($) => {
      const next = up($.model)
      return next ? $.set(next).run(write(next)) : $.evolve({ tip: null, hot: null })
    },
    WentHome: ($) => {
      const next = goTo($.model, { entity: null, action: null, scenario: null, playing: false })
      return $.set(next).run(write(next))
    },
    Dove: ($, { entity }) => {
      if (levelOf($.model, specOf($.model.spec)) !== "map") return $
      const next = goTo($.model, { entity, action: null })
      return $.set(next).run(write(next))
    },
    Surfaced: ($) => {
      const next = up($.model)
      return next ? $.set(next).run(write(next)) : $
    },
    Toggled: ($, { layer }) => {
      const layers = $.model.layers.map((on, i) => (i === layer ? !on : on))
      const next = { ...$.model, layers, scenario: layer === Layer.scenarios && !layers[layer] ? null : $.model.scenario }
      return $.set(next).run(write(next))
    },
    PickedScenario: ($, { index }) => {
      if (index === null || index === $.model.scenario) {
        const next = goTo($.model, { scenario: null, playing: false })
        return $.set(next).run(write(next))
      }
      const seq = $.model.playSeq + 1
      const next = goTo($.model, { scenario: index, step: 0, playing: true, playSeq: seq })
      return $.set(next).run(write(next)).run(wait(seq))
    },
    Stepped: ($, { step }) => {
      const n = traceOf($.model)?.steps.length ?? 0
      const next = { ...$.model, step: Math.max(0, Math.min(n - 1, step)), playing: false }
      return $.set(next).run(write(next))
    },
    SteppedBy: ($, { by }) => {
      if ($.model.scenario === null) return $
      const n = traceOf($.model)?.steps.length ?? 0
      const next = { ...$.model, step: Math.max(0, Math.min(n - 1, $.model.step + by)), playing: false }
      return $.set(next).run(write(next))
    },
    PressedPlay: ($) => {
      if ($.model.scenario === null) return $
      if ($.model.playing) return $.evolve({ playing: false })
      const n = traceOf($.model)?.steps.length ?? 0
      const seq = $.model.playSeq + 1
      return $.evolve({ playing: true, playSeq: seq, step: $.model.step >= n - 1 ? 0 : $.model.step }).run(wait(seq))
    },
    Ticked: ($, { seq }) => {
      if (!$.model.playing || seq !== $.model.playSeq) return $
      const n = traceOf($.model)?.steps.length ?? 0
      if ($.model.step >= n - 1) return $.evolve({ playing: false })
      const next = { ...$.model, step: $.model.step + 1 }
      return $.set(next).run(write(next)).run(wait(seq))
    },
    Hovered: ($, { hot, lines, x, y }) => $.evolve({ hot, tip: lines.length ? { lines: lines.filter(Boolean), x, y } : null }),
    Left: ($) => ($.model.tip || $.model.hot ? $.evolve({ tip: null, hot: null }) : $),
    Zoomed: ($, { by }) => $.evolve({ zoomSeq: $.model.zoomSeq + 1, zoomBy: by }),
    Fitted: ($) => $.evolve({ fitSeq: $.model.fitSeq + 1 }),
    ChangedOrientation: ($, { portrait }) => (portrait === $.model.portrait ? $ : $.evolve({ portrait, fitSeq: $.model.fitSeq + 1 }))
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.shortcuts([
      { key: "Escape", message: Msg.WentUp() },
      ...(model.scenario !== null
        ? [
          { key: " ", message: Msg.PressedPlay() },
          { key: "]", message: Msg.SteppedBy({ by: 1 }) },
          { key: "[", message: Msg.SteppedBy({ by: -1 }) }
        ]
        : [])
    ]),
    HtmlSubscription.onMediaQuery("(max-width: 720px)", (portrait) => Msg.ChangedOrientation({ portrait }))
  ],
  view: (h, model) => {
    const spec = model.ready ? specOf(model.spec) : undefined
    return h.div.class("studio", model.portrait && "portrait").children(
      spec ? canvas(h, model, spec) : h.div.class("loading").children(fixtureIds.length === 0 ? "No specs yet: run `pnpm fixtures` in studio/ to write fixtures/*.json." : model.error ? `Could not load ${model.spec}: ${model.error}` : ""),
      spec ? chrome(h, model, spec) : null,
      model.tip ? tipView(h, model.tip) : null
    )
  }
})

const traceOf = (m: Model) => (m.scenario === null ? undefined : specOf(m.spec)?.studio?.traces?.[m.scenario])

// ---------------------------------------------------------------- the canvas


const canvas = (h: H, m: Model, spec: Spec) => {
  const level = levelOf(m, spec)
  const map = mapOf(spec, m.portrait)
  const scene = level === "entity" || level === "action" ? sceneOf(spec, map, m.entity!, m.action, m.portrait) : undefined
  const board = level === "board" ? boardOf(spec, m.scenario!, m.portrait) : undefined
  const fit = fitBox(m, spec)
  const depth = level === "map" ? 0 : level === "action" ? 2 : 1
  const camera = Camera({ fitX: fit.x, fitY: fit.y, fitW: fit.w, fitH: fit.h, fitSeq: m.fitSeq, zoomSeq: m.zoomSeq, zoomBy: m.zoomBy, depth, ...insets(m) })
    .pipe(Mount.map((g) => (g._tag === "dive" ? Msg.Dove({ entity: g.entity }) : Msg.Surfaced())))

  const lit = new Set(scene?.inspector?.writes.map((w) => w.entity) ?? [])
  const cards = spec.entities.map((e) => {
    const sat = scene?.satellites.get(e.name)
    const focused = scene?.entity === e.name
    const box = sat ?? (focused ? { ...map.cards.get(e.name)!, ...centreOn(map.cards.get(e.name)!, scene!.panel) } : map.cards.get(e.name)!)
    const hidden = level === "board" || focused || (scene !== undefined && !sat)
    const hot = m.hot === `e:${e.name}`
    return card(h, spec, e, box, {
      layers: m.layers,
      hot,
      dim: level === "action" && !!sat && !lit.has(e.name),
      hidden,
      lit: level === "action" && lit.has(e.name)
    })
  })

  return h.div.class("viewport", `level-${level}`).onMount(camera).children(
    h.svg.class("world-svg").attrs({ "aria-label": `${spec.name}: ${level}` }).children(
      defs(h),
      h.g.class("world").children(
        level === "map" ? mapUnder(h, m, spec, map) : null,
        scene ? entityUnder(h, m, spec, scene) : null,
        h.g.class("cards").children(...cards),
        level === "map" ? mapOver(h, m, spec, map) : null,
        scene ? entityOver(h, m, spec, scene) : null,
        board ? boardView(h, m, spec, board) : null
      )
    )
  )
}

/** The focused card's box moved to the panel's centre, so it grows from where it was. */
const centreOn = (b: Box, panel: Box) => ({ x: panel.x + panel.w / 2 - b.w / 2, y: panel.y + panel.h / 2 - b.h / 2 })

const defs = (h: H) =>
  h.defs.children(
    ...[["arrow", "a-line"], ["arrow-on", "a-on"], ["arrow-may", "a-may"], ["arrow-red", "a-red"]].map(([id, cls]) =>
      h.marker.attrs({ id: id!, viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" })
        .children(h.path.class(cls!).attr("d", "M0,1 L9,5 L0,9 z")))
  )

// ---- map

const mapUnder = (h: H, m: Model, spec: Spec, map: MapLayout) => {
  const edges = m.layers[Layer.relations]
    ? spec.entities.flatMap((e) =>
      e.fields.flatMap((f) => {
        if (f.kind !== "ref" || !f.target || f.target === e.name) return []
        const a = map.cards.get(e.name)
        const b = map.cards.get(f.target)
        if (!a || !b) return []
        const on = m.hot === `e:${e.name}` || m.hot === `e:${f.target}` || m.hot === `f:${e.name}.${f.name}`
        return [refEdge(h, `ref:${e.name}.${f.name}`, a, b, f.optional, [on && "on", !!m.hot?.startsWith("e:") && !on && "off"], [`${e.name}.${f.name} → ${f.target}`, f.optional ? "many to zero or one" : "many to one"], `f:${e.name}.${f.name}`)]
      }))
    : []
  // Concepts in each group that are not entities: one faint dot each.
  const concepts = new Map<string, Array<string>>()
  for (const [term, broader] of Object.entries(spec.taxonomy)) {
    if (spec.entity.has(term)) continue
    let at: string | undefined = broader
    while (at && !map.groups.some((g) => g.name === at)) at = spec.taxonomy[at]
    if (at) concepts.set(at, [...(concepts.get(at) ?? []), term])
  }
  return h.g.class("map-under", "appear").children(
    ...(m.layers[Layer.taxonomy]
      ? map.groups.map((g) =>
        h.g.key(`group:${g.name}`).class("group").children(
          h.rect.attrs({ x: r(g.box.x), y: r(g.box.y), width: r(g.box.w), height: r(g.box.h), rx: "16" }),
          h.svgText.class("t-group").attrs({ x: r(g.box.x + 14), y: r(g.box.y + 19) }).children(g.name),
          ...(m.layers[Layer.glossary]
            ? (concepts.get(g.name) ?? []).map((term, i) =>
              tip(h.circle.class("concept"), null, [term, spec.glossary[term]?.definition ?? `a kind of ${spec.taxonomy[term]}`])
                .attrs({ cx: r(g.box.x + 24 + textWidth(g.name.toUpperCase(), 10, 600) + g.name.length * 0.8 + i * 9), cy: r(g.box.y + 15.5), r: "2.6" }))
            : [])
        ))
      : []),
    ...edges
  )
}

const mapOver = (h: H, m: Model, spec: Spec, map: MapLayout) => {
  const roleLinks = m.layers[Layer.behaviour]
    ? spec.roles.flatMap((role) => {
      const at = map.roles.get(role.name)
      if (!at) return []
      return spec.entities.flatMap((e) => {
        const n = (spec.actionsOf.get(e.name) ?? []).filter((a) => a.by.includes(role.name)).length
        if (!n) return []
        const box = map.cards.get(e.name)!
        const on = m.hot === `r:${role.name}`
        return [link(h, `rl:${role.name}:${e.name}`, at, exit(box, at), ["role-link", on && "on", !!m.hot?.startsWith("r:") && !on && "off"]).style({ strokeWidth: String(Math.min(3, 0.8 + n * 0.35)) })]
      })
    })
    : []
  const invariants = m.layers[Layer.invariants]
    ? map.invariants.flatMap((spot) => {
      const inv = spec.invariants.find((i) => i.name === spot.name)!
      const reads = spec.invariantReads.get(spot.name) ?? []
      const on = m.hot === `i:${spot.name}`
      const lines = spot.pinned ? [] : reads.map((n) => link(h, `il:${spot.name}:${n}`, spot.at, exit(map.cards.get(n)!, spot.at), ["inv-link", n === inv.over && "over", on && "on"], 0.06))
      return [
        ...lines,
        tip(h.g.key(`inv:${spot.name}`).class("inv", on && "on"), `i:${spot.name}`, [spot.name, inv.description, `over ${inv.over}${reads.length > 1 ? ` · reads ${reads.filter((x) => x !== inv.over).join(", ")}` : ""}`, ...(inv.whenStates ? [`while ${inv.whenStates.join(" | ")}`] : [])])
          .children(h.polygon.attr("points", hexagon(spot.at.x, spot.at.y, 7.5)))
      ]
    })
    : []
  const roles = m.layers[Layer.behaviour]
    ? spec.roles.flatMap((role) => {
      const at = map.roles.get(role.name)
      if (!at) return []
      const n = spec.actions.filter((a) => a.by.includes(role.name)).length
      return [tip(h.g.key(`role:${role.name}`).class("role"), `r:${role.name}`, [role.name, role.description, `runs ${n} action${n === 1 ? "" : "s"}`]).children(avatar(h, role.name, at, 30))]
    })
    : []
  // A big spec draws its role and invariant lines faintly until something is hovered.
  const busy = roleLinks.length > 16 || map.invariants.filter((i) => !i.pinned).length > 6
  return h.g.class("map-over", "appear", busy && "busy").children(...roleLinks, ...invariants, ...roles)
}

// ---- entity and action

const entityUnder = (h: H, m: Model, spec: Spec, s: EntityScene) => {
  const e = spec.entity.get(s.entity)!
  const refs = m.layers[Layer.relations]
    ? [
      // Each reference field to the card it points at.
      ...s.fields.flatMap((f) => {
        const target = f.field.kind === "ref" && f.field.target ? s.satellites.get(f.field.target) : undefined
        if (!target) return []
        const from = { x: f.at.x - 9, y: f.at.y }
        const to = exit(target, from)
        return [link(h, `fr:${f.field.name}`, from, to, ["field-link", f.field.optional && "optional"], 0.04)]
      }),
      // Cards that point at this one.
      ...spec.entities.flatMap((o) =>
        o.fields.flatMap((f) => {
          const sat = s.satellites.get(o.name)
          if (f.kind !== "ref" || f.target !== e.name || !sat) return []
          return [refEdge(h, `in:${o.name}.${f.name}`, sat, s.panel, f.optional, [], [`${o.name}.${f.name} → ${e.name}`], `f:${o.name}.${f.name}`)]
        }))
    ]
    : []
  return h.g.class("entity-under").children(...refs)
}

const entityOver = (h: H, m: Model, spec: Spec, s: EntityScene) => {
  const e = spec.entity.get(s.entity)!
  const p = s.panel
  const constraints = spec.constraints.filter((c) => c.entity === e.name)
  const invariants = spec.invariants.filter((i) => (spec.invariantReads.get(i.name) ?? []).includes(e.name))
  const ins = s.inspector
  const actionNode = ins ? s.machine.actions.find((a) => a.name === ins.action) : undefined
  const roleOn = (role: string) => m.hot === `r:${role}`
  const glossary = spec.glossary[e.name]
  return h.g.class("entity-over", invariants.length > 4 && "busy").children(
    // Roles above the panel; hovering one lights the actions it may run.
    ...(m.layers[Layer.behaviour]
      ? [...s.roles].map(([role, at]) =>
        tip(h.g.key(`prole:${role}`).class("role", "appear", ins && !spec.action.get(ins.action)!.by.includes(role) && "off"), `r:${role}`, [role, `runs ${(spec.actionsOf.get(e.name) ?? []).filter((a) => a.by.includes(role)).map((a) => a.name).join(", ")}`])
          .children(avatar(h, role, at, 24)))
      : []),
    h.g.key(`panel:${e.name}`).class("panel-g", "grow").style({ transformOrigin: `${r(p.x + p.w / 2)}px ${r(p.y + p.h / 2)}px` }).children(
      h.rect.class("panel").attrs({ x: r(p.x), y: r(p.y), width: r(p.w), height: r(p.h), rx: "16" }),
      tip(h.svgText.class("t-title"), `e:${e.name}`, [e.name, ...(glossary ? [glossary.definition] : [])]).attrs({ x: r(p.x + 22), y: r(p.y + 30) }).children(e.name),
      ...(m.layers[Layer.constraints]
        ? constraints.map((c, i) =>
          tip(h.g.class("badge", "rule"), `c:${c.name}`, [c.name, c.kind, c.message, ...(c.whenStates ? [`while ${c.whenStates.join(" | ")}`] : [])]).children(
            h.circle.attrs({ cx: r(p.x + p.w - 22 - i * 22), cy: r(p.y + 24), r: "9" }),
            icon(h, CONSTRAINT_ICON(c.kind), p.x + p.w - 22 - i * 22, p.y + 24, 11)
          ))
        : []),
      ...(m.layers[Layer.invariants]
        ? invariants.map((inv, i) =>
          tip(h.g.class("inv"), `i:${inv.name}`, [inv.name, inv.description, `reads ${(spec.invariantReads.get(inv.name) ?? []).join(", ")}`])
            .children(h.polygon.attr("points", hexagon(p.x + p.w - 22 - i * 20, p.y + p.h, 7.5))))
        : []),
      ...s.fields.map((f) =>
        tip(h.g.class("field-row"), f.field.kind === "ref" ? `e:${f.field.target}` : null, fieldLines(f.field)).children(
          fieldGlyph(h, f.field.kind, f.field.optional, f.at.x, f.at.y, 16),
          h.svgText.class("t-field").attrs({ x: r(f.at.x + 14), y: r(f.at.y + 4) }).children(f.field.name)
        )),
      machine(h, spec, s.machine, { entity: e.name, focus: ins?.action ?? null, hot: m.hot, clickable: true, timers: m.layers[Layer.behaviour]! })
    ),
    // Invariant links from the panel's hexagons to the other entities they read.
    ...(m.layers[Layer.invariants]
      ? invariants.flatMap((inv, i) => {
        const at = { x: p.x + p.w - 22 - i * 20, y: p.y + p.h }
        return (spec.invariantReads.get(inv.name) ?? []).filter((n) => n !== e.name && s.satellites.has(n))
          .map((n) => link(h, `pil:${inv.name}:${n}`, at, exit(s.satellites.get(n)!, at), ["inv-link", m.hot === `i:${inv.name}` && "on"], 0.08))
      })
      : []),
    // Role links: only for the hovered role.
    ...[...s.roles].flatMap(([role, at]) =>
      roleOn(role)
        ? s.machine.actions.filter((a) => spec.action.get(a.name)?.by.includes(role) && !a.foreign)
          .map((a) => link(h, `prl:${role}:${a.name}`, at, centre(a.box), ["role-link", "on"], 0.1))
        : []),
    ...(ins
      ? [
        actionNode ? link(h, "ins-link", { x: actionNode.box.x + actionNode.box.w, y: centre(actionNode.box).y }, { x: ins.box.x, y: ins.box.y + 28 }, ["ins-link"], -0.08) : null,
        inspector(h, spec, ins),
        ...ins.writes.map((w) => {
          const target = w.entity === e.name ? p : s.satellites.get(w.entity)
          if (!target) return null
          const from = { x: ins.box.x + ins.box.w, y: w.at.y }
          const to = exit(target, from)
          const start = to.x < from.x - 10 ? { x: ins.box.x, y: w.at.y } : from
          return link(h, `wl:${w.how}:${w.label}`, start, to, ["write-link", w.how], 0.1).attr("marker-end", "url(#arrow-on)")
        })
      ]
      : [])
  )
}

// ---- the scenario board

const boardView = (h: H, m: Model, spec: Spec, board: Board) => {
  const trace = spec.studio!.traces![m.scenario!]!
  const step = trace.steps[m.step]
  const rows = rowsAt(trace.steps, m.step)
  const visited = new Set(trace.steps.slice(0, m.step).flatMap((s) => [s.action, ...s.fired.flatMap((f) => (f.action ? [f.action] : []))]))
  const firedNow = new Set(step?.fired.flatMap((f) => (f.action ? [f.action] : [])) ?? [])
  const refusal = step && !step.ok ? step.refused[0] : undefined
  const tokens: Array<Child> = []
  for (const c of board.cards) {
    const counts = new Map<string, number>()
    for (const [row, at] of rows) {
      if (at.entity !== c.entity) continue
      const pill = c.machine.states.find((s) => s.name === at.state) ?? c.machine.states[0]
      if (!pill) continue
      const i = counts.get(pill.name) ?? 0
      counts.set(pill.name, i + 1)
      const x = pill.box.x + 10 + (i % 8) * 10
      const y = pill.box.y + pill.box.h + 7 + Math.floor(i / 8) * 10
      const moved = step?.changes.some((ch) => ch.row === row) || step?.fired.some((f) => f.change?.row === row)
      tokens.push(tip(h.g.key(`tok:${row}`).class("token", moved && "moved").style({ transform: `translate(${r(x)}px, ${r(y)}px)`, "--c": rowColour(row) }), null, [row.replace(/^@/, ""), `${at.entity} · ${at.state}`])
        .children(h.circle.attrs({ cx: "0", cy: "0", r: "4.6" })))
    }
  }
  return h.g.key(`board:${m.scenario}`).class("board", "appear").children(
    ...board.cards.map((c) => {
      const isCurrent = step?.entity === c.entity
      const node = isCurrent && step ? c.machine.actions.find((a) => a.name === step.action) : undefined
      const gates = node && refusal ? spec.checksOf(spec.action.get(step!.action)!) : []
      const refusedGate = refusal ? gates.find((g) => g.name === refusal.rule) : undefined
      return h.g.key(`bc:${c.entity}`).class("board-card", isCurrent && "current").children(
        h.rect.class("panel").attrs({ x: r(c.box.x), y: r(c.box.y), width: r(c.box.w), height: r(c.box.h), rx: "14" }),
        h.svgText.class("t-name").attrs({ x: r(c.box.x + 16), y: r(c.box.y + 22) }).children(c.entity),
        machine(h, spec, c.machine, {
          entity: c.entity,
          clickable: false,
          timers: true,
          visited,
          hot: firedNow.size ? null : m.hot,
          current: isCurrent && step
            ? { action: step.action, from: step.from, to: step.to, refused: !step.ok }
            : [...firedNow].find((a) => c.machine.actions.some((x) => x.name === a))
              ? { action: [...firedNow].find((a) => c.machine.actions.some((x) => x.name === a))!, refused: false }
              : undefined
        }),
        // A refused step: the guard chain pops out of the action, the refusing gate flashes.
        node && refusal
          ? h.g.key(`refusal:${m.step}`).class("refusal").children(
            ...(gates.length && refusedGate
              ? gates.map((g, i) =>
                tip(h.g.class("gate", g.name === refusal.rule && "refusing"), null, [g.name, ...(g.name === refusal.rule ? [`refused${refusal.tag ? ` with ${refusal.tag}` : ""}`] : ["passed"])]).children(
                  h.circle.class("gate-dot").attrs({ cx: r(node.box.x + 8 + i * 15), cy: r(node.box.y - 11), r: "5.5" })
                ))
              : [tip(h.g.class("gate", "refusing"), null, [refusal.rule, `${refusal.layer} refused${refusal.tag ? ` with ${refusal.tag}` : ""}`]).children(
                refusal.layer === "invariant"
                  ? h.polygon.class("gate-dot").attr("points", hexagon(node.box.x + 8, node.box.y - 12, 7))
                  : h.circle.class("gate-dot").attrs({ cx: r(node.box.x + 8), cy: r(node.box.y - 12), r: "6" })
              )])
          )
          : null
      )
    }),
    h.g.class("tokens").children(...tokens)
  )
}

// ---------------------------------------------------------------- chrome (screen space)

const LAYER_ICON = [BookOpen, Network, Link2, Fingerprint, Hexagon, Workflow, Footprints]

const chrome = (h: H, m: Model, spec: Spec) => {
  const level = levelOf(m, spec)
  const trace = traceOf(m)
  const scenarios = spec.studio?.traces ?? []
  return h.div.class("chrome").attr("data-chrome", "").children(
    // Where you are: dots and names, each a way back up.
    h.nav.class("crumbs").attr("aria-label", "Where you are").children(
      crumbButton(h, Msg.WentHome(), [chromeIcon(h, MapIcon, 15)], level === "map", ["Domain map", spec.name]),
      ...(m.entity && level !== "board"
        ? [chromeIcon(h, ChevronRight, 12), crumbButton(h, Msg.Opened({ entity: m.entity }), [h.span(m.entity)], level === "entity", [])]
        : []),
      ...(m.action && level === "action" ? [chromeIcon(h, ChevronRight, 12), crumbButton(h, Msg.WentUp(), [h.span(m.action)], true, [])] : []),
      ...(level === "board" ? [chromeIcon(h, ChevronRight, 12), crumbButton(h, Msg.WentUp(), [chromeIcon(h, Footprints, 14), h.span(`${m.scenario! + 1}`)], true, [scenarios[m.scenario!]?.scenario ?? ""])] : [])
    ),
    h.div.class("specs").attr("role", "tablist").children(
      ...m.specs.map((id) =>
        h.button.class("spec", id === m.spec && "on").attrs({ type: "button", role: "tab", "aria-selected": `${id === m.spec}` })
          .on("click", Msg.PickedSpec({ id })).children(id))
    ),
    // The ladder: one square per layer, toggling what the canvas draws.
    h.div.class("rail").attr("aria-label", "Layers").children(
      ...LAYERS.map((name, i) =>
        tip(h.button.class("layer", m.layers[i] && "on").attrs({ type: "button", "aria-pressed": `${!!m.layers[i]}`, "aria-label": name }), null, [`${i + 1} · ${name}`, m.layers[i] ? "shown" : "hidden"])
          .on("click", Msg.Toggled({ layer: i })).children(chromeIcon(h, LAYER_ICON[i]!, 13)))
    ),
    m.layers[Layer.scenarios] && scenarios.length
      ? h.div.class("scenarios").attr("aria-label", "Scenarios").children(
        ...scenarios.map((t, i) =>
          tip(h.button.class("scn", t.passed ? "pass" : "fail", m.scenario === i && "on").attrs({ type: "button", "aria-label": t.scenario }), null, [
            t.scenario,
            `${t.steps.length} steps · ${t.steps.filter((s) => !s.ok).length} refused${t.passed ? "" : " · does not replay as written"}`
          ]).on("click", Msg.PickedScenario({ index: i })))
      )
      : null,
    h.div.class("zoom").children(
      tip(h.button.class("zb").attrs({ type: "button", "aria-label": "Zoom in" }), null, ["Zoom in", "+"]).on("click", Msg.Zoomed({ by: 1.35 })).children(chromeIcon(h, Plus, 15)),
      tip(h.button.class("zb").attrs({ type: "button", "aria-label": "Zoom out" }), null, ["Zoom out", "−"]).on("click", Msg.Zoomed({ by: 1 / 1.35 })).children(chromeIcon(h, Minus, 15)),
      tip(h.button.class("zb").attrs({ type: "button", "aria-label": "Fit" }), null, ["Fit to view", "0"]).on("click", Msg.Fitted()).children(chromeIcon(h, Maximize, 14))
    ),
    trace ? timeline(h, m, spec, trace) : null
  )
}

const crumbButton = (h: H, msg: Msg, children: ReadonlyArray<Child>, current: boolean, lines: ReadonlyArray<string>) => {
  const b = h.button.class("crumb", current && "on").attrs({ type: "button", ...(current ? { "aria-current": "page" } : {}) }).on("click", msg).children(...children)
  return lines.length ? tip(b, null, lines) : b
}

const timeline = (h: H, m: Model, spec: Spec, trace: NonNullable<ReturnType<typeof traceOf>>) => {
  const step = trace.steps[m.step]
  const outcome = (s: StepJson) => (s.action === "tick" ? "tick" : !s.passed ? "bad" : s.ok ? "ok" : "refused")
  return h.div.class("timeline").children(
    h.div.class("now").children(
      step
        ? h.span.class("now-inner", outcome(step)).children(
          step.action === "tick"
            ? h.span.class("now-action").children(`+${Math.round((step.after ?? 0) / 3600000)}h`)
            : h.span.class("now-action").children(step.action),
          step.role && step.action !== "tick" ? h.span.class("now-role").children(initialsOf(step.role)) : null,
          h.span.class("now-mark").children(step.action === "tick" ? (step.fired.length ? `${step.fired.filter((f) => f.timer).length}⏱` : "⏱") : step.ok ? "✓" : "✕")
        )
        : null
    ),
    h.div.class("bar").children(
      h.button.class("tb").attrs({ type: "button", "aria-label": "Back" }).on("click", Msg.SteppedBy({ by: -1 })).children(chromeIcon(h, SkipBack, 14)),
      h.button.class("tb", "play").attrs({ type: "button", "aria-label": m.playing ? "Pause" : "Play" }).on("click", Msg.PressedPlay()).children(chromeIcon(h, m.playing ? Pause : Play, 15)),
      h.button.class("tb").attrs({ type: "button", "aria-label": "Forward" }).on("click", Msg.SteppedBy({ by: 1 })).children(chromeIcon(h, SkipForward, 14)),
      h.div.class("steps").children(
        ...trace.steps.map((s, i) =>
          tip(h.button.class("st", outcome(s), i === m.step && "on", i < m.step && "past").attrs({ type: "button", "aria-label": `Step ${i + 1}: ${s.action}` }), null, [
            `${i + 1}. ${s.action}`,
            ...(s.role && s.action !== "tick" ? [`as ${s.role}${s.actor ? ` ${s.actor.replace(/^@/, "")}` : ""}`] : []),
            ...(s.ok ? (s.from && s.to && s.from !== s.to ? [`${s.from} → ${s.to}`] : []) : s.refused.map((v) => `refused by ${v.rule}${v.tag ? ` (${v.tag})` : ""}`)),
            ...(s.fired.length ? [`timers: ${s.fired.flatMap((f) => (f.action ? [f.action] : [])).join(", ")}`] : [])
          ]).on("click", Msg.Stepped({ step: i })))
      ),
      h.button.class("tb").attrs({ type: "button", "aria-label": "Close scenario" }).on("click", Msg.PickedScenario({ index: null })).children(chromeIcon(h, X, 14))
    )
  )
}

const initialsOf = (role: string) => {
  const caps = role.match(/[A-Z]/g) ?? []
  return (caps.length >= 2 ? caps[0]! + caps[1]! : role.slice(0, 2)).toUpperCase()
}

const tipView = (h: H, t: { readonly lines: ReadonlyArray<string>; readonly x: number; readonly y: number }) =>
  h.div.class("tip").attr("role", "tooltip").style({ left: `min(${r(t.x + 14)}px, calc(100vw - 280px))`, top: `min(${r(t.y + 16)}px, calc(100vh - 120px))` }).children(
    h.div.class("tip-title").children(t.lines[0] ?? ""),
    ...t.lines.slice(1).map((l) => h.div.class("tip-line").children(l))
  )
