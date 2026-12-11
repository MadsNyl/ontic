/** Text widths for layout, measured once per string and font. */
const cache = new Map<string, number>()
let context: CanvasRenderingContext2D | null | undefined

export const FONT = `"Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`

export const textWidth = (text: string, size: number, weight = 500): number => {
  const key = `${weight}|${size}|${text}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  if (context === undefined) context = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d")
  let width: number
  if (context) {
    context.font = `${weight} ${size}px ${FONT}`
    width = context.measureText(text).width
  } else width = text.length * size * 0.56
  cache.set(key, width)
  return width
}
