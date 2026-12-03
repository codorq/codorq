/**
 * Minimal color math for the theme contrast matrix (task a0744280).
 *
 * Written here rather than pulled in as a dependency: the theme needs exactly four operations -
 * parse the CSS forms the stylesheet actually uses, composite translucent surfaces onto what is
 * behind them, measure WCAG contrast, and measure perceptual lightness. A color library would be a
 * new runtime dependency for test-only arithmetic that is fully specified by published formulas.
 *
 * The compositing step is the part that matters for this theme. Almost every surface token is
 * rgba(), so the color a user actually sees is never the token value - it is that value composited
 * over its parent. Measuring contrast against the token instead of against the composite is how a
 * palette can look compliant on paper and still collapse on screen.
 */

export interface Rgb {
  r: number
  g: number
  b: number
  /** 0..1 */
  a: number
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

/** Parses the CSS color forms this stylesheet uses: hex, rgb(), rgba(), and oklch(). */
export function parseColor(input: string): Rgb {
  const css = input.trim()

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css)
  if (hex) {
    const digits = hex[1].length === 3
      ? hex[1].split('').map((d) => d + d).join('')
      : hex[1]
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: 1
    }
  }

  const rgb = /^rgba?\(\s*([^)]+)\)$/i.exec(css)
  if (rgb) {
    const parts = rgb[1].split(/[,/]/).map((part) => part.trim()).filter(Boolean)
    if (parts.length < 3) throw new Error(`Unparseable rgb color: ${input}`)
    return {
      r: Number(parts[0]),
      g: Number(parts[1]),
      b: Number(parts[2]),
      a: parts.length > 3 ? Number(parts[3]) : 1
    }
  }

  const oklch = /^oklch\(\s*([^)]+)\)$/i.exec(css)
  if (oklch) {
    const [coords, alphaPart] = oklch[1].split('/')
    const parts = coords.trim().split(/\s+/)
    if (parts.length < 3) throw new Error(`Unparseable oklch color: ${input}`)
    const lightness = parts[0].endsWith('%') ? Number(parts[0].slice(0, -1)) / 100 : Number(parts[0])
    return {
      ...oklchToRgb(lightness, Number(parts[1]), Number(parts[2])),
      a: alphaPart === undefined ? 1 : Number(alphaPart.trim())
    }
  }

  throw new Error(`Unsupported color form: ${input}`)
}

const gammaEncode = (channel: number): number => {
  const value = channel <= 0.0031308
    ? channel * 12.92
    : 1.055 * Math.pow(channel, 1 / 2.4) - 0.055
  return clamp01(value) * 255
}

const gammaDecode = (channel255: number): number => {
  const channel = channel255 / 255
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
}

function oklchToRgb(lightness: number, chroma: number, hueDegrees: number): Omit<Rgb, 'a'> {
  const hue = (hueDegrees * Math.PI) / 180
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)

  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.2914855480 * b) ** 3

  return {
    r: gammaEncode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: gammaEncode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: gammaEncode(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
  }
}

/** OKLab lightness of an opaque color, used to judge whether two surfaces read as different. */
export function oklabLightness(color: Rgb): number {
  const r = gammaDecode(color.r)
  const g = gammaDecode(color.g)
  const b = gammaDecode(color.b)

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  return 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
}

/**
 * Composites a translucent color over an opaque backdrop, which is what the eye receives.
 * Accepts a stack so a nested surface can be resolved the way the DOM actually layers it.
 */
export function composite(layers: Rgb[], backdrop: Rgb): Rgb {
  return layers.reduce((below, layer) => ({
    r: layer.r * layer.a + below.r * (1 - layer.a),
    g: layer.g * layer.a + below.g * (1 - layer.a),
    b: layer.b * layer.a + below.b * (1 - layer.a),
    a: 1
  }), { ...backdrop, a: 1 })
}

function relativeLuminance(color: Rgb): number {
  return 0.2126 * gammaDecode(color.r) + 0.7152 * gammaDecode(color.g) + 0.0722 * gammaDecode(color.b)
}

/** WCAG 2.x contrast ratio. Both colors must already be opaque, i.e. composited. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const high = Math.max(relativeLuminance(a), relativeLuminance(b))
  const low = Math.min(relativeLuminance(a), relativeLuminance(b))
  return (high + 0.05) / (low + 0.05)
}

export const formatRatio = (ratio: number): string => `${ratio.toFixed(2)}:1`

/** OKLab coordinates, used as the interpolation space for color-mix(in oklch, ...). */
interface Oklab { l: number; a: number; b: number; alpha: number }

function toOklab(color: Rgb): Oklab {
  const r = gammaDecodeExport(color.r)
  const g = gammaDecodeExport(color.g)
  const b = gammaDecodeExport(color.b)
  const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return {
    l: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
    alpha: color.a
  }
}

function fromOklab(lab: Oklab): Rgb {
  const l = (lab.l + 0.3963377774 * lab.a + 0.2158037573 * lab.b) ** 3
  const m = (lab.l - 0.1055613458 * lab.a - 0.0638541728 * lab.b) ** 3
  const s = (lab.l - 0.0894841775 * lab.a - 1.2914855480 * lab.b) ** 3
  return {
    r: gammaEncodeExport(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: gammaEncodeExport(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: gammaEncodeExport(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s),
    a: lab.alpha
  }
}

const gammaDecodeExport = (channel255: number): number => {
  const channel = channel255 / 255
  return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
}

const gammaEncodeExport = (channel: number): number => {
  const value = channel <= 0.0031308
    ? channel * 12.92
    : 1.055 * Math.pow(channel, 1 / 2.4) - 0.055
  return Math.min(1, Math.max(0, value)) * 255
}

/**
 * Resolves `color-mix(in oklch, A P%, B)`, which this stylesheet uses for nearly every state wash.
 *
 * The common form mixes an accent with `transparent`. Per spec that yields the accent's own color
 * at P% alpha, which matters here: a selected row is not a lighter surface, it is the accent laid
 * over whatever surface is behind it, so its real color depends on the ladder underneath.
 */
export function parseColorMix(css: string, resolveToken: (name: string) => string): Rgb {
  const match = /^color-mix\(\s*in\s+(oklch|oklab)\s*,\s*(.+)\)$/i.exec(css.trim())
  if (!match) throw new Error(`Not a color-mix: ${css}`)
  const space = match[1].toLowerCase()

  const parts = splitTopLevel(match[2]).map((part) => part.trim())
  if (parts.length !== 2) throw new Error(`Unsupported color-mix arity: ${css}`)

  const read = (part: string): { color: string; weight?: number } => {
    const pct = /\s(\d+(?:\.\d+)?)%$/.exec(part)
    return {
      color: pct ? part.slice(0, pct.index).trim() : part,
      weight: pct ? Number(pct[1]) / 100 : undefined
    }
  }

  const first = read(parts[0])
  const second = read(parts[1])
  const firstWeight = first.weight ?? (second.weight !== undefined ? 1 - second.weight : 0.5)

  const resolveOne = (value: string): Rgb =>
    value === 'transparent'
      ? { r: 0, g: 0, b: 0, a: 0 }
      : parseColor(resolveToken(value))

  const a = resolveOne(first.color)
  const b = resolveOne(second.color)

  // Premultiplied interpolation, so mixing with transparent does not drag the hue toward black.
  const alpha = a.a * firstWeight + b.a * (1 - firstWeight)
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 }
  const labA = toOklab(a)
  const labB = toOklab(b)
  const mix = (x: number, y: number) => (x * a.a * firstWeight + y * b.a * (1 - firstWeight)) / alpha
  if (space === 'oklab') {
    return fromOklab({ l: mix(labA.l, labB.l), a: mix(labA.a, labB.a), b: mix(labA.b, labB.b), alpha })
  }

  // `in oklch` interpolates HUE along the shorter arc, which is a different colour from the
  // rectangular blend: mixing a red token into a teal surface travels through green. Modelling
  // oklch as oklab is what let a chip that renders olive in the browser pass this helper, so the
  // two spaces are computed separately here.
  const polar = (lab: { l: number; a: number; b: number }) => ({
    l: lab.l,
    c: Math.sqrt(lab.a ** 2 + lab.b ** 2),
    h: (Math.atan2(lab.b, lab.a) * 180) / Math.PI
  })
  const polarA = polar(labA)
  const polarB = polar(labB)
  let deltaH = ((polarB.h - polarA.h + 540) % 360) - 180
  const weightA = (a.a * firstWeight) / alpha
  const hue = polarA.h + deltaH * (1 - weightA)
  const chroma = mix(polarA.c, polarB.c)
  const radians = (hue * Math.PI) / 180
  return fromOklab({
    l: mix(polarA.l, polarB.l),
    a: chroma * Math.cos(radians),
    b: chroma * Math.sin(radians),
    alpha
  })
}

function splitTopLevel(input: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const char of input) {
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (char === ',' && depth === 0) {
      out.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim()) out.push(current)
  return out
}
