import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { TaskEvidenceSummary } from '../web/src/workspaces/TaskEvidenceSummary.js'
import { projectTaskSnapshot, projectTaskEventMetrics } from '../src/core/task-metrics.js'

const now = Date.parse('2026-10-10T12:00:00Z')
const snapshot = projectTaskSnapshot([{ id: 'draft', status: 'draft' }], 90_000, now)
const empty = projectTaskEventMetrics([{ id: 'draft', status: 'draft' }], [], now)
function render(overrides: Partial<React.ComponentProps<typeof TaskEvidenceSummary>> = {}) {
  const markup = renderToStaticMarkup(React.createElement(TaskEvidenceSummary, {
    snapshot, eventMetrics: empty, scopeLabel: 'Release 1.0', loading: false, onRetry: () => {}, ...overrides
  }))
  return new JSDOM(markup).window.document
}

test('a successful empty draft-only scope explains no outcomes and keeps sample counts visible', () => {
  const doc = render()
  assert.match(doc.querySelector('[data-testid="event-metrics-empty"]')!.textContent!, /Release 1.0: No completed cycles, review outcomes or QA outcomes in the last 7 days/)
  assert.equal(doc.querySelector('button'), null)
  assert.equal(doc.querySelector('details')!.hasAttribute('open'), false)
  assert.match(doc.querySelector('dl[aria-label="Lifecycle samples and excluded histories"]')!.textContent!, /0 samples · 0 excluded/)
  assert.match(doc.querySelector('summary')!.textContent!, /Lifecycle metric definitions/)
  assert.equal(doc.querySelector('dl[aria-label*="lifecycle metrics"]'), null)
  assert.doesNotMatch(doc.querySelector('[data-testid="event-metrics-empty"]')!.textContent!, /Unavailable|0%|0.0 h/)
})

test('excluded-only event histories are distinct from no observations', () => {
  const metrics = { ...empty, cycle: { ...empty.cycle, excluded: 2 }, review: { ...empty.review, excluded: 1 } }
  const doc = render({ eventMetrics: metrics })
  assert.match(doc.querySelector('[data-testid="event-metrics-empty"]')!.textContent!, /No complete lifecycle samples.*incomplete and excluded/)
  assert.match(doc.querySelector('dl[aria-label="Lifecycle samples and excluded histories"]')!.textContent!, /0 samples · 2 excluded/)
  assert.equal(doc.querySelector('button'), null)
})

test('nonempty first-pass failures remain real zero percent and duration zero remains real', () => {
  const metrics = { ...empty, cycle: { sample: 1, excluded: 0, medianMs: 0, p90Ms: 0 },
    review: { sample: 2, passed: 0, excluded: 1, percent: 0 }, qa: { sample: 1, passed: 1, excluded: 0, percent: 100 } }
  const doc = render({ eventMetrics: metrics, scopeLabel: 'Release 0.5' })
  const values = [...doc.querySelectorAll('dl[aria-label*="lifecycle metrics"] dd')].map(node => node.textContent)
  assert.deepEqual(values, ['0.0 h / 0.0 h', '0%', '100%'])
  assert.equal(doc.querySelector('[data-testid="event-metrics-empty"]'), null)
  assert.match(doc.querySelector('dl[aria-label="Lifecycle samples and excluded histories"]')!.textContent!, /0\/2 first passes · 1 excluded/)
})

test('mixed observed and excluded metrics explain each absent sample without fake zeros', () => {
  const doc = render({ eventMetrics: { ...empty, cycle: { ...empty.cycle, excluded: 1 }, qa: { sample: 1, passed: 0, excluded: 0, percent: 0 } } })
  assert.deepEqual([...doc.querySelectorAll('dl[aria-label*="lifecycle metrics"] dd')].map(node => node.textContent),
    ['No complete cycle histories', 'No review outcomes', '0%'])
})

test('missing history, loading, and request failure are distinct and only failure offers Retry', () => {
  const missing = render({ eventMetrics: null })
  assert.match(missing.body.textContent!, /Lifecycle history was not returned for Release 1.0/)
  assert.equal(missing.querySelector('button'), null)
  const loading = render({ loading: true, failed: true })
  assert.match(loading.body.textContent!, /Loading lifecycle metrics for Release 1.0/)
  assert.equal(loading.querySelector('button'), null)
  assert.equal(loading.querySelector('[data-testid="event-metrics-empty"]'), null)
  const failed = render({ eventMetrics: null, failed: true })
  assert.match(failed.body.textContent!, /Could not load lifecycle metrics for Release 1.0/)
  assert.equal(failed.querySelector('button')!.textContent, 'Retry')
})

test('snapshot loading never claims empty history and missing snapshot alone offers no Retry', () => {
  const loading = render({ snapshot: null, loading: true })
  assert.match(loading.body.textContent!, /Loading metrics for Release 1.0/)
  assert.doesNotMatch(loading.body.textContent!, /No completed cycles/)
  assert.equal(loading.querySelector('button'), null)
  const missing = render({ snapshot: null })
  assert.match(missing.body.textContent!, /Metrics have not been returned for Release 1.0/)
  assert.equal(missing.querySelector('button'), null)
  assert.equal(render({ snapshot: null, failed: true }).querySelector('button')!.textContent, 'Retry')
})
