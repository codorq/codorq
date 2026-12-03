import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Task 2c227fdc: text must follow the root font size (WCAG 1.4.4). Pixel font sizes stayed fixed
// when the operator enlarged text, and long Admin paths widened the page at 150%.

const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf-8')

test('no stylesheet rule sets a pixel font size', () => {
  const pixelSizes = [...css.matchAll(/font-size:\s*[0-9.]+px/g)].map((match) => match[0])
  assert.deepEqual(pixelSizes, [])
})

test('task rows and the task breadcrumb use root-relative sizes', () => {
  for (const selector of ['.tasks-tab-breadcrumb-link {', '.task-row-copy {', '.task-inspector-title {']) {
    const start = css.indexOf(selector)
    assert.notEqual(start, -1, `${selector} must exist`)
    const body = css.slice(start, css.indexOf('}', start))
    assert.match(body, /font-size:\s*[0-9.]+r?em/, `${selector} must size text in rem or em`)
  }
})

test('Admin form values wrap inside their column instead of widening the page', () => {
  assert.match(css, /\.admin-page \.form-grid > \*,\s*\.admin-page \.details-grid code \{ overflow-wrap: anywhere; \}/)
})
