/**
 * Where everything goes, in world units, computed from the spec alone: the
 * domain map, an entity's panel and state machine, the action inspector and
 * the scenario board. Plain arithmetic; no graph library.
 */
import { type Box, type Point, centre, overlaps, union } from "./geometry.ts"
import { textWidth } from "./measure.ts"
import type { ActionJson, EntityJson, FieldJson, Spec } from "./spec.ts"

// ---------------------------------------------------------------- entity cards (the map's unit)

export const CHIP = 14
const CHIP_STEP = CHIP + 3
const CHIPS_PER_ROW = 9
const DOT_STEP = 9

export interface CardShape {
  readonly w: number
  readonly h: number
  readonly chipRows: number
  readonly dotsY: number
}

const shapes = new WeakMap<EntityJson, CardShape>()

/** A card's size: its name, a row of field glyphs, and a row of dots (states, then actions). */
export const cardShape = (spec: Spec, e: EntityJson): CardShape => {
  const hit = shapes.get(e)
  if (hit) return hit
  const constraints = spec.constraints.filter((c) => c.entity === e.name).length
  const actions = spec.actionsOf.get(e.name)?.length ?? 0
  const chipRows = Math.max(1, Math.ceil(e.fields.length / CHIPS_PER_ROW))
  const w = Math.ceil(Math.max(
    136,
    14 + textWidth(e.name, 13, 600) + (e.appendOnly ? 18 : 0) + 12 + Math.min(constraints, 4) * 16 + 10,
    26 + Math.min(e.fields.length, CHIPS_PER_ROW) * CHIP_STEP,
    28 + e.states.length * DOT_STEP + 10 + actions * DOT_STEP
  ))
  const dotsY = 36 + chipRows * CHIP_STEP + 8
  const shape = { w, h: dotsY + 16, chipRows, dotsY }
  shapes.set(e, shape)
  return shape
}

export const chipAt = (i: number): Point => ({ x: 14 + (i % CHIPS_PER_ROW) * CHIP_STEP + CHIP / 2, y: 36 + Math.floor(i / CHIPS_PER_ROW) * CHIP_STEP + CHIP / 2 })

// ---------------------------------------------------------------- the domain map

export interface GroupBox {
  readonly name: string
  readonly box: Box
}

export interface InvariantSpot {
  readonly name: string
  readonly at: Point
  /** Pinned to its one entity's card (it reads nothing else), or floating between the entities it reads. */
  readonly pinned: boolean
}

export interface MapLayout {
  readonly cards: ReadonlyMap<string, Box>
  readonly groups: ReadonlyArray<GroupBox>
  readonly roles: ReadonlyMap<string, Point>
  readonly invariants: ReadonlyArray<InvariantSpot>
  readonly bounds: Box
}

const refsOf = (e: EntityJson): ReadonlyArray<string> =>
  e.fields.flatMap((f) => (f.kind === "ref" && f.target && f.target !== e.name ? [f.target] : []))

/** How deep an entity sits: 0 for one that references nothing, else one more than what it references. */
const ranks = (spec: Spec): Map<string, number> => {
  const rank = new Map<string, number>()
  const visit = (name: string, path: Set<string>): number => {
    const hit = rank.get(name)
    if (hit !== undefined) return hit
    if (path.has(name)) return 0
    path.add(name)
    const e = spec.entity.get(name)
    const value = e ? Math.max(-1, ...refsOf(e).filter((t) => spec.entity.has(t)).map((t) => visit(t, path))) + 1 : 0
    path.delete(name)
    rank.set(name, value)
    return value
  }
  for (const e of spec.entities) visit(e.name, new Set())
  return rank
}

const GAP = 26
const CLUSTER_GAP = 96
const GROUP_PAD = 18
const GROUP_TOP = 30

export const mapLayout = (spec: Spec, portrait: boolean): MapLayout => {
  const rank = ranks(spec)
  const clusters = new Map<string, Array<EntityJson>>()
  for (const e of spec.entities) {
    const g = spec.group.get(e.name) ?? "Thing"
    const list = clusters.get(g) ?? []
    list.push(e)
    clusters.set(g, list)
  }
  const mean = (xs: ReadonlyArray<number>) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
  const ordered = [...clusters.entries()]
    .map(([name, members]) => ({ name, members, rank: mean(members.map((m) => rank.get(m.name) ?? 0)) }))
    .sort((a, b) => a.rank - b.rank || b.members.length - a.members.length || a.name.localeCompare(b.name))

  const neighbours = new Map<string, Set<string>>(spec.entities.map((e) => [e.name, new Set<string>()]))
  for (const e of spec.entities) for (const t of refsOf(e)) {
    neighbours.get(e.name)?.add(t)
    neighbours.get(t)?.add(e.name)
  }

  const cards = new Map<string, Box>()
  const perLine = portrait ? 2 : 4
  let main = 0
  for (const cluster of ordered) {
    // Members ordered by where their already placed neighbours sit, then by rank.
    const cross = (e: EntityJson) => {
      const placed = [...(neighbours.get(e.name) ?? [])].flatMap((n) => {
        const b = cards.get(n)
        return b ? [portrait ? b.x + b.w / 2 : b.y + b.h / 2] : []
      })
      return placed.length ? mean(placed) : Infinity
    }
    const members = [...cluster.members].sort((a, b) => {
      const ca = cross(a), cb = cross(b)
      if (ca !== cb && Number.isFinite(ca) && Number.isFinite(cb)) return ca - cb
      if (Number.isFinite(ca) !== Number.isFinite(cb)) return Number.isFinite(ca) ? -1 : 1
      return (rank.get(a.name) ?? 0) - (rank.get(b.name) ?? 0) || a.name.localeCompare(b.name)
    })
    const lines: Array<Array<EntityJson>> = []
    for (let i = 0; i < members.length; i += perLine) lines.push(members.slice(i, i + perLine))
    if (!portrait) {
      // Sub-columns side by side, each centred on y = 0.
      for (const line of lines) {
        const width = Math.max(...line.map((e) => cardShape(spec, e).w))
        const height = line.reduce((s, e) => s + cardShape(spec, e).h, 0) + GAP * (line.length - 1)
        let y = -height / 2
        for (const e of line) {
          const s = cardShape(spec, e)
          cards.set(e.name, { x: main + (width - s.w) / 2, y, w: s.w, h: s.h })
          y += s.h + GAP
        }
        main += width + GAP * 1.6
      }
      main += CLUSTER_GAP - GAP * 1.6
    } else {
      for (const line of lines) {
        const height = Math.max(...line.map((e) => cardShape(spec, e).h))
        const width = line.reduce((s, e) => s + cardShape(spec, e).w, 0) + GAP * (line.length - 1)
        let x = -width / 2
        for (const e of line) {
          const s = cardShape(spec, e)
          cards.set(e.name, { x, y: main + (height - s.h) / 2, w: s.w, h: s.h })
          x += s.w + GAP
        }
        main += height + GAP
      }
      main += CLUSTER_GAP * 0.7 - GAP
    }
  }

  const groups = ordered.map((c) => {
    const b = union(c.members.map((m) => cards.get(m.name)!))
    return { name: c.name, box: { x: b.x - GROUP_PAD, y: b.y - GROUP_TOP, w: b.w + 2 * GROUP_PAD, h: b.h + GROUP_TOP + GROUP_PAD } }
  })
  const inner = union(groups.map((g) => g.box))

  // Roles: a row of avatars on the edge, ordered by how many actions they run.
  const roles = new Map<string, Point>()
  const roleNames = spec.roles.map((r) => r.name)
  roleNames.forEach((name, i) => {
    const offset = (i - (roleNames.length - 1) / 2) * (portrait ? 52 : 64)
    roles.set(name, portrait
      ? { x: inner.x + inner.w / 2 + offset, y: inner.y - 64 }
      : { x: inner.x - 84, y: inner.y + inner.h / 2 + offset })
  })

  // Invariants: pinned to their entity's card, or floating between the entities they read.
  const invariants: Array<InvariantSpot> = []
  const pins = new Map<string, number>()
  const taken: Array<Box> = [...cards.values()].map((b) => ({ x: b.x - 6, y: b.y - 6, w: b.w + 12, h: b.h + 12 }))
  for (const inv of spec.invariants) {
    const reads = spec.invariantReads.get(inv.name) ?? []
    const over = cards.get(inv.over)
    if (!over) continue
    if (reads.length <= 1) {
      const i = pins.get(inv.over) ?? 0
      pins.set(inv.over, i + 1)
      invariants.push({ name: inv.name, at: { x: over.x + over.w - 14 - i * 19, y: over.y + over.h }, pinned: true })
      continue
    }
    const pts = reads.flatMap((n) => (cards.get(n) ? [centre(cards.get(n)!)] : []))
    let at = { x: mean(pts.map((p) => p.x)), y: mean(pts.map((p) => p.y)) }
    const free = (p: Point) => !taken.some((b) => overlaps(b, { x: p.x - 10, y: p.y - 10, w: 20, h: 20 }))
    if (!free(at)) {
      search: for (let ring = 1; ring < 40; ring++) {
        for (const [dx, dy] of [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]] as const) {
          const p = { x: at.x + dx * ring * 12, y: at.y + dy * ring * 12 }
          if (free(p)) {
            at = p
            break search
          }
        }
      }
    }
    taken.push({ x: at.x - 12, y: at.y - 12, w: 24, h: 24 })
    invariants.push({ name: inv.name, at, pinned: false })
  }

  const bounds = union([inner, ...[...roles.values()].map((p) => ({ x: p.x - 18, y: p.y - 18, w: 36, h: 36 })), ...invariants.map((i) => ({ x: i.at.x - 10, y: i.at.y - 10, w: 20, h: 20 }))])
  return { cards, groups, roles, invariants, bounds }
}

// ---------------------------------------------------------------- state machines

export interface StatePill {
  readonly name: string
  readonly box: Box
  readonly initial: boolean
  readonly final: boolean
  /** A stand-in for an entity without states: one dot for "the row exists". */
  readonly ghost: boolean
}

export interface ActionNode {
  readonly name: string
  readonly box: Box
  /** State names, or `ENTRY` for a creating action. */
  readonly from: ReadonlyArray<string>
  readonly to: string | undefined
  /** May-write targets in this entity, drawn dashed. */
  readonly writes: ReadonlyArray<string>
  readonly timer: string | undefined
  readonly internal: boolean
  /** An action of another entity that may write this one's state. */
  readonly foreign: boolean
  readonly labelled: boolean
}

export interface Machine {
  readonly states: ReadonlyArray<StatePill>
  readonly actions: ReadonlyArray<ActionNode>
  readonly entry: Point | undefined
  readonly box: Box
}

export interface MachineOptions {
  readonly state: number
  readonly action: number
  /** Only these actions get a label; the rest are dots. All are labelled when absent. */
  readonly labels?: ReadonlySet<string> | undefined
  /** Leave out other entities' writes into this one. */
  readonly ownOnly?: boolean | undefined
}

export const ENTITY_MACHINE: MachineOptions = { state: 12, action: 11 }

const GHOST = ""
/** The `from` of a creating action: the machine's entry point. */
export const ENTRY = "\u0000entry"

export const machineLayout = (spec: Spec, e: EntityJson, o: MachineOptions): Machine => {
  const states = e.states.length ? e.states : [GHOST]
  const own = spec.actionsOf.get(e.name) ?? []
  const foreign = o.ownOnly ? [] : spec.actions.filter((a) => a.entity !== e.name && (a.writes[e.name]?.length ?? 0) > 0)
  const initial = e.initial ?? states[0]!
  const targetOf = (a: ActionJson) => (a.creates ? (a.to ?? initial) : a.to)

  // Columns: the longest path from the initial state, once the edges that loop back are set aside.
  const next = new Map<string, Array<string>>(states.map((x) => [x, []]))
  for (const a of own) {
    if (a.creates) continue
    for (const f of a.from) for (const t of [a.to, ...(a.writes[e.name] ?? [])]) {
      if (t !== undefined && t !== f && next.has(f) && states.includes(t) && !next.get(f)!.includes(t)) next.get(f)!.push(t)
    }
  }
  const forward = new Map<string, Array<string>>(states.map((x) => [x, []]))
  const seen = new Set<string>()
  const onStack = new Set<string>()
  const walk = (x: string) => {
    seen.add(x)
    onStack.add(x)
    for (const t of next.get(x) ?? []) {
      if (onStack.has(t)) continue
      forward.get(x)!.push(t)
      if (!seen.has(t)) walk(t)
    }
    onStack.delete(x)
  }
  walk(initial)
  for (const x of states) if (!seen.has(x)) walk(x)
  const depth = new Map<string, number>()
  const longest = (x: string, guard: Set<string>): number => {
    const hit = depth.get(x)
    if (hit !== undefined) return hit
    if (guard.has(x)) return 0
    guard.add(x)
    const preds = states.filter((p) => forward.get(p)!.includes(x))
    const d = x === initial || preds.length === 0 ? 0 : Math.max(...preds.map((p) => longest(p, guard) + 1))
    guard.delete(x)
    depth.set(x, d)
    return d
  }
  for (const x of states) longest(x, new Set())
  // States nothing in this entity reaches (only other entities write them) go after the rest.
  const reached = Math.max(...[...seen].filter((x) => x === initial || states.some((p) => forward.get(p)!.includes(x))).map((x) => depth.get(x)!))
  for (const x of states) if (x !== initial && !states.some((p) => forward.get(p)!.includes(x))) depth.set(x, reached + 1)

  const labelled = (a: string) => !o.labels || o.labels.has(a)
  const labelW = (a: string) => (labelled(a) ? textWidth(a, o.action, 500) + 18 : 10)
  const pillW = (s: string) => (s === GHOST ? 14 : textWidth(s, o.state, 500) + 24)
  const pillH = o.state * 2.3
  const widest = Math.max(...states.map(pillW))
  const label = Math.max(60, ...[...own, ...foreign].map((a) => labelW(a.name)))
  const colW = widest + Math.min(240, label + 56)
  const rowH = pillH + 52

  const columns = new Map<number, Array<string>>()
  for (const s of states) {
    const d = depth.get(s)!
    columns.set(d, [...(columns.get(d) ?? []), s])
  }
  const pills = new Map<string, StatePill>()
  for (const [d, list] of columns) {
    list.forEach((s, i) => {
      const w = pillW(s)
      const h = s === GHOST ? 14 : pillH
      const cy = (i - (list.length - 1) / 2) * rowH
      pills.set(s, {
        name: s,
        box: { x: d * colW + (widest - w) / 2, y: cy - h / 2, w, h },
        initial: s === initial,
        final: e.final.includes(s),
        ghost: s === GHOST
      })
    })
  }
  const hasCreate = own.some((a) => a.creates)
  const init = pills.get(initial)!
  const entry = hasCreate ? { x: init.box.x - Math.min(170, label + 48), y: centre(init.box).y } : undefined

  const timerOf = new Map<string, string>()
  for (const t of spec.timers) for (const a of t.actions) timerOf.set(a, t.name)

  const nodes: Array<{ a: ActionJson; at: Point; foreign: boolean }> = []
  const at = (name: string): Point => centre(pills.get(name)!.box)
  for (const a of own) {
    const from = a.creates ? [] : a.from.filter((s) => pills.has(s))
    const to = targetOf(a)
    const src = a.creates ? [entry ?? at(initial)] : from.length ? from.map(at) : [at(initial)]
    const sx = src.reduce((s, p) => s + p.x, 0) / src.length
    const sy = src.reduce((s, p) => s + p.y, 0) / src.length
    if (to === undefined || (from.length === 1 && from[0] === to)) {
      nodes.push({ a, at: { x: sx, y: sy - pillH / 2 - 30 }, foreign: false })
      continue
    }
    const t = pills.has(to) ? at(to) : at(initial)
    if (t.x > sx + 1) nodes.push({ a, at: { x: (sx + t.x) / 2, y: (sy + t.y) / 2 }, foreign: false })
    else nodes.push({ a, at: { x: (sx + t.x) / 2, y: Math.max(sy, t.y) + pillH / 2 + 40 }, foreign: false })
  }
  for (const a of foreign) {
    const targets = a.writes[e.name]!.filter((s) => pills.has(s))
    const t = targets.length ? at(targets[0]!) : at(initial)
    nodes.push({ a, at: { x: t.x, y: t.y + pillH / 2 + 44 }, foreign: true })
  }

  // Push labels apart, and off the state pills, until nothing overlaps.
  const boxes = nodes.map((n) => {
    const w = labelW(n.a.name)
    const h = labelled(n.a.name) ? o.action * 1.9 : 10
    return { x: n.at.x - w / 2, y: n.at.y - h / 2, w, h }
  })
  const fixed = [...pills.values()].map((p) => p.box)
  for (let round = 0; round < 120; round++) {
    let moved = false
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!
      for (const other of [...fixed, ...boxes.filter((_, j) => j !== i)]) {
        if (!overlaps(b, other, 6)) continue
        const down = centre(b).y >= centre(other).y
        const step = down ? other.y + other.h + 6 - b.y : other.y - 6 - (b.y + b.h)
        boxes[i] = { ...b, y: b.y + Math.sign(step) * Math.min(Math.abs(step) + 1, 14) }
        moved = true
        break
      }
    }
    if (!moved) break
  }

  const actions: Array<ActionNode> = nodes.map((n, i) => ({
    name: n.a.name,
    box: boxes[i]!,
    from: n.foreign ? [] : n.a.creates ? [ENTRY] : n.a.from.filter((s) => pills.has(s)),
    to: n.foreign ? undefined : targetOf(n.a),
    writes: (n.a.writes[e.name] ?? []).filter((s) => pills.has(s) && s !== targetOf(n.a)),
    timer: timerOf.get(n.a.name),
    internal: n.a.internal,
    foreign: n.foreign,
    labelled: labelled(n.a.name)
  }))
  const all = [...fixed, ...boxes, ...(entry ? [{ x: entry.x - 6, y: entry.y - 6, w: 12, h: 12 }] : [])]
  return { states: [...pills.values()], actions, entry, box: union(all) }
}

/** Moves a machine so its box starts at `origin`. */
export const placeMachine = (m: Machine, origin: Point): Machine => {
  const dx = origin.x - m.box.x
  const dy = origin.y - m.box.y
  const move = (b: Box): Box => ({ ...b, x: b.x + dx, y: b.y + dy })
  return {
    states: m.states.map((s) => ({ ...s, box: move(s.box) })),
    actions: m.actions.map((a) => ({ ...a, box: move(a.box) })),
    entry: m.entry ? { x: m.entry.x + dx, y: m.entry.y + dy } : undefined,
    box: move(m.box)
  }
}

// ---------------------------------------------------------------- the entity panel

export const FIELD_ROW = 26

export interface FieldSpot {
  readonly field: FieldJson
  /** The glyph's centre. */
  readonly at: Point
}

export interface Inspector {
  readonly action: string
  readonly box: Box
  readonly roles: ReadonlyArray<{ readonly name: string; readonly at: Point }>
  readonly flow: { readonly y: number }
  readonly inputs: ReadonlyArray<FieldSpot>
  readonly gates: ReadonlyArray<{ readonly name: string; readonly at: Point; readonly fails: ReadonlyArray<string>; readonly usesInput: boolean }>
  readonly writes: ReadonlyArray<{ readonly entity: string; readonly how: "creates" | "updates" | "runs"; readonly at: Point; readonly label: string }>
  readonly sections: ReadonlyArray<{ readonly kind: "roles" | "flow" | "inputs" | "guards" | "writes"; readonly y: number }>
}

export interface EntityScene {
  readonly entity: string
  readonly panel: Box
  readonly fields: ReadonlyArray<FieldSpot>
  readonly machine: Machine
  readonly satellites: ReadonlyMap<string, Box>
  readonly inspector: Inspector | undefined
  readonly roles: ReadonlyMap<string, Point>
  readonly bounds: Box
}

const PANEL_PAD = 22
const PANEL_HEAD = 46

/** An entity's panel centred where its card was, its neighbours around it, and the action inspector if one is focused. */
export const entityScene = (spec: Spec, name: string, at: Point, action: string | undefined, portrait: boolean): EntityScene => {
  const e = spec.entity.get(name)!
  const raw = machineLayout(spec, e, ENTITY_MACHINE)
  const fieldsW = Math.max(90, ...e.fields.map((f) => 26 + textWidth(f.name, 12, 500))) + 10
  const bodyH = Math.max(e.fields.length * FIELD_ROW, raw.box.h)
  const stacked = portrait && raw.box.w > 360
  const w = stacked ? Math.max(fieldsW, raw.box.w) + 2 * PANEL_PAD : PANEL_PAD + fieldsW + 40 + raw.box.w + PANEL_PAD
  const h = stacked ? PANEL_HEAD + e.fields.length * FIELD_ROW + 28 + raw.box.h + PANEL_PAD : PANEL_HEAD + bodyH + PANEL_PAD
  const panel = { x: at.x - w / 2, y: at.y - h / 2, w, h }
  const fields = e.fields.map((field, i) => ({ field, at: { x: panel.x + PANEL_PAD + 8, y: panel.y + PANEL_HEAD + i * FIELD_ROW + FIELD_ROW / 2 } }))
  const machine = stacked
    ? placeMachine(raw, { x: panel.x + (w - raw.box.w) / 2, y: panel.y + PANEL_HEAD + e.fields.length * FIELD_ROW + 28 })
    : placeMachine(raw, { x: panel.x + PANEL_PAD + fieldsW + 40, y: panel.y + PANEL_HEAD + (bodyH - raw.box.h) / 2 })

  const inspector = action ? inspectorLayout(spec, action, { x: panel.x + panel.w + 56, y: panel.y }) : undefined
  if (inspector && portrait) {
    // On a phone the inspector goes under the panel.
    const moved = inspectorLayout(spec, action!, { x: panel.x + (panel.w - inspector.box.w) / 2, y: panel.y + panel.h + 48 })
    return finishEntity(spec, e, panel, fields, machine, moved, portrait)
  }
  return finishEntity(spec, e, panel, fields, machine, inspector, portrait)
}

const finishEntity = (
  spec: Spec,
  e: EntityJson,
  panel: Box,
  fields: ReadonlyArray<FieldSpot>,
  machine: Machine,
  inspector: Inspector | undefined,
  portrait: boolean
): EntityScene => {
  const out = new Set(refsOf(e))
  const inbound = new Set(spec.entities.filter((o) => o.name !== e.name && refsOf(o).includes(e.name)).map((o) => o.name))
  const other = new Set<string>()
  for (const a of spec.actionsOf.get(e.name) ?? []) {
    const fx = spec.writesOf.get(a.name)
    for (const t of [...(fx?.creates ?? []), ...(fx?.updates ?? [])]) other.add(t)
    for (const r of fx?.runs ?? []) {
      const ra = spec.action.get(r)
      if (ra) other.add(ra.entity)
    }
  }
  for (const a of spec.actions) if (a.writes[e.name]) other.add(a.entity)
  for (const i of spec.invariants) {
    const reads = spec.invariantReads.get(i.name) ?? []
    if (reads.includes(e.name)) for (const r of reads) other.add(r)
  }
  for (const n of [e.name, ...out, ...inbound]) other.delete(n)
  for (const n of out) inbound.delete(n)

  const satellites = new Map<string, Box>()
  const core = inspector ? union([panel, inspector.box]) : panel
  const column = (names: ReadonlyArray<string>, side: "left" | "right" | "below" | "above") => {
    const list = names.flatMap((n) => (spec.entity.get(n) ? [spec.entity.get(n)!] : []))
    if (!list.length) return
    const shapes = list.map((x) => cardShape(spec, x))
    if (side === "left" || side === "right") {
      const width = Math.max(...shapes.map((s) => s.w))
      const height = shapes.reduce((s, x) => s + x.h, 0) + GAP * (list.length - 1)
      let y = core.y + core.h / 2 - height / 2
      const x = side === "left" ? core.x - 96 - width : core.x + core.w + 96
      list.forEach((x2, i) => {
        const s = shapes[i]!
        satellites.set(x2.name, { x: side === "left" ? x + width - s.w : x, y, w: s.w, h: s.h })
        y += s.h + GAP
      })
    } else {
      const maxRow = portrait ? 2 : 5
      const rows: Array<Array<number>> = []
      list.forEach((_, i) => (i % maxRow === 0 ? rows.push([i]) : rows[rows.length - 1]!.push(i)))
      let y = side === "below" ? core.y + core.h + 80 : core.y - 80
      const ordered = side === "above" ? [...rows].reverse() : rows
      for (const row of ordered) {
        const height = Math.max(...row.map((i) => shapes[i]!.h))
        const width = row.reduce((s, i) => s + shapes[i]!.w, 0) + GAP * (row.length - 1)
        let x = core.x + core.w / 2 - width / 2
        const top = side === "below" ? y : y - height
        for (const i of row) {
          satellites.set(list[i]!.name, { x, y: top, w: shapes[i]!.w, h: shapes[i]!.h })
          x += shapes[i]!.w + GAP
        }
        y = side === "below" ? y + height + GAP : y - height - GAP
      }
    }
  }
  if (portrait) {
    column([...out], "above")
    column([...inbound, ...other], "below")
  } else {
    column([...out], "left")
    column([...inbound], "right")
    column([...other], "below")
  }

  const roles = new Map<string, Point>()
  const runners = spec.roles.map((r) => r.name).filter((r) => (spec.actionsOf.get(e.name) ?? []).some((a) => a.by.includes(r)))
  runners.forEach((r, i) => roles.set(r, { x: panel.x + panel.w - 18 - (runners.length - 1 - i) * 34, y: panel.y - 26 }))

  const bounds = union([core, ...satellites.values(), ...[...roles.values()].map((p) => ({ x: p.x - 14, y: p.y - 14, w: 28, h: 28 }))])
  return { entity: e.name, panel, fields, machine, satellites, inspector, roles, bounds }
}

// ---------------------------------------------------------------- the action inspector

const INSPECTOR_W = 220

/** The width of the inspector's from → to row (see draw.ts). */
export const miniPill = (state: string) => textWidth(state, 10.5, 550) + 16
const flowWidth = (spec: Spec, a: ActionJson) => {
  const target = a.creates ? (a.to ?? spec.entity.get(a.entity)?.initial) : a.to
  const pills = (a.creates ? [] : a.from).map((x) => miniPill(x) + 6).reduce((x, y) => x + y, 0)
  return (a.creates ? 14 : 0) + pills + 26 + (target ? miniPill(target) : 14)
}

export const inspectorLayout = (spec: Spec, name: string, at: Point): Inspector => {
  const a = spec.action.get(name)!
  const fx = spec.writesOf.get(name) ?? { creates: [], updates: [], runs: [] }
  const x = at.x + 20
  let y = at.y + 50
  const sections: Array<Inspector["sections"][number]> = []
  const roles = a.by.map((r, i) => ({ name: r, at: { x: x + 12 + i * 32, y: y + 12 } }))
  sections.push({ kind: "roles", y })
  y += a.by.length ? 36 : 28
  sections.push({ kind: "flow", y })
  const flow = { y: y + 12 }
  y += 38
  sections.push({ kind: "inputs", y })
  const inputs = a.input.map((field, i) => ({ field, at: { x: x + 8, y: y + 11 + i * 24 } }))
  y += Math.max(1, a.input.length) * 24 + 12
  sections.push({ kind: "guards", y })
  const checks = spec.checksOf(a)
  const gates = checks.map((g, i) => ({ name: g.name, at: { x: x + 8, y: y + 12 + i * 26 }, fails: g.fails, usesInput: g.usesInput }))
  y += Math.max(1, checks.length) * 26 + 12
  sections.push({ kind: "writes", y })
  const writes: Array<Inspector["writes"][number]> = []
  const push = (entity: string, how: "creates" | "updates" | "runs", label: string) =>
    writes.push({ entity, how, label, at: { x: x + 8, y: y + 11 + writes.length * 24 } })
  for (const t of fx.creates) push(t, "creates", t)
  for (const t of fx.updates) if (!fx.creates.includes(t)) push(t, "updates", t)
  for (const r of fx.runs) {
    const ra = spec.action.get(r)
    if (ra) push(ra.entity, "runs", r)
  }
  y += Math.max(1, writes.length) * 24 + 16
  return {
    action: name,
    box: { x: at.x, y: at.y, w: Math.max(INSPECTOR_W, textWidth(name, 15, 600) + 64, flowWidth(spec, a) + 66), h: y - at.y },
    roles,
    flow,
    inputs,
    gates,
    writes,
    sections
  }
}

// ---------------------------------------------------------------- the scenario board

export interface BoardCard {
  readonly entity: string
  readonly box: Box
  readonly machine: Machine
}

export interface Board {
  readonly cards: ReadonlyArray<BoardCard>
  readonly bounds: Box
}

/** The state machines a scenario moves through, in the order it first touches them. */
export const boardLayout = (spec: Spec, scenario: number, portrait: boolean): Board => {
  const trace = spec.studio?.traces?.[scenario]
  const order: Array<string> = []
  const used = new Set<string>()
  const add = (n: string | undefined) => {
    if (n && spec.entity.has(n) && !order.includes(n)) order.push(n)
  }
  for (const s of trace?.steps ?? []) {
    add(s.entity)
    used.add(s.action)
    for (const c of s.changes) add(c.entity)
    for (const f of s.fired) {
      if (f.action) {
        used.add(f.action)
        add(spec.action.get(f.action)?.entity)
      }
      if (f.change) add(f.change.entity)
    }
    for (const c of s.changes) if (c.by) used.add(c.by)
  }
  const machines = order.map((n) => machineLayout(spec, spec.entity.get(n)!, { state: 12, action: 11, labels: used, ownOnly: true }))
  const HEAD = 34
  const PAD = 18
  const sizes = machines.map((m, i) => ({ w: Math.max(m.box.w, textWidth(order[i]!, 13, 600) + 20) + 2 * PAD, h: m.box.h + HEAD + PAD }))
  const maxRowW = portrait ? 1 : Math.max(900, Math.sqrt(sizes.reduce((s, x) => s + x.w * x.h, 0)) * 1.5)
  const cards: Array<BoardCard> = []
  let x = 0
  let y = 0
  let rowH = 0
  sizes.forEach((s, i) => {
    if (x > 0 && x + s.w > maxRowW) {
      x = 0
      y += rowH + 40
      rowH = 0
    }
    const box = { x, y, w: s.w, h: s.h }
    const m = machines[i]!
    cards.push({ entity: order[i]!, box, machine: placeMachine(m, { x: x + (s.w - m.box.w) / 2, y: y + HEAD }) })
    x += s.w + 40
    rowH = Math.max(rowH, s.h)
  })
  // Centre each row.
  const rows = new Map<number, Array<number>>()
  cards.forEach((c, i) => rows.set(c.box.y, [...(rows.get(c.box.y) ?? []), i]))
  const width = Math.max(...cards.map((c) => c.box.x + c.box.w), 1)
  const centred = cards.map((c) => {
    const row = rows.get(c.box.y)!
    const last = cards[row[row.length - 1]!]!
    const shift = (width - (last.box.x + last.box.w)) / 2
    return { ...c, box: { ...c.box, x: c.box.x + shift }, machine: placeMachine(c.machine, { x: c.machine.box.x + shift, y: c.machine.box.y }) }
  })
  return { cards: centred, bounds: union(centred.map((c) => c.box)) }
}
