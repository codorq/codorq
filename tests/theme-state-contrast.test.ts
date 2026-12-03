import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  composite,
  contrastRatio,
  formatRatio,
  oklabLightness,
  parseColor,
  parseColorMix,
  type Rgb
} from './support/color.js'

/**
 * State contrast for the operator themes (task a0744280, finding e231f67c).
 *
 * The surface matrix proved the five resting planes. This proves the part AC2 is actually about:
 * that active, selected, hover, focus, disabled, loading, warning and error states stay
 * distinguishable, and specifically that they do not depend on a single border or hue.
 *
 * Every state in this stylesheet is a `color-mix(... N%, transparent)` wash, which means a state is
 * not a color of its own - it is an accent laid over whatever surface is behind it. So each state
 * is resolved against its real parent surface here, the same way the browser composites it. A state
 * asserted against its own declared value would pass while being invisible on the surface it is
 * actually drawn on, which is the same mistake the resting palette made.
 */

const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf-8')

function themeTokens(selector: string): Record<string, string> {
  const start = css.indexOf(selector)
  assert.notEqual(start, -1, `${selector} must exist`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  const tokens: Record<string, string> = {}
  for (const line of css.slice(open + 1, close).split('\n')) {
    const match = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i.exec(line)
    if (match) tokens[match[1]] = match[2].trim()
  }
  return tokens
}

const root = themeTokens(':root {')
const themes = {
  'Dark Teal': root,
  'Dark Blue': { ...root, ...themeTokens('[data-theme="dark-blue"] {') }
}

/** Resolves a token reference chain, e.g. var(--accent) -> rgb(var(--accent-rgb)) -> rgb(...). */
function resolve(tokens: Record<string, string>, value: string): string {
  let current = value.trim()
  for (let i = 0; i < 6; i += 1) {
    const varMatch = /^var\((--[a-z0-9-]+)\)$/i.exec(current)
    if (varMatch) { current = tokens[varMatch[1]]; continue }
    const rgbVar = /^rgb\(var\((--[a-z0-9-]+)\)\)$/i.exec(current)
    if (rgbVar) { current = `rgb(${tokens[rgbVar[1]]})`; continue }
    return current
  }
  return current
}

function toRgb(tokens: Record<string, string>, value: string): Rgb {
  const resolved = resolve(tokens, value)
  return resolved.startsWith('color-mix')
    ? parseColorMix(resolved, (inner) => resolve(tokens, inner))
    : parseColor(resolved)
}

/** The composited resting surface a state is drawn on top of. */
function surfaceOf(tokens: Record<string, string>, token: string): Rgb {
  return composite([toRgb(tokens, `var(${token})`)], parseColor(tokens['--bg-0']))
}

/**
 * The states AC2 names, each with the wash the stylesheet applies and the surface it sits on.
 * Values are the literal declarations, so a change to the stylesheet that weakens a state shows up
 * here rather than only in a screenshot nobody re-takes.
 */
const STATES = [
  { name: 'tab active', wash: 'color-mix(in oklch, var(--accent) 15%, transparent)', on: '--surface-soft' },
  { name: 'selected row', wash: 'color-mix(in oklch, var(--accent) 15%, transparent)', on: '--surface-deep' },
  { name: 'agent row selected', wash: 'color-mix(in oklch, var(--accent) 8%, transparent)', on: '--surface-deep' },
  { name: 'error banner', wash: 'color-mix(in oklch, var(--danger) 15%, transparent)', on: '--surface' },
  { name: 'metric alert', wash: 'color-mix(in oklch, var(--danger) 15%, transparent)', on: '--surface' },
] as const

/**
 * States whose signal is a boundary rather than a fill. Held to the 3:1 WCAG asks of meaningful
 * non-text UI, because for these the border IS the state: if it disappears, nothing else says so.
 */
const BORDER_STATES = [
  { name: 'loading panel', border: 'color-mix(in oklch, var(--accent-2) 55%, var(--line))', on: '--surface-deep', parent: '--surface' },
  { name: 'error banner', border: 'color-mix(in oklch, var(--danger) 70%, var(--line))', on: '--surface', parent: '--bg-0' }
] as const

/**
 * Minimum separation for a state wash to be visible against the surface below it.
 *
 * 1.12:1 is modest on purpose. A state wash is a large filled region, not text or an icon, so WCAG's
 * 3:1 non-text threshold is the wrong instrument; what matters is that the region is perceptibly
 * not the resting surface. Below roughly this value these washes disappeared entirely against the
 * old palette, which is what forced every state to be carried by the orange border alone.
 */
const MIN_STATE_SEPARATION = 1.12

for (const [themeName, tokens] of Object.entries(themes)) {
  test(`${themeName}: every state wash is visible against the surface it is drawn on`, () => {
    const failures: string[] = []
    for (const state of STATES) {
      const surface = surfaceOf(tokens, state.on)
      const applied = composite([toRgb(tokens, state.wash)], surface)
      const ratio = contrastRatio(applied, surface)
      if (ratio < MIN_STATE_SEPARATION) {
        failures.push(`${state.name} on ${state.on}: ${formatRatio(ratio)} < ${MIN_STATE_SEPARATION}:1`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: state washes must not vanish into their surface\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: a state carried by its border reaches 3:1 so the boundary is the signal`, () => {
    const failures: string[] = []
    for (const state of BORDER_STATES) {
      const surface = surfaceOf(tokens, state.on)
      const border = composite([toRgb(tokens, state.border)], surface)
      const ratio = contrastRatio(border, surface)
      if (ratio < 3) failures.push(`${state.name} border on ${state.on}: ${formatRatio(ratio)} < 3:1`)
    }
    assert.deepEqual(failures, [], `${themeName}: a border that carries a state must be visible\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: text stays readable on top of every state wash`, () => {
    // A state that is visible but renders its own label unreadable is not an improvement.
    const failures: string[] = []
    for (const state of STATES) {
      const surface = surfaceOf(tokens, state.on)
      const applied = composite([toRgb(tokens, state.wash)], surface)
      const text = composite([toRgb(tokens, 'var(--text)')], applied)
      const ratio = contrastRatio(text, applied)
      if (ratio < 4.5) failures.push(`--text on ${state.name}: ${formatRatio(ratio)} < 4.5:1`)
    }
    assert.deepEqual(failures, [], `${themeName}: text on state washes must reach AA\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: a state is carried by more than one signal, not by the border alone`, () => {
    // AC2's actual requirement. For each accent-driven state the stylesheet pairs a border with a
    // background wash; this asserts the wash alone is perceptible, so removing colour vision or
    // the 1px border still leaves the state readable.
    const failures: string[] = []
    for (const state of STATES.filter((s) => s.wash.includes('--accent'))) {
      const surface = surfaceOf(tokens, state.on)
      const applied = composite([toRgb(tokens, state.wash)], surface)
      const lightnessShift = Math.abs(oklabLightness(applied) - oklabLightness(surface))
      if (lightnessShift < 0.01) {
        failures.push(`${state.name}: wash shifts lightness by only ${lightnessShift.toFixed(4)}, so the border is the only signal`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: state must not rely on a single border/hue\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: status chips are theme-aware rather than hardcoded light-mode colors`, () => {
    // .status-warn shipped as background #fdf2e0 with color #8a4b00: a light chip rendered into a
    // dark cockpit. It is legible in isolation, which is why a contrast-only check would pass it,
    // but it is a page-local patch of exactly the kind this task exists to remove, and it glares
    // against every surface on the ladder.
    const warnBlock = /\.status-warn\s*\{([^}]+)\}/.exec(css)
    assert.ok(warnBlock, '.status-warn must exist')
    // Comments are stripped first: this block's own comment names the old hardcoded values, and
    // scanning them would make the test fail on its own explanation.
    const declarations = warnBlock[1].replace(/\/\*[\s\S]*?\*\//g, '')
    const hardcoded = declarations.match(/#[0-9a-f]{3,6}\b/gi) || []
    assert.deepEqual(
      hardcoded,
      [],
      `.status-warn must use theme tokens, found hardcoded ${hardcoded.join(', ')}`
    )

    const surface = surfaceOf(tokens, '--surface-deep')
    const background = composite([toRgb(tokens, readDeclaration('.status-warn', 'background'))], surface)
    const text = composite([toRgb(tokens, readDeclaration('.status-warn', 'color'))], background)
    const ratio = contrastRatio(text, background)
    assert.ok(ratio >= 4.5, `${themeName}: .status-warn label must reach AA on its own chip, got ${formatRatio(ratio)}`)
  })
}

function readDeclaration(selector: string, property: string): string {
  const block = new RegExp(`\\${selector}\\s*\\{([^}]+)\\}`).exec(css)
  assert.ok(block, `${selector} must exist`)
  const match = new RegExp(`(?:^|;|\\n)\\s*${property}\\s*:\\s*([^;]+)`).exec(block[1])
  assert.ok(match, `${selector} must declare ${property}`)
  return match[1].trim()
}

/**
 * Status, severity and timeline chips (QA fail 4c772a99).
 *
 * QA's objection to the first candidate was that the state vocabulary was argued from token math
 * and two resting screenshots. Driving the real app found what that missed: these chips carried
 * hardcoded hex on hardcoded washes and measured 2.84:1 at 10px on the task inspector in both dark
 * themes, and the status badges drew their label from the same token as their wash.
 *
 * Two things are asserted here so neither can come back. First, that no chip re-introduces a
 * literal color: a hex in these rules is a page-local patch that cannot follow a theme, which is
 * the defect this task exists to remove. Second, that each chip's label clears AA against the
 * ground the chip actually paints - these washes now composite over --surface-input rather than
 * over whatever surface they happen to land on, which is what gave the 10px labels room.
 */

/** Finds a rule by any selector in its selector list, since these chips are declared in groups. */
function chipDeclaration(selector: string, property: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const rule = new RegExp(`(?:^|[},])\\s*([^{}]*${escaped}[^{}]*)\\{([^}]*)\\}`, 'm').exec(css)
  assert.ok(rule, `${selector} must exist`)
  const match = new RegExp(`(?:^|;|\\{)\\s*${property}\\s*:\\s*([^;}]+)`).exec(rule[2])
  assert.ok(match, `${selector} must declare ${property}`)
  return match[1].trim()
}

// Audit 76331960: these normal-size labels were 1.01–1.25:1 in Light because
// dark-theme yellow/purple text was hardcoded. Measure the actual CSS text/wash
// pair across the surfaces where summaries, rows and inspector banners can sit.
const REVIEW_DISPOSITION_LABELS = [
  '.breakdown-tag.tag-held', '.breakdown-tag.tag-coordination',
  // Finding 4b21809c: the no-hold and claimed tags kept hardcoded dark-theme green/blue text
  // and measured 1.37:1 and 1.92:1 in Light on the served 834 build.
  '.breakdown-tag.tag-unheld', '.breakdown-tag.tag-claimed',
  '.disposition-badge.disposition-held', '.disposition-badge.disposition-coordination',
  '.review-queue-disposition-reason.disposition-held', '.review-queue-disposition-reason.disposition-coordination',
  '.inspector-disposition-banner.disposition-held', '.inspector-disposition-banner.disposition-coordination'
] as const

for (const [themeName, tokens] of Object.entries({
  ...themes,
  Light: { ...root, ...themeTokens('[data-theme="light"] {') }
})) {
  test(`${themeName}: review breakdown and disposition labels meet 4.5:1 on their actual washes`, () => {
    const failures: string[] = []
    for (const selector of REVIEW_DISPOSITION_LABELS) {
      for (const surfaceToken of ['--bg-0', '--section-bg', '--surface', '--surface-soft', '--surface-deep', '--surface-input']) {
        const parent = surfaceOf(tokens, surfaceToken)
        const background = composite([toRgb(tokens, chipDeclaration(selector, 'background'))], parent)
        const text = composite([toRgb(tokens, chipDeclaration(selector, 'color'))], background)
        const ratio = contrastRatio(text, background)
        if (ratio < 4.5) failures.push(`${selector} on ${surfaceToken}: ${formatRatio(ratio)} < 4.5:1`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: review disposition text must meet AA\n  ${failures.join('\n  ')}`)
  })
}

const CHIP_RULES = [
  '.severity-critical', '.severity-high', '.severity-medium', '.severity-low',
  '.timeline-kind-handoff', '.timeline-kind-finding_opened', '.timeline-kind-qa_started'
] as const

test('no chip rule re-introduces a hardcoded color', () => {
  const offenders: string[] = []
  for (const selector of CHIP_RULES) {
    const declarations = `${chipDeclaration(selector, 'background')};${chipDeclaration(selector, 'color')}`
    const hex = declarations.match(/#[0-9a-f]{3,6}\b/gi) || []
    const rgba = declarations.match(/rgba?\(\s*\d+\s*,/gi) || []
    if (hex.length > 0 || rgba.length > 0) offenders.push(`${selector}: ${[...hex, ...rgba].join(', ')}`)
  }
  assert.deepEqual(offenders, [], `chips must draw from theme tokens\n  ${offenders.join('\n  ')}`)
})

for (const [themeName, tokens] of Object.entries(themes)) {
  test(`${themeName}: every chip label reaches AA on the ground its own chip paints`, () => {
    const failures: string[] = []
    for (const selector of CHIP_RULES) {
      const background = chipDeclaration(selector, 'background')
      const color = chipDeclaration(selector, 'color')
      // The chip ground is opaque by construction, so it is the composite itself rather than a
      // wash over an unknown parent. Compositing over --bg-0 keeps the helper honest either way.
      const ground = composite([toRgb(tokens, background)], parseColor(tokens['--bg-0']))
      const label = composite([toRgb(tokens, color)], ground)
      const ratio = contrastRatio(label, ground)
      // 10px uppercase is normal text under WCAG, so 4.5 applies with no large-text allowance.
      if (ratio < 4.5) failures.push(`${selector}: ${formatRatio(ratio)} < 4.5:1`)
    }
    assert.deepEqual(failures, [], `${themeName}: chip labels must reach AA\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: severity chips stay distinguishable from each other`, () => {
    // AC4. Solving each label against its own ground pulls them all toward the text colour, so
    // this is the guard that keeps the fix from flattening critical, high, medium and low into
    // four similar pastels.
    const labels = CHIP_RULES.slice(0, 4).map((selector) => ({
      selector,
      rgb: composite([toRgb(tokens, chipDeclaration(selector, 'color'))], parseColor(tokens['--bg-0']))
    }))
    const failures: string[] = []
    for (let i = 0; i < labels.length; i += 1) {
      for (let j = i + 1; j < labels.length; j += 1) {
        const a = labels[i].rgb
        const b = labels[j].rgb
        const distance = Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2)
        if (distance < 24) failures.push(`${labels[i].selector} vs ${labels[j].selector}: ${distance.toFixed(0)}`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: severity colors must not converge\n  ${failures.join('\n  ')}`)
  })
}
