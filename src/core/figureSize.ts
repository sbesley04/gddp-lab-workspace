// Print geometry for figures: physical widths, one layout scale for every figure in a paper, panel composition and
// the resolution tag of a PNG. Pure string and byte work, so it runs in the window, the main process and the tests.

/** Common journal widths. Most journals accept a figure one or two columns wide at these sizes. */
export const FIGURE_WIDTHS = {
  single: { label: 'One column (89 mm)', mm: 89 },
  double: { label: 'Two columns (183 mm)', mm: 183 }
} as const
export type FigureWidth = keyof typeof FIGURE_WIDTHS

export const PRINT_FONT_PX = 12
const PRINT_FONT_PT = 7
/** Charts are laid out in pixels; at this scale 12 px text prints at 7 pt, whatever the figure width. */
export const PX_PER_MM = PRINT_FONT_PX / ((PRINT_FONT_PT * 25.4) / 72)
export const PRINT_DPI = 600

export const mmToPx = (mm: number) => mm * PX_PER_MM
/** Canvas pixels per layout pixel for a PNG at `dpi`. */
export const pngScale = (dpi: number) => dpi / 25.4 / PX_PER_MM

const GAP_MM = 5
const LETTER_MM = 4.5
const ASPECT = 0.74

export interface PanelBox {
  /** Position of the panel's chart, and its size, in layout pixels. */
  x: number
  y: number
  w: number
  h: number
  letter: string | null
}

export interface FigureLayout {
  widthMm: number
  heightMm: number
  widthPx: number
  heightPx: number
  panels: PanelBox[]
}

export const panelLetter = (i: number) => String.fromCharCode(65 + (i % 26)).repeat(1 + Math.floor(i / 26))

/**
 * Places panels left to right, top to bottom: one per row in a one-column figure, two in a two-column figure.
 * `natural` gives the size a panel needs when it is not free to take any size (a matrix): it is scaled to its cell.
 */
export function layoutFigure(width: FigureWidth, natural: ({ w: number; h: number } | null)[]): FigureLayout {
  const widthPx = mmToPx(FIGURE_WIDTHS[width].mm)
  const n = natural.length
  const perRow = width === 'double' && n > 1 ? 2 : 1
  const gap = mmToPx(GAP_MM)
  const letterH = n > 1 ? mmToPx(LETTER_MM) : 0
  const cellW = (widthPx - gap * (perRow - 1)) / perRow
  // A single two-column panel is drawn wider than tall, so it does not fill the page.
  const aspect = width === 'double' && perRow === 1 ? 0.55 : ASPECT
  const panels: PanelBox[] = []
  let y = 0
  for (let i = 0; i < n; i += perRow) {
    const row = natural.slice(i, i + perRow)
    const heights = row.map((s) => (s ? (s.h * cellW) / Math.max(s.w, cellW) : cellW * aspect))
    row.forEach((_, j) => panels.push({ x: j * (cellW + gap), y: y + letterH, w: cellW, h: heights[j], letter: n > 1 ? panelLetter(i + j) : null }))
    y += letterH + Math.max(...heights) + (i + perRow < n ? gap : 0)
  }
  return { widthMm: widthPx / PX_PER_MM, heightMm: y / PX_PER_MM, widthPx, heightPx: y, panels }
}

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]
const r2 = (n: number) => String(Math.round(n * 100) / 100)

/** Gives ids and classes in one SVG a prefix, so several charts can share a document. */
function namespaceSvg(svg: string, prefix: string): string {
  return svg
    .replace(/\sid="([^"]+)"/g, ` id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}$1)`)
    .replace(/((?:xlink:)?href)="#([^"]+)"/g, `$1="#${prefix}$2"`)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, '')
    .replace(/\sclass="[^"]*"/g, '')
}

/** One SVG with a physical size, white background and bold panel letters, from the drawn panels. */
export function composeFigure(layout: FigureLayout, svgs: string[]): string {
  const parts = layout.panels.map((p, i) => {
    const svg = svgs[i]
    const open = /<svg\b[^>]*>/.exec(svg)
    if (!open) throw new Error('A panel is not SVG.')
    const w = parseFloat(attr(open[0], 'width') ?? '')
    const h = parseFloat(attr(open[0], 'height') ?? '')
    if (!(w > 0) || !(h > 0)) throw new Error('A panel has no size.')
    const inner = namespaceSvg(svg.slice(open.index + open[0].length).replace(/<\/svg>\s*$/, ''), `f${i}-`)
    const scale = Math.min(p.w / w, p.h / h)
    const letter = p.letter ? `<text x="${r2(p.x + 2)}" y="${r2(p.y - mmToPx(LETTER_MM) + 14)}" font-family="Helvetica, Arial, sans-serif" font-size="15" font-weight="bold" fill="#000000">${p.letter}</text>` : ''
    return `${letter}<g transform="translate(${r2(p.x)} ${r2(p.y)}) scale(${Math.round(scale * 1e5) / 1e5})">${inner}</g>`
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="${r2(layout.widthMm)}mm" height="${r2(layout.heightMm)}mm" viewBox="0 0 ${r2(layout.widthPx)} ${r2(layout.heightPx)}"><rect width="100%" height="100%" fill="#ffffff"/>${parts.join('')}</svg>`
}

/** Physical size of a figure SVG written by composeFigure. */
export function figureSizeMm(svg: string): { width: number; height: number } {
  const tag = /^<svg\b[^>]*>/.exec(svg)?.[0] ?? ''
  const mm = (name: string) => parseFloat(/^([\d.]+)mm$/.exec(attr(tag, name) ?? '')?.[1] ?? '')
  const width = mm('width')
  const height = mm('height')
  if (!(width > 0 && width <= 400) || !(height > 0 && height <= 1200)) throw new Error('A figure has no valid print size.')
  return { width, height }
}

/** Refuses anything a drawn chart never contains: scripts, styles, event handlers, embedded pages and outside links. */
export function assertPlainSvg(svg: string): void {
  if (!/^<svg\b/.test(svg) || !/<\/svg>\s*$/.test(svg)) throw new Error('A figure is not SVG.')
  // Only markup is checked: a label may say "onset = 3" or "url(x)" (text content is always escaped).
  const tags = (svg.match(/<[^>]*>?/g) ?? []).join('\n')
  const allowed = /^<\/?(svg|g|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|defs|clipPath|linearGradient|radialGradient|stop|mask|pattern)\b/
  for (const tag of svg.match(/<[^>]*>?/g) ?? []) if (!allowed.test(tag)) throw new Error('A figure contains something other than drawing and text.')
  if (/\son\w+\s*=/i.test(tags) || /(?:href|src)\s*=\s*["'](?!#)/i.test(tags) || /url\(\s*(?!["']?#)/i.test(tags)) throw new Error('A figure refers to something outside itself.')
}

// ---------------------------------------------------------------- PNG resolution

let crcTable: Uint32Array | null = null
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function pngSize(png: Uint8Array): { width: number; height: number } {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: v.getUint32(16), height: v.getUint32(20) }
}

/** Adds the resolution (pHYs) to a PNG, so Word, Illustrator and submission systems read its real print size. */
export function withPngDpi(png: Uint8Array, dpi: number): Uint8Array {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const chunk = new Uint8Array(21)
  const cv = new DataView(chunk.buffer)
  cv.setUint32(0, 9)
  chunk.set([0x70, 0x48, 0x59, 0x73], 4) // "pHYs"
  const perMetre = Math.round(dpi / 0.0254)
  cv.setUint32(8, perMetre)
  cv.setUint32(12, perMetre)
  chunk[16] = 1 // unit: metre
  cv.setUint32(17, crc32(chunk.subarray(4, 17)))
  // Copy every chunk except an existing pHYs, inserting the new one after IHDR.
  const parts: Uint8Array[] = [png.subarray(0, 8)]
  for (let at = 8; at + 12 <= png.length; ) {
    const len = v.getUint32(at)
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8))
    const whole = png.subarray(at, at + 12 + len)
    if (type !== 'pHYs') parts.push(whole)
    if (type === 'IHDR') parts.push(chunk)
    at += 12 + len
  }
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
