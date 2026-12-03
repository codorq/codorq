import test from 'node:test'
import assert from 'node:assert/strict'
import { partitionOperatorFeed, type OperatorFeedRow } from '../src/core/operator-feed.js'

const NOW = Date.parse('2026-10-11T13:00:00Z')
const row = (metadata: Record<string, unknown> = {}, minutesAgo = 1): OperatorFeedRow => ({
  topic: 'workspace/ws1/control', sender: 'codorq-integrity-guard',
  message: 'INTEGRITY ALERT technical notice without operator action',
  timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
  metadata: { audience: 'operator', ...metadata }
})
const partition = (rows: OperatorFeedRow[]) => partitionOperatorFeed(rows, new Map(), { now: NOW })

test('the supplied taskless technical notice is history only despite operator audience and integrity wording', () => {
  const notice = row()
  const result = partition([notice])
  assert.equal(result.active.length, 0)
  assert.deepEqual(result.history, [notice], 'classification never removes audit evidence')
})

test('unsupported destinations cannot turn taskless notices into active requests', () => {
  for (const route of ['settings/security', 'admin/no-such-section', 'admin/runtime/extra', 'home/no-such-view', 'workspaces/ws1', 'workspaces/ws1/overview', 'workspaces/ws1/no-such-view', 'tasks/', '#tasks', ' tasks ', 'https://example.com', 'tasks?taskId=t1']) {
    const notice = row({ kind: 'question', action: { label: 'Review configuration', route } })
    const result = partition([notice])
    assert.equal(result.active.length, 0, route)
    assert.deepEqual(result.history, [notice], route)
  }
  const material = row({ kind: 'unknown_incident', severity: 'high', action: { label: 'Review', route: 'settings/security' } })
  assert.equal(partition([material]).active.length, 1, 'an unsupported action never hides a material incident')
})

test('taskless requests require an explanation and an actionable destination or unresolved approval', () => {
  const action = row({ kind: 'question', action: { label: 'Review configuration', route: 'admin/runtime' } })
  const approval = row({ kind: 'approval', approval: { id: 'approval1' } })
  const invalid = [
    row({ kind: 'question' }), row({ action: { label: 'Review', route: '  ' } }),
    row({ action: { label: '  ', route: 'admin/runtime' } }), row({ approval: { id: '  ' } }),
    { ...action, message: '  ' },
    row({ kind: 'approval', approval: { id: 'resolved', resolved: true }, action: { label: 'Review', route: 'admin/runtime' } })
  ]
  const result = partition([action, approval, ...invalid])
  assert.deepEqual(result.active.map(item => item.metadata?.kind), ['question', 'approval'])
  assert.equal(result.history.length, 8)
})

test('routine taskless statuses do not become decisions through severity; unknown material incidents stay visible', () => {
  for (const kind of ['status', 'notice', 'technical_notice', 'trace', 'handoff', 'question', 'approval', 'assignment', 'session_watchdog', 'stale_in_progress', 'worktree_discipline_warning']) {
    assert.equal(partition([row({ kind, severity: 'critical' })]).active.length, 0, kind)
  }
  for (const severity of ['high', 'critical']) {
    const incident = row({ kind: 'unrecognized_integrity_incident', severity })
    assert.equal(partition([incident]).active.length, 1)
    assert.equal(partition([row({ kind: 'unrecognized_integrity_incident', severity, resolved: true })]).active.length, 0)
  }
  assert.equal(partition([row({ kind: 'unrecognized_integrity_incident', severity: 'low' })]).active.length, 0)
})

test('taskless workflow refusals reuse the conservative classifier and retain every history row', () => {
  const routine = row({ kind: 'workflow_alert', error: 'Invalid task status transition: ready -> done.' })
  const unknown = row({ kind: 'workflow_alert', error: 'Unrecognized authority denial' })
  const oldLabel = row({ kind: 'workflow_alert', error: 'Unrecognized authority denial', refusal: { class: 'recoverable' } }, 2)
  const result = partition([routine, unknown, oldLabel])
  assert.equal(result.active.length, 1)
  assert.equal(result.active[0].alert.supersededCount, 1)
  assert.deepEqual(result.history.map(item => item.refusal?.class), ['recoverable', 'integrity', 'integrity'])
})

test('unrelated taskless diagnostics cannot supersede operator requests; resolved requests do not revive', () => {
  const request = row({ action: { label: 'Review configuration', route: 'admin/runtime' } }, 4)
  const otherRequest = row({ action: { label: 'Review release', route: 'tasks' } }, 3)
  const result = partition([row({}, 1), request, otherRequest])
  assert.deepEqual(result.active.map(item => (item.metadata?.action as { route?: string } | undefined)?.route), ['tasks', 'admin/runtime'])
  const resolved = { ...request, timestamp: row({}, 1).timestamp, metadata: { ...request.metadata, resolved: true } }
  assert.equal(partition([request, resolved]).active.length, 0)
  assert.equal(partition([row({ approval: { id: 'expired' } }, 24 * 60 + 1)]).active.length, 0)
})

test('distinct taskless material incidents stay visible while identical repeats aggregate', () => {
  const incident = row({ kind: 'unknown_incident', severity: 'high' })
  const repeated = { ...incident, timestamp: row({}, 2).timestamp }
  const other = { ...incident, message: 'A different unresolved material incident', timestamp: row({}, 3).timestamp }
  const result = partition([incident, repeated, other])
  assert.equal(result.active.length, 2)
  assert.deepEqual(result.active.map(item => item.alert.supersededCount), [1, 0])
  assert.equal(result.history.length, 3)
})
