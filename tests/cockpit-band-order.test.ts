import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CockpitBands, activitySummary } from '../web/src/cockpit/CockpitBands.js'

;(globalThis as { React?: unknown }).React = React

// Task d7697e27: progress leads the Cockpit, View all appears only where it leads to something, and
// claim activity reads as plain counts rather than "0 of 1 claims fresh".

const NOW = Date.parse('2026-10-10T19:00:00.000Z')
const link = (label = 'View all') => ({ label, href: '#x', onClick: () => {} })

function render(over: { needsYou?: number; leadHandling?: number; stalled?: number; executing?: number; claims?: number } = {}) {
  const row = (taskId: string) => ({ taskId, title: `Task ${taskId}`, status: 'in_progress', assignedAgentId: 'claude-694', sinceAt: '2026-10-10T18:50:00.000Z' })
  const band = (count = 0, prefix = 't') => ({ total: count, rows: Array.from({ length: count }, (_, i) => row(`${prefix}${i}`)) })
  return renderToStaticMarkup(React.createElement(CockpitBands, {
    nowMs: NOW,
    signals: { state: 'ready', bands: { needsYou: { total: over.needsYou ?? 0, rows: [] }, leadHandling: { total: over.leadHandling ?? 0, rows: [] }, hiddenOutOfScope: 0, leadHiddenOutOfScope: 0 }, onRetry: () => {} },
    execution: {
      state: 'ready',
      bands: { stalled: band(over.stalled, 's'), executing: band(over.executing, 'e'), claims: over.claims ?? 0 },
      windowMs: 90_000,
      onRetry: () => {},
      stalledViewAll: link(),
      executingViewAll: link()
    },
    release: { state: 'loading', label: 'Codorq 0.5.0' },
    lead: { displayName: 'cx-codorq-eta', leadState: 'active', conversation: link('Conversation') },
    needsYouViewAll: link(),
    leadViewAll: link(),
    agentLabel: (id: string) => (id === 'claude-694' ? 'cl-codorq-beta' : id),
    onOpenSignal: () => {},
    onOpenTask: () => {}
  }))
}

const bandHtml = (html: string, key: string) => {
  const start = html.indexOf(`data-testid="cockpit-band-${key}"`)
  const next = html.indexOf('data-testid="cockpit-band-', start + 1)
  return html.slice(start, next === -1 ? undefined : next)
}

test('selected release progress is the first band', () => {
  const html = render()
  const order = [...html.matchAll(/data-testid="cockpit-band-([a-z-]+)"/g)].map((match) => match[1])
  assert.deepEqual(order, ['release', 'needs-you', 'stalled', 'executing', 'lead'])
})

test('empty bands offer no View all; bands with items keep it', () => {
  const quiet = render({ claims: 1, stalled: 1 })
  assert.doesNotMatch(bandHtml(quiet, 'needs-you'), /cockpit-band-viewall/, 'no View all into an empty Needs you list')
  assert.doesNotMatch(bandHtml(quiet, 'executing'), /cockpit-band-viewall/)
  assert.doesNotMatch(bandHtml(quiet, 'lead'), /data-route-focus-key="cockpit-band-lead-handling"/)
  assert.match(bandHtml(quiet, 'stalled'), /cockpit-band-viewall/)

  const busy = render({ needsYou: 2, leadHandling: 1, claims: 3, executing: 3 })
  assert.match(bandHtml(busy, 'needs-you'), /cockpit-band-viewall/)
  assert.match(bandHtml(busy, 'executing'), /cockpit-band-viewall/)
  assert.doesNotMatch(bandHtml(busy, 'stalled'), /cockpit-band-viewall/)
  assert.match(bandHtml(busy, 'lead'), /data-route-focus-key="cockpit-band-lead-handling">View all/)
})

test('claim activity reads as plain counts and says what no activity does not prove', () => {
  const html = render({ claims: 1, stalled: 1 })
  assert.match(bandHtml(html, 'stalled'), /Claimed, no recent activity \(1\)/)
  assert.match(bandHtml(html, 'stalled'), /in progress, last task activity 10m/)
  assert.match(bandHtml(html, 'stalled'), /cl-codorq-beta/)
  const executing = bandHtml(html, 'executing')
  assert.match(executing, /Recent task activity \(0\)/)
  assert.match(executing, /0 of 1 claimed task had task-linked activity within the last 90 s; 1 had none\./)
  assert.match(executing, /No recent activity does not prove an agent has stopped/)
  assert.doesNotMatch(html, /claims fresh|Executing now|Stalled claims/)
  assert.equal(activitySummary(2, 5, 90_000), '2 of 5 claimed tasks had task-linked activity within the last 90 s; 3 had none.')
  assert.equal(activitySummary(0, 0, 90_000), 'No task is claimed right now; activity counts task-linked updates within 90 s.')
})
