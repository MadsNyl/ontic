/**
 * The camera: pan, zoom and fit for the canvas, run on the viewport element
 * as a mount. It moves the world with three CSS variables on the viewport
 * (`--tx`, `--ty`, `--k`), so a drag or a wheel never re-renders the view.
 *
 * The view asks for a fit or a zoom by changing the args (a new `fitSeq` or
 * `zoomSeq`). The mount reports two gestures back: zooming far into a card
 * on the map (`dive`), and zooming far out of a deeper level (`surface`).
 */
import { Mount } from "effect/ui"
import { Effect, Queue, Schema, Stream } from "effect"

export const CameraArgs = {
  fitX: Schema.Number,
  fitY: Schema.Number,
  fitW: Schema.Number,
  fitH: Schema.Number,
  fitSeq: Schema.Number,
  zoomSeq: Schema.Number,
  zoomBy: Schema.Number,
  insetTop: Schema.Number,
  insetRight: Schema.Number,
  insetBottom: Schema.Number,
  insetLeft: Schema.Number,
  depth: Schema.Number
}

export type CameraGesture = { readonly _tag: "dive"; readonly entity: string } | { readonly _tag: "surface" }

type Args = { readonly [K in keyof typeof CameraArgs]: number }

const MIN = 0.06
const MAX = 6
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))

export const Camera = Mount.makeStream("Camera", { args: CameraArgs }, (node: HTMLElement, first, changes) =>
    Stream.callback<CameraGesture>((queue) =>
      Effect.gen(function*() {
        let args: Args = first
        let tx = 0, ty = 0, k = 1
        let fitK = 1
        let frame = 0
        let gestureSpent = false

        const apply = () => {
          node.style.setProperty("--tx", `${tx}px`)
          node.style.setProperty("--ty", `${ty}px`)
          node.style.setProperty("--k", String(k))
          const grid = 20 * k * (k < 0.45 ? 4 : k < 0.9 ? 2 : 1)
          node.style.setProperty("--grid", `${grid}px`)
          node.dataset["zoom"] = k < 0.42 ? "far" : k < 0.75 ? "mid" : "near"
        }
        const stop = () => {
          cancelAnimationFrame(frame)
          frame = 0
        }
        const animate = (to: { tx: number; ty: number; k: number }, ms = 520) => {
          stop()
          const from = { tx, ty, k }
          const start = performance.now()
          const tick = (now: number) => {
            const t = Math.min(1, (now - start) / ms)
            const e = ease(t)
            // Zoom moves in log space so it feels even; the point under the fit's centre travels straight.
            k = from.k * Math.pow(to.k / from.k, e)
            tx = from.tx + (to.tx - from.tx) * e
            ty = from.ty + (to.ty - from.ty) * e
            apply()
            frame = t < 1 ? requestAnimationFrame(tick) : 0
          }
          frame = requestAnimationFrame(tick)
        }
        const target = () => {
          const rect = node.getBoundingClientRect()
          const w = Math.max(40, rect.width - args.insetLeft - args.insetRight)
          const h = Math.max(40, rect.height - args.insetTop - args.insetBottom)
          const nk = Math.min(MAX, Math.max(MIN, Math.min(w / Math.max(1, args.fitW), h / Math.max(1, args.fitH), 1.5)))
          return {
            k: nk,
            tx: args.insetLeft + (w - args.fitW * nk) / 2 - args.fitX * nk,
            ty: args.insetTop + (h - args.fitH * nk) / 2 - args.fitY * nk
          }
        }
        const fit = (animated: boolean) => {
          const to = target()
          fitK = to.k
          gestureSpent = false
          if (animated) animate(to)
          else {
            stop()
            ;({ tx, ty, k } = to)
            apply()
          }
        }
        const zoomAt = (px: number, py: number, factor: number) => {
          const nk = Math.min(MAX, Math.max(MIN, k * factor))
          tx = px - (px - tx) * (nk / k)
          ty = py - (py - ty) * (nk / k)
          k = nk
          apply()
        }
        // A zoom gesture far past the fit means "go deeper" (on the map) or "go up" (anywhere else).
        const judge = (px: number, py: number) => {
          if (gestureSpent) return
          if (args.depth === 0 && k > fitK * 2.4) {
            const card = document.elementsFromPoint(px, py)
              .map((el) => el.closest("[data-dive]"))
              .find((el): el is Element => el !== null)
            const entity = card?.getAttribute("data-dive")
            if (entity) {
              gestureSpent = true
              Queue.offerUnsafe(queue, { _tag: "dive", entity })
            }
          } else if (args.depth > 0 && k < fitK * 0.45) {
            gestureSpent = true
            Queue.offerUnsafe(queue, { _tag: "surface" })
          }
        }
        const local = (e: { clientX: number; clientY: number }) => {
          const rect = node.getBoundingClientRect()
          return { x: e.clientX - rect.left, y: e.clientY - rect.top }
        }

        // ---- wheel: a pinch or a mouse wheel zooms, a two-finger scroll pans
        const onWheel = (e: WheelEvent) => {
          e.preventDefault()
          stop()
          const p = local(e)
          const lines = e.deltaMode !== 0
          const mouse = !e.ctrlKey && (lines || (e.deltaX === 0 && Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 40))
          if (e.ctrlKey || mouse) {
            const dy = lines ? e.deltaY * 16 : e.deltaY
            zoomAt(p.x, p.y, Math.exp(-dy * (e.ctrlKey ? 0.012 : 0.0022)))
            judge(e.clientX, e.clientY)
          } else {
            tx -= e.deltaX
            ty -= e.deltaY
            apply()
          }
        }

        // ---- pointers: one drags, two pinch
        const pointers = new Map<number, { x: number; y: number }>()
        let dragging = false
        let moved = 0
        let pinch: { d: number; mx: number; my: number } | undefined
        const spread = () => {
          const [a, b] = [...pointers.values()]
          return a && b ? { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 } : undefined
        }
        const onDown = (e: PointerEvent) => {
          if (e.button !== 0 && e.pointerType === "mouse") return
          if ((e.target as Element | null)?.closest?.("[data-chrome]")) return
          stop()
          pointers.set(e.pointerId, local(e))
          moved = 0
          dragging = pointers.size === 1
          pinch = pointers.size === 2 ? spread() : undefined
        }
        const onMove = (e: PointerEvent) => {
          const last = pointers.get(e.pointerId)
          if (!last) return
          const p = local(e)
          if (pointers.size === 2 && pinch) {
            pointers.set(e.pointerId, p)
            const now = spread()!
            tx += now.mx - pinch.mx
            ty += now.my - pinch.my
            zoomAt(now.mx, now.my, now.d / Math.max(1, pinch.d))
            pinch = now
            moved += 10
            const rect = node.getBoundingClientRect()
            judge(now.mx + rect.left, now.my + rect.top)
            return
          }
          if (!dragging) return
          moved += Math.abs(p.x - last.x) + Math.abs(p.y - last.y)
          pointers.set(e.pointerId, p)
          if (moved > 5) {
            if (!node.hasPointerCapture(e.pointerId)) node.setPointerCapture(e.pointerId)
            node.dataset["panning"] = ""
            tx += p.x - last.x
            ty += p.y - last.y
            apply()
          }
        }
        const onUp = (e: PointerEvent) => {
          pointers.delete(e.pointerId)
          if (pointers.size < 2) pinch = undefined
          if (pointers.size === 0) {
            dragging = false
            delete node.dataset["panning"]
          }
        }
        // A drag ends in a click on whatever was under the pointer: swallow it before the app sees it.
        const onClick = (e: MouseEvent) => {
          if (moved > 5 && node.contains(e.target as Node)) {
            e.stopPropagation()
            e.preventDefault()
          }
          moved = 0
        }

        // ---- keys: arrows pan, + and - zoom, 0 fits (Esc is the app's)
        const onKey = (e: KeyboardEvent) => {
          if (e.metaKey || e.ctrlKey || e.altKey || editable(e.target)) return
          const rect = node.getBoundingClientRect()
          const step = 90
          const pan = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key]
          if (pan) {
            e.preventDefault()
            animate({ tx: tx + pan[0]!, ty: ty + pan[1]!, k }, 160)
          } else if (e.key === "+" || e.key === "=") {
            e.preventDefault()
            const nk = Math.min(MAX, k * 1.3)
            animate({ k: nk, tx: rect.width / 2 - (rect.width / 2 - tx) * (nk / k), ty: rect.height / 2 - (rect.height / 2 - ty) * (nk / k) }, 200)
          } else if (e.key === "-" || e.key === "_") {
            e.preventDefault()
            const nk = Math.max(MIN, k / 1.3)
            animate({ k: nk, tx: rect.width / 2 - (rect.width / 2 - tx) * (nk / k), ty: rect.height / 2 - (rect.height / 2 - ty) * (nk / k) }, 200)
          } else if (e.key === "0") {
            e.preventDefault()
            fit(true)
          }
        }

        const resize = new ResizeObserver(() => fit(false))
        node.addEventListener("wheel", onWheel, { passive: false })
        node.addEventListener("pointerdown", onDown)
        node.addEventListener("pointermove", onMove)
        node.addEventListener("pointerup", onUp)
        node.addEventListener("pointercancel", onUp)
        window.addEventListener("click", onClick, true)
        document.addEventListener("keydown", onKey)
        resize.observe(node)
        fit(false)

        // The view's requests: a new fit (level changed) or a zoom button.
        yield* Effect.forkScoped(Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const prev = args
            args = next
            if (next.fitSeq !== prev.fitSeq) fit(true)
            else if (next.zoomSeq !== prev.zoomSeq) {
              const rect = node.getBoundingClientRect()
              const nk = Math.min(MAX, Math.max(MIN, k * next.zoomBy))
              animate({ k: nk, tx: rect.width / 2 - (rect.width / 2 - tx) * (nk / k), ty: rect.height / 2 - (rect.height / 2 - ty) * (nk / k) }, 220)
            }
          })
        ))

        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stop()
            resize.disconnect()
            node.removeEventListener("wheel", onWheel)
            node.removeEventListener("pointerdown", onDown)
            node.removeEventListener("pointermove", onMove)
            node.removeEventListener("pointerup", onUp)
            node.removeEventListener("pointercancel", onUp)
            window.removeEventListener("click", onClick, true)
            document.removeEventListener("keydown", onKey)
          })
        )
      })
    )
)
