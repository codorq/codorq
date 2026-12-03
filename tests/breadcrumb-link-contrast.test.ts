import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { composite, contrastRatio, formatRatio, parseColor } from './support/color.js'

// Breadcrumb links fell back to the browser's visited purple, unreadable on the dark themes
// (0a1fb40f). This pins the scoped rule for both breadcrumbs in every link state and checks the
// resulting colours against each theme's surfaces, so the fix does not rest on screenshots alone.

const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf-8')

function themeTokens(selector: string): Record<string, string> {
  const start = css.indexOf(selector)
  assert.notEqual(start, -1, `theme block ${selector} must exist`)
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start))
  const tokens: Record<string, string> = {}
  for (const line of body.split('\n')) {
    const match = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i.exec(line)
    if (match) tokens[match[1]] = match[2].trim()
  }
  return tokens
}

function resolve(tokens: Record<string, string>, value: string): string {
  return value.replace(/var\((--[a-z0-9-]+)\)/gi, (_, name: string) => resolve(tokens, tokens[name] ?? ''))
}

const root = themeTokens(':root {')
const themes: Record<string, Record<string, string>> = {
  'Dark Teal': root,
  'Dark Blue': { ...root, ...themeTokens('[data-theme="dark-blue"] {') },
  Light: { ...root, ...themeTokens('[data-theme="light"] {') }
}

function ruleBody(selectorLine: string): string {
  const start = css.indexOf(selectorLine)
  assert.notEqual(start, -1, `styles.css must contain the selector ${selectorLine}`)
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start))
}

test('both breadcrumbs pin link and visited colour so the browser visited purple never applies', () => {
  for (const scope of ['.app-breadcrumb', '.tasks-tab-breadcrumb']) {
    for (const state of ['link', 'visited']) {
      assert.ok(css.includes(`${scope} a:${state}`), `${scope} a:${state} must be styled`)
    }
    assert.ok(css.includes(`${scope} a:focus-visible`), `${scope} a:focus-visible must be styled`)
  }
  assert.match(ruleBody('.app-breadcrumb a:link,'), /color:\s*var\(--accent-2\)/)
  assert.match(ruleBody('.app-breadcrumb a:hover,'), /color:\s*var\(--text\)/)
  assert.match(ruleBody('.app-breadcrumb a:focus-visible,\n.tasks-tab-breadcrumb a:focus-visible {'), /outline:\s*2px solid var\(--accent-2\)/)
})

test('breadcrumb link and hover colours reach 4.5:1 on every surface a breadcrumb sits on, in every theme', () => {
  const failures: string[] = []
  for (const [theme, tokens] of Object.entries(themes)) {
    const canvas = parseColor(resolve(tokens, tokens['--bg-0']))
    for (const surfaceToken of ['--bg-0', '--surface', '--surface-soft']) {
      const surface = composite([parseColor(resolve(tokens, tokens[surfaceToken]))], canvas)
      for (const [state, token] of [['link/visited', '--accent-2'], ['hover/focus', '--text']] as const) {
        const ratio = contrastRatio(parseColor(resolve(tokens, tokens[token])), surface)
        if (ratio < 4.5) failures.push(`${theme} ${state} on ${surfaceToken}: ${formatRatio(ratio)}`)
      }
    }
  }
  assert.deepEqual(failures, [])
})
