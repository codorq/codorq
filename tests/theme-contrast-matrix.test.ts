import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { composite, contrastRatio, formatRatio, oklabLightness, parseColor, type Rgb } from './support/color.js'

/**
 * Automated contrast matrix for the operator themes (task a0744280).
 *
 * Every assertion here is made against COMPOSITED colors. Nearly every surface token is rgba(), so
 * the color a user receives is the token composited over what is behind it; measuring against the
 * raw token is how a palette passes review and still collapses on screen, which is the defect this
 * task was opened for.
 *
 * The stylesheet is the source of truth rather than a duplicated palette in the test, so a token
 * edited in one place cannot drift from what is asserted here.
 */

const STYLESHEET = new URL('../web/src/styles.css', import.meta.url)

function readThemeBlock(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(selector)
  assert.notEqual(start, -1, `theme block ${selector} must exist in styles.css`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  const body = css.slice(open + 1, close)

  const tokens: Record<string, string> = {}
  for (const line of body.split('\n')) {
    const match = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i.exec(line)
    if (match) tokens[match[1]] = match[2].trim()
  }
  return tokens
}

const css = readFileSync(STYLESHEET, 'utf-8')

/**
 * Dark Teal is the default theme and lives in :root, so its tokens are read from there; Dark Blue
 * overrides a subset, so it inherits anything it does not restate.
 */
const themes = (() => {
  const root = readThemeBlock(css, ':root {')
  return {
    'Dark Teal': root,
    'Dark Blue': { ...root, ...readThemeBlock(css, '[data-theme="dark-blue"] {') }
  }
})()

/**
 * The four semantic levels AC1 names, mapped to the tokens the components actually use:
 * body background, .tab, .panel, the card surface used in 30+ rules, and inputs.
 */
const SURFACE_LEVELS = [
  { level: 'canvas', token: '--bg-0' },
  { level: 'navigation', token: '--surface-soft' },
  { level: 'section', token: '--surface' },
  { level: 'card', token: '--surface-deep' },
  { level: 'input', token: '--surface-input' }
] as const

/**
 * Minimum OKLab lightness separation for two surfaces to read as different planes.
 *
 * 0.012 is deliberately modest. It is not a published accessibility threshold - none exists for
 * surface separation - it is the point below which these themes' own surfaces became
 * indistinguishable in the operator screenshots that opened this task. Stating it as a number here
 * makes the claim falsifiable instead of a matter of taste.
 */
const MIN_LEVEL_SEPARATION = 0.012

function resolveSurface(tokens: Record<string, string>, token: string): Rgb {
  const canvas = parseColor(tokens['--bg-0'])
  const value = parseColor(tokens[token])
  return composite([value], canvas)
}

for (const [themeName, tokens] of Object.entries(themes)) {
  test(`${themeName}: the four semantic surface levels are perceptually distinct once composited`, () => {
    const measured = SURFACE_LEVELS.map(({ level, token }) => ({
      level,
      token,
      lightness: oklabLightness(resolveSurface(tokens, token))
    }))

    const report = measured.map((m) => `${m.level} (${m.token}) L=${m.lightness.toFixed(4)}`).join('\n  ')

    // Sorted by lightness so the assertion is about separation, not about a particular order:
    // a theme may legitimately put its canvas darkest or lightest.
    const ordered = [...measured].sort((a, b) => a.lightness - b.lightness)
    for (let i = 1; i < ordered.length; i += 1) {
      const gap = ordered[i].lightness - ordered[i - 1].lightness
      assert.ok(
        gap >= MIN_LEVEL_SEPARATION,
        `${themeName}: ${ordered[i - 1].level} and ${ordered[i].level} are only ${gap.toFixed(4)} apart in OKLab lightness, below the ${MIN_LEVEL_SEPARATION} needed to read as separate planes.\n  ${report}`
      )
    }
  })

  test(`${themeName}: text reaches WCAG AA against every surface it is placed on`, () => {
    const failures: string[] = []
    for (const { level, token } of SURFACE_LEVELS) {
      const background = resolveSurface(tokens, token)
      for (const textToken of ['--text', '--pre-text']) {
        const ratio = contrastRatio(composite([parseColor(tokens[textToken])], background), background)
        if (ratio < 4.5) {
          failures.push(`${textToken} on ${level} (${token}): ${formatRatio(ratio)} < 4.5:1`)
        }
      }
    }
    assert.deepEqual(failures, [], `${themeName}: normal text must reach WCAG AA (4.5:1)\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: muted text stays readable while remaining visibly secondary`, () => {
    const failures: string[] = []
    for (const { level, token } of SURFACE_LEVELS) {
      const background = resolveSurface(tokens, token)
      const muted = composite([parseColor(tokens['--muted'])], background)
      const primary = composite([parseColor(tokens['--text'])], background)
      const mutedRatio = contrastRatio(muted, background)
      const primaryRatio = contrastRatio(primary, background)

      // AC4 pulls in two directions at once, so both directions are asserted: muted must stay
      // legible, and it must not creep up until it is indistinguishable from primary text.
      if (mutedRatio < 4.5) failures.push(`--muted on ${level}: ${formatRatio(mutedRatio)} < 4.5:1`)
      if (mutedRatio >= primaryRatio) {
        failures.push(`--muted on ${level} is not secondary: ${formatRatio(mutedRatio)} >= primary ${formatRatio(primaryRatio)}`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: muted text contract\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: status colors keep 3:1 as meaningful UI signal on every surface`, () => {
    const failures: string[] = []
    for (const { level, token } of SURFACE_LEVELS) {
      const background = resolveSurface(tokens, token)
      for (const statusToken of ['--accent', '--danger', '--warn', '--info', '--accent-2']) {
        const raw = tokens[statusToken]
        // Status colors are declared as rgb(var(--x-rgb)); resolve that one indirection.
        const resolved = /^rgb\(var\((--[a-z0-9-]+)\)\)$/i.exec(raw)
        const value = resolved ? `rgb(${tokens[resolved[1]]})` : raw
        const ratio = contrastRatio(composite([parseColor(value)], background), background)
        if (ratio < 3) failures.push(`${statusToken} on ${level}: ${formatRatio(ratio)} < 3:1`)
      }
    }
    assert.deepEqual(failures, [], `${themeName}: status colors must stay legible as signal\n  ${failures.join('\n  ')}`)
  })

  test(`${themeName}: the strong border reaches 3:1 so a boundary is not carried by hue alone`, () => {
    // AC2 forbids leaning on a single border or hue for state. A boundary that is itself invisible
    // cannot carry meaning at all, so the strongest line token is held to the 3:1 that WCAG asks of
    // meaningful non-text UI.
    const failures: string[] = []
    for (const { level, token } of SURFACE_LEVELS) {
      const background = resolveSurface(tokens, token)
      const line = composite([parseColor(tokens['--line-strong'])], background)
      const ratio = contrastRatio(line, background)
      if (ratio < 3) failures.push(`--line-strong on ${level}: ${formatRatio(ratio)} < 3:1`)
    }
    assert.deepEqual(failures, [], `${themeName}: meaningful boundaries must reach 3:1\n  ${failures.join('\n  ')}`)
  })
}

test('Dark Blue and Dark Teal remain recognizably different themes', () => {
  // AC6: the fix must not converge the two themes into one. Hue distance on the canvas is the
  // cheapest honest proxy for "recognizably distinct".
  const teal = parseColor(themes['Dark Teal']['--bg-0'])
  const blue = parseColor(themes['Dark Blue']['--bg-0'])
  const separation = Math.abs(teal.b - blue.b) + Math.abs(teal.g - blue.g) + Math.abs(teal.r - blue.r)
  assert.ok(
    separation >= 30,
    `the two dark canvases must stay visibly different themes, got a channel separation of ${separation}`
  )
})
