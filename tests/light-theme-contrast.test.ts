import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { composite, contrastRatio, formatRatio, parseColor } from './support/color.js'

/**
 * Light-theme boundary contrast (task dc0b46b2).
 *
 * The source stylesheet is deliberately the input to this test.  Keeping a second copy of the
 * token values here would allow a production token to regress while the test kept measuring the
 * old palette.  Each color is composited over the actual semantic surface it borders.
 */
const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf-8')

function tokensFrom(selector: string): Record<string, string> {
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

const root = tokensFrom(':root {')
const lightOverrides = tokensFrom('[data-theme="light"] {')
const light = { ...root, ...lightOverrides }

const boundaryTokens = ['--line', '--line-subtle', '--line-strong'] as const
const borderedSurfaces = [
  { name: 'panel', token: '--surface' },
  { name: 'navigation', token: '--surface-soft' },
  { name: 'card', token: '--surface-deep' },
  { name: 'control', token: '--surface-input' }
] as const

test('Light: semantic boundary tokens are declared locally rather than inherited from a dark theme', () => {
  for (const token of boundaryTokens) {
    assert.ok(lightOverrides[token], `${token} must be a Light-theme semantic token`)
  }
})

test('Light: every meaningful boundary reaches 3:1 on the composited operator surfaces it divides', () => {
  const canvas = parseColor(light['--bg-0'])
  const failures: string[] = []
  for (const { name, token: surfaceToken } of borderedSurfaces) {
    const surface = composite([parseColor(light[surfaceToken])], canvas)
    for (const lineToken of boundaryTokens) {
      const boundary = composite([parseColor(light[lineToken])], surface)
      const ratio = contrastRatio(boundary, surface)
      if (ratio < 3) failures.push(`${lineToken} on ${name}: ${formatRatio(ratio)} < 3:1`)
    }
  }
  assert.deepEqual(failures, [], `Light meaningful boundaries must meet WCAG non-text contrast\n  ${failures.join('\n  ')}`)
})
