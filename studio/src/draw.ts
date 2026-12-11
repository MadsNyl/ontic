/**
 * SVG pieces: glyphs, entity cards, state machines, edges and the action
 * inspector. Each takes the builder `h` and positions in world units.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
  Ban, CalendarRange, CaseSensitive, CirclePlus, Clock3, Coins, Fingerprint, Hash, type IconNode, List, ListOrdered,
  Link2, Lock, Megaphone, Type, PencilLine, Repeat, Repeat2, Shield, ToggleLeft, User, Zap
} from "lucide"
import { type Box, type Point, angle, centre, exit, r } from "./geometry.ts"
import { CHIP, ENTRY, type Inspector, type Machine, cardShape, chipAt, miniPill } from "./layout.ts"
import { textWidth } from "./measure.ts"
import { Msg } from "./model.ts"
import type { ConstraintJson, EntityJson, FieldKind, Spec } from "./spec.ts"

export type H = Html.H<Msg>
export type Child = View.Input<Msg, never>

// ---------------------------------------------------------------- small things

const shape = (h: H, [tag, attrs]: IconNode[number]) => {
  const values = Object.fromEntries(Object.entries(attrs).map(([name, value]) => [name, String(value)]))
  switch (tag) {
    case "path": return h.path.attrs(values)
    case "circle": return h.circle.attrs(values)
    case "rect": return h.rect.attrs(values)
    case "line": return h.line.attrs(values)
    case "polyline": return h.polyline.attrs(values)
    case "polygon": return h.polygon.attrs(values)
    case "ellipse": return h.ellipse.attrs(values)
    default: return null
  }
}

/** A Lucide icon centred on (cx, cy). */
export const icon = (h: H, node: IconNode, cx: number, cy: number, size: number, cls = "ic") =>
  h.svg.class(cls).attrs({
    x: r(cx - size / 2), y: r(cy - size / 2), width: r(size), height: r(size), viewBox: "0 0 24 24",
    fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round"
  }).children(node.map((n) => shape(h, n)))

/** An HTML-side Lucide icon, for the chrome. */
export const chromeIcon = (h: H, node: IconNode, size = 16) =>
  h.svg.attrs({
    width: String(size), height: String(size), viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true"
  }).children(node.map((n) => shape(h, n)))

/** Hover shows a tip and marks `hot`; leaving clears both. A tap does the same on touch screens. */
export const tip = <E extends { on: (...args: Array<any>) => any }>(el: E, hot: string | null, lines: ReadonlyArray<string>): E =>
  el
    .on("pointerenter", (p: { x: number; y: number }) => Msg.Hovered({ hot, lines: [...lines], x: p.x, y: p.y }))
    .on("pointerleave", Msg.Left())

export const FIELD_ICON: Record<FieldKind, IconNode> = {
  text: Type, int: Hash, money: Coins, time: Clock3, bool: ToggleLeft, ref: Link2, enum: List
}

export const CONSTRAINT_ICON = (kind: string): IconNode =>
  kind === "unique" ? Fingerprint : kind === "noOverlap" ? CalendarRange : kind === "disjoint" ? Ban : kind === "ordered" ? ListOrdered : Shield

const KIND_WORD: Record<FieldKind, string> = { text: "text", int: "number", money: "money", time: "time", bool: "yes/no", ref: "→", enum: "one of" }

export const fieldLines = (f: { name: string; kind: FieldKind; optional: boolean; target?: string | undefined; values?: ReadonlyArray<string> | undefined; min?: number | undefined; max?: number | undefined; doc?: string | undefined }) => [
  f.name,
  `${f.kind === "ref" ? `→ ${f.target}` : KIND_WORD[f.kind]}${f.optional ? " · optional" : ""}${f.min !== undefined || f.max !== undefined ? ` · ${f.min ?? ""}…${f.max ?? ""}` : ""}`,
  ...(f.values ? [f.values.join(" · ")] : []),
  ...(f.doc ? [f.doc] : [])
]

/** A field's glyph: a small disc with the kind's icon. Optional fields are hollow. */
export const fieldGlyph = (h: H, kind: FieldKind, optional: boolean, cx: number, cy: number, size = CHIP) =>
  h.g.class("glyph", `k-${kind}`, optional && "optional").children(
    h.circle.attrs({ cx: r(cx), cy: r(cy), r: r(size / 2) }),
    icon(h, FIELD_ICON[kind], cx, cy, size * 0.62)
  )

export const hexagon = (cx: number, cy: number, s: number) =>
  Array.from({ length: 6 }, (_, i) => {
    const a = Math.PI / 6 + (i * Math.PI) / 3
    return `${r(cx + s * Math.cos(a))},${r(cy + s * Math.sin(a))}`
  }).join(" ")

export const initials = (name: string) => {
  const caps = name.match(/[A-Z]/g) ?? []
  return (caps.length >= 2 ? caps[0]! + caps[1]! : name.slice(0, 2)).toUpperCase()
}

const hue = (s: string) => {
  let n = 0
  for (const c of s) n = (n * 31 + c.charCodeAt(0)) >>> 0
  return n % 360
}

/** A role's avatar: a disc with its initials, tinted by name. */
export const avatar = (h: H, role: string, at: Point, size: number, cls?: string | false) =>
  h.g.class("avatar", cls).style({ "--h": String(hue(role)) }).children(
    h.circle.attrs({ cx: r(at.x), cy: r(at.y), r: r(size / 2) }),
    role === "System"
      ? icon(h, Zap, at.x, at.y, size * 0.5)
      : h.svgText.attrs({ x: r(at.x), y: r(at.y + size * 0.13), "text-anchor": "middle", "font-size": r(size * 0.36) }).children(initials(role))
  )

export const rowColour = (row: string) => `hsl(${hue(row)} 62% 52%)`

// ---------------------------------------------------------------- entity cards

export interface CardOptions {
  readonly layers: ReadonlyArray<boolean>
  readonly hot: boolean
  readonly dim: boolean
  readonly hidden: boolean
  readonly lit: boolean
}

const constraintLines = (c: ConstraintJson) => [
  c.name,
  `${c.kind}${c.fields ? ` · ${c.fields.join(", ")}` : ""}${c.key ? ` · per ${c.key.join(", ")}` : ""}${c.start ? ` · ${c.start}–${c.end}` : ""}${c.before ? ` · ${c.before} < ${c.after}` : ""}`,
  ...(c.whenStates ? [`while ${c.whenStates.join(" | ")}`] : []),
  c.message
]

/** An entity card: name, field glyphs, then a dot per state and per action. */
export const card = (h: H, spec: Spec, e: EntityJson, box: Box, o: CardOptions) => {
  const s = cardShape(spec, e)
  const constraints = spec.constraints.filter((c) => c.entity === e.name)
  const actions = spec.actionsOf.get(e.name) ?? []
  const glossary = spec.glossary[e.name]
  const statesX = 14
  const actionsX = statesX + e.states.length * 9 + (e.states.length ? 10 : 0)
  return h.g.key(`card:${e.name}`)
    .class("card-g", o.hot && "hot", o.dim && "dim", o.hidden && "gone", o.lit && "lit")
    .attr("data-dive", o.hidden ? undefined : e.name)
    .style({ transform: `translate(${r(box.x)}px, ${r(box.y)}px)` })
    .on("click", Msg.Opened({ entity: e.name }))
    .children(
      tip(h.rect.class("card").attrs({ x: "0", y: "0", width: r(s.w), height: r(s.h), rx: "10" }), `e:${e.name}`, [
        e.name,
        ...(glossary ? [glossary.definition] : []),
        `${e.fields.length} fields · ${e.states.length} states · ${actions.length} actions`
      ]),
      h.svgText.class("t-name").attrs({ x: "14", y: "24" }).children(e.name),
      e.appendOnly ? icon(h, Lock, 14 + textWidth(e.name, 13, 600) + 11, 19.5, 11, "ic muted") : null,
      o.layers[0] && glossary ? h.circle.class("gloss-dot").attrs({ cx: "6", cy: "6", r: "2.2" }) : null,
      ...(o.layers[3]
        ? constraints.slice(0, 4).map((c, i) =>
          tip(h.g.class("badge", "rule"), `c:${c.name}`, constraintLines(c)).children(
            h.circle.attrs({ cx: r(s.w - 16 - i * 17), cy: "19", r: "7.5" }),
            icon(h, CONSTRAINT_ICON(c.kind), s.w - 16 - i * 17, 19, 9)
          ))
        : []),
      ...(o.layers[2]
        ? e.fields.map((f, i) => {
          const p = chipAt(i)
          return tip(h.g.class("chip-hit"), null, fieldLines(f)).children(fieldGlyph(h, f.kind, f.optional, p.x, p.y))
        })
        : []),
      ...(o.layers[5]
        ? [
          ...e.states.map((st, i) =>
            h.circle.class("sdot", st === e.initial && "initial", e.final.includes(st) && "final")
              .attrs({ cx: r(statesX + 3.5 + i * 9), cy: r(s.dotsY + 4), r: "3.2" })),
          ...actions.map((a, i) =>
            h.rect.class("adot", a.internal && "internal")
              .attrs({ x: r(actionsX + i * 9), y: r(s.dotsY + 1), width: "6", height: "6", rx: "1.5" }))
        ]
        : [])
    )
}

// ---------------------------------------------------------------- edges

/** Many-to-one: a crow's foot at the referencing end, a bar (or a ring when optional) at the referenced end. */
export const refEdge = (h: H, key: string, from: Box, to: Box, optional: boolean, cls: ReadonlyArray<string | false>, lines: ReadonlyArray<string>, hot: string) => {
  const a = exit(from, centre(to))
  const b = exit(to, centre(from))
  const horizontal = Math.abs(a.x - b.x) > Math.abs(a.y - b.y) * 0.8
  const out = horizontal ? { x: Math.sign(b.x - a.x), y: 0 } : { x: 0, y: Math.sign(b.y - a.y) }
  // Leave and enter perpendicular to the card's side.
  const sideA = horizontal ? { x: out.x > 0 ? from.x + from.w : from.x, y: a.y } : { x: a.x, y: out.y > 0 ? from.y + from.h : from.y }
  const sideB = horizontal ? { x: out.x > 0 ? to.x : to.x + to.w, y: b.y } : { x: b.x, y: out.y > 0 ? to.y : to.y + to.h }
  const m = horizontal ? Math.abs(sideB.x - sideA.x) / 2 : Math.abs(sideB.y - sideA.y) / 2
  const d = `M${r(sideA.x)},${r(sideA.y)} C${r(sideA.x + out.x * m)},${r(sideA.y + out.y * m)} ${r(sideB.x - out.x * m)},${r(sideB.y - out.y * m)} ${r(sideB.x)},${r(sideB.y)}`
  const foot = (p: Point, dir: Point) => {
    const n = { x: -dir.y, y: dir.x }
    const tip = { x: p.x + dir.x * 9, y: p.y + dir.y * 9 }
    return `M${r(p.x + n.x * 5)},${r(p.y + n.y * 5)} L${r(tip.x)},${r(tip.y)} L${r(p.x - n.x * 5)},${r(p.y - n.y * 5)} M${r(p.x)},${r(p.y)} L${r(tip.x)},${r(tip.y)}`
  }
  const bar = (p: Point, dir: Point) => {
    const n = { x: -dir.y, y: dir.x }
    const q = { x: p.x - dir.x * 7, y: p.y - dir.y * 7 }
    return `M${r(q.x + n.x * 5)},${r(q.y + n.y * 5)} L${r(q.x - n.x * 5)},${r(q.y - n.y * 5)}`
  }
  const ringAt = { x: sideB.x - out.x * 8, y: sideB.y - out.y * 8 }
  return tip(h.g.key(key).class("edge", ...cls), hot, lines).children(
    h.path.class("hit").attr("d", d),
    h.path.class("line").attr("d", d),
    h.path.class("mark").attr("d", foot(sideA, out)),
    optional
      ? h.circle.class("ring").attrs({ cx: r(ringAt.x), cy: r(ringAt.y), r: "3.2" })
      : h.path.class("mark").attr("d", bar(sideB, out))
  )
}

/** A soft line between two boxes (or points), for roles, invariants and effects. */
export const link = (h: H, key: string, a: Point, b: Point, cls: ReadonlyArray<string | false>, bend = 0.12) => {
  const mx = (a.x + b.x) / 2 - (b.y - a.y) * bend
  const my = (a.y + b.y) / 2 + (b.x - a.x) * bend
  return h.path.key(key).class("link", ...cls).attr("d", `M${r(a.x)},${r(a.y)} Q${r(mx)},${r(my)} ${r(b.x)},${r(b.y)}`)
}

// ---------------------------------------------------------------- state machines

export interface MachineOptions {
  readonly entity: string
  readonly focus?: string | null | undefined
  readonly hot?: string | null | undefined
  readonly clickable: boolean
  /** Board mode: actions that were stepped through, the current one, and a refusal to flash. */
  readonly current?: { readonly action: string; readonly from?: string | undefined; readonly to?: string | undefined; readonly refused: boolean } | undefined
  readonly visited?: ReadonlySet<string> | undefined
  readonly timers: boolean
}

const arrowTo = (from: Point, toBox: Box, inset = 0) => {
  const p = exit(toBox, from)
  const a = angle(from, p)
  return { x: p.x - Math.cos(a) * inset, y: p.y - Math.sin(a) * inset }
}

export const machine = (h: H, spec: Spec, m: Machine, o: MachineOptions) => {
  const pill = new Map(m.states.map((s) => [s.name, s]))
  const timerStates = new Set(spec.timers.filter((t) => t.entity === o.entity).map((t) => t.state))
  const edges: Array<Child> = []
  const nodes: Array<Child> = []
  for (const a of m.actions) {
    const c = centre(a.box)
    const focused = o.focus === a.name
    const current = o.current?.action === a.name
    const hot = o.hot === `a:${a.name}`
    const state = (focused || current) ? "on" : o.focus ? "off" : hot ? "on" : ""
    const visited = o.visited?.has(a.name)
    const cls = ["mx", state, visited && "visited", current && o.current?.refused && "refused", a.foreign && "foreign"] as const
    for (const f of a.from) {
      const src = f === ENTRY ? m.entry : pill.get(f) ? centre(pill.get(f)!.box) : undefined
      if (!src) continue
      const start = f === ENTRY ? src : exit(pill.get(f)!.box, c)
      const onPath = current && (o.current?.from === undefined || o.current.from === f)
      edges.push(h.path.key(`in:${a.name}:${f}`).class(...cls, "in", onPath && "path").attr("d", `M${r(start.x)},${r(start.y)} L${r(exit(a.box, start).x)},${r(exit(a.box, start).y)}`))
    }
    if (a.to !== undefined && pill.get(a.to) && !(a.from.length === 1 && a.from[0] === a.to)) {
      const start = exit(a.box, centre(pill.get(a.to)!.box))
      const end = arrowTo(c, pill.get(a.to)!.box, 1)
      edges.push(h.path.key(`out:${a.name}`).class(...cls.map((c) => (c === "on" && current && o.current?.refused ? "" : c)), "out", current && !o.current?.refused && "path").attr("d", `M${r(start.x)},${r(start.y)} L${r(end.x)},${r(end.y)}`))
    }
    for (const w of a.writes) {
      const target = pill.get(w)
      if (!target) continue
      const start = exit(a.box, centre(target.box))
      const end = arrowTo(c, target.box, 1)
      edges.push(h.path.key(`w:${a.name}:${w}`).class(...cls, "may").attr("d", `M${r(start.x)},${r(start.y)} L${r(end.x)},${r(end.y)}`))
    }
    const stays = !a.foreign && (a.to === undefined || (a.from.length === 1 && a.from[0] === a.to))
    const action = spec.action.get(a.name)
    const lines = [
      a.name,
      ...(a.foreign ? [`${action?.entity} action that may move this entity`] : []),
      ...(action?.by.length ? [`by ${action.by.join(", ")}`] : ["run by the system"]),
      ...(a.timer ? [`on timer ${a.timer}`] : []),
      ...(stays ? ["stays in its state"] : [])
    ]
    const body = a.labelled
      ? [
        h.rect.class("anode").attrs({ x: r(a.box.x), y: r(a.box.y), width: r(a.box.w), height: r(a.box.h), rx: "5" }),
        h.svgText.class("t-action").attrs({ x: r(c.x), y: r(c.y + 3.8), "text-anchor": "middle" }).children(a.name)
      ]
      : [h.circle.class("anode").attrs({ cx: r(c.x), cy: r(c.y), r: "4.5" })]
    let g = h.g.key(`an:${a.name}`).class("anode-g", ...cls, a.internal && "internal")
    if (o.clickable && !a.foreign) g = g.on("click", Msg.OpenedAction({ entity: o.entity, action: a.name }))
    if (o.clickable && a.foreign && action) g = g.on("click", Msg.OpenedAction({ entity: action.entity, action: a.name }))
    nodes.push(tip(g, `a:${a.name}`, lines).children(
      ...body,
      o.timers && a.timer ? h.g.class("timer").children(h.circle.attrs({ cx: r(a.box.x), cy: r(a.box.y), r: "6.5" }), icon(h, Clock3, a.box.x, a.box.y, 9)) : null,
      stays && a.labelled ? h.g.class("stays").children(icon(h, Repeat, a.box.x + a.box.w, a.box.y, 10)) : null
    ))
  }
  const states = m.states.map((s) => {
    const b = s.box
    const inPath = o.current && !o.current.refused && o.current.to === s.name
    const g = h.g.key(`st:${s.name}`).class("state-g", s.initial && "initial", s.final && "final", s.ghost && "ghost", inPath && "path")
    if (s.ghost) return g.children(h.circle.class("state").attrs({ cx: r(b.x + b.w / 2), cy: r(b.y + b.h / 2), r: "7" }))
    return tip(g, `s:${o.entity}.${s.name}`, [s.name, ...(s.initial ? ["initial"] : []), ...(s.final ? ["final"] : []), ...(timerStates.has(s.name) ? ["a timer runs here"] : [])]).children(
      h.rect.class("state").attrs({ x: r(b.x), y: r(b.y), width: r(b.w), height: r(b.h), rx: r(b.h / 2) }),
      s.final ? h.rect.class("state-inner").attrs({ x: r(b.x + 3), y: r(b.y + 3), width: r(b.w - 6), height: r(b.h - 6), rx: r(b.h / 2 - 3) }) : null,
      s.initial ? h.circle.class("state-initial").attrs({ cx: r(b.x + 9), cy: r(b.y + b.h / 2), r: "2.6" }) : null,
      h.svgText.class("t-state").attrs({ x: r(b.x + b.w / 2 + (s.initial ? 3 : 0)), y: r(b.y + b.h / 2 + 4.2), "text-anchor": "middle" }).children(s.name),
      o.timers && timerStates.has(s.name) ? h.g.class("timer").children(h.circle.attrs({ cx: r(b.x + b.w), cy: r(b.y), r: "6.5" }), icon(h, Clock3, b.x + b.w, b.y, 9)) : null
    )
  })
  return h.g.class("machine").children(
    m.entry ? h.circle.class("entry").attrs({ cx: r(m.entry.x), cy: r(m.entry.y), r: "5" }) : null,
    h.g.children(...edges),
    h.g.children(...states),
    h.g.children(...nodes)
  )
}

// ---------------------------------------------------------------- the inspector

const SECTION_ICON = { roles: User, flow: Repeat2, inputs: CaseSensitive, guards: Shield, writes: PencilLine } as const

export const inspector = (h: H, spec: Spec, ins: Inspector, refusing?: string | undefined) => {
  const a = spec.action.get(ins.action)!
  const b = ins.box
  const x = b.x + 20
  const guardReads = spec.studio?.guards?.[a.name] ?? {}
  const flowStates = a.creates ? [] : a.from
  const target = a.creates ? (a.to ?? spec.entity.get(a.entity)?.initial) : a.to
  let fx = x + 26
  const flow: Array<Child> = []
  const statePill = (name: string, cls: string) => {
    const w = miniPill(name)
    const el = h.g.class("mini-state", cls).children(
      h.rect.attrs({ x: r(fx), y: r(ins.flow.y - 9), width: r(w), height: "18", rx: "9" }),
      h.svgText.attrs({ x: r(fx + w / 2), y: r(ins.flow.y + 3.5), "text-anchor": "middle" }).children(name)
    )
    fx += w + 6
    return el
  }
  if (a.creates) {
    flow.push(h.circle.class("entry").attrs({ cx: r(fx + 4), cy: r(ins.flow.y), r: "4" }))
    fx += 14
  }
  for (const s of flowStates) flow.push(statePill(s, "from"))
  flow.push(h.path.class("flow-arrow").attr("d", `M${r(fx)},${r(ins.flow.y)} l18,0 m-5,-4 l5,4 l-5,4`))
  fx += 26
  flow.push(target ? statePill(target, "to") : icon(h, Repeat, fx + 6, ins.flow.y, 12, "ic muted"))
  return h.g.key(`inspector:${ins.action}`).class("inspector", "appear").children(
    h.rect.class("panel").attrs({ x: r(b.x), y: r(b.y), width: r(b.w), height: r(b.h), rx: "14" }),
    h.svgText.class("t-title").attrs({ x: r(x), y: r(b.y + 32) }).children(a.name),
    a.emits?.length
      ? tip(h.g.class("emits"), null, ["emits", ...a.emits]).children(icon(h, Megaphone, b.x + b.w - 24, b.y + 27, 14, "ic muted"))
      : null,
    ...ins.sections.map((s) => icon(h, SECTION_ICON[s.kind], b.x + 10, s.y + 12, 11, "ic section")),
    ...ins.sections.slice(1).map((s) => h.line.class("rule-line").attrs({ x1: r(x), y1: r(s.y - 4), x2: r(b.x + b.w - 16), y2: r(s.y - 4) })),
    // Roles
    ...(a.by.length
      ? ins.roles.map((role) => tip(h.g, `r:${role.name}`, [role.name, spec.roles.find((x) => x.name === role.name)?.description ?? ""]).children(avatar(h, role.name, { x: role.at.x + 14, y: role.at.y }, 22)))
      : [tip(h.g, null, ["run by the system", "(a timer or a cascade)"]).children(avatar(h, "System", { x: x + 26, y: ins.roles[0]?.at.y ?? b.y + 62 }, 22))]),
    ...flow,
    // Inputs
    ...(ins.inputs.length
      ? ins.inputs.map((f) => tip(h.g, null, fieldLines(f.field)).children(
        fieldGlyph(h, f.field.kind, f.field.optional, f.at.x + 18, f.at.y, 15),
        h.svgText.class("t-field").attrs({ x: r(f.at.x + 32), y: r(f.at.y + 4) }).children(f.field.name)
      ))
      : [h.circle.class("none").attrs({ cx: r(x + 18), cy: r(ins.sections[2]!.y + 11), r: "2.5" })]),
    // Guards: a chain of gates, each with a dot per refusal it may return.
    ...(ins.gates.length
      ? [
        h.line.class("chain").attrs({ x1: r(x + 18), y1: r(ins.gates[0]!.at.y), x2: r(x + 18), y2: r(ins.gates[ins.gates.length - 1]!.at.y) }),
        ...ins.gates.map((g) =>
          tip(h.g.key(`gate:${g.name}`).class("gate", g.usesInput && "input", refusing === g.name && "refusing"), `g:${g.name}`, [
            g.name,
            ...(g.fails.length ? [`refuses with ${g.fails.join(", ")}`] : ["refuses (untyped)"]),
            ...(guardReads[g.name]?.length ? [`reads ${guardReads[g.name]!.join(", ")}`] : []),
            ...(g.usesInput ? ["reads the input"] : [])
          ]).children(
            h.rect.class("gate-hit").attrs({ x: r(x), y: r(g.at.y - 11), width: r(b.w - 40), height: "22" }),
            h.circle.class("gate-dot").attrs({ cx: r(x + 18), cy: r(g.at.y), r: "6" }),
            ...g.fails.map((_, i) => h.circle.class("fail-dot").attrs({ cx: r(x + 36 + i * 11), cy: r(g.at.y), r: "3.6" }))
          ))
      ]
      : [icon(h, Shield, x + 18, ins.sections[3]!.y + 12, 12, "ic faint")]),
    // Writes
    ...(ins.writes.length
      ? ins.writes.map((w) => tip(h.g.class("write", w.how), `e:${w.entity}`, [`${w.how === "runs" ? `runs ${w.label} on` : w.how} ${w.entity}`]).children(
        icon(h, w.how === "creates" ? CirclePlus : w.how === "runs" ? Repeat2 : PencilLine, w.at.x + 18, w.at.y, 13, "ic"),
        h.svgText.class("t-field").attrs({ x: r(w.at.x + 32), y: r(w.at.y + 4) }).children(w.how === "runs" ? `${w.entity} · ${w.label}` : w.entity)
      ))
      : [h.circle.class("none").attrs({ cx: r(x + 18), cy: r(ins.sections[4]!.y + 11), r: "2.5" })])
  )
}
