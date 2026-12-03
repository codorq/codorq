import test from 'node:test'
import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import {
  toSessionRecord,
  sessionControllerFieldsFromMetadataJson,
  buildSessionControllerMetadata,
  type SessionRow
} from '../src/core/session-records.js'

function row(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'sess-1',
    agent: 'claude',
    projectPath: '/tmp/proj',
    title: 'Session One',
    createdAt: '2026-06-03T10:00:00.000Z',
    updatedAt: '2026-06-03T10:05:00.000Z',
    metadataJson: null,
    ...overrides
  }
}

test('toSessionRecord maps row columns and parses controller fields from metadata', () => {
  const record = toSessionRecord(row({
    metadataJson: JSON.stringify({
      workspaceId: 'ws-1',
      hostId: 'host-x',
      pid: 4242,
      status: 'idle',
      backend: 'tmux',
      tmuxSessionName: 'tns-codorq-rt',
      primaryWindowIndex: 2,
      primaryPaneId: '%900009',
      lastVerifiedAt: '2026-06-03T10:04:00.000Z'
    })
  }))
  assert.equal(record.sessionId, 'sess-1')
  assert.equal(record.agentId, 'claude')
  assert.equal(record.workspaceId, 'ws-1')
  assert.equal(record.hostId, 'host-x')
  assert.equal(record.pid, 4242)
  assert.equal(record.status, 'idle')
  assert.equal(record.startedAt, '2026-06-03T10:00:00.000Z')
  assert.equal(record.lastHeartbeatAt, '2026-06-03T10:05:00.000Z')
  assert.equal(record.projectPath, '/tmp/proj')
  assert.equal(record.title, 'Session One')
  assert.equal(record.backend, 'tmux')
  assert.equal(record.tmuxSessionName, 'tns-codorq-rt')
  assert.equal(record.primaryWindowIndex, 2)
  assert.equal(record.primaryPaneId, '%900009')
  assert.equal(record.lastVerifiedAt, '2026-06-03T10:04:00.000Z')
})

test('toSessionRecord applies defaults when metadata is absent', () => {
  const record = toSessionRecord(row({ metadataJson: null, projectPath: null, title: null }))
  assert.equal(record.workspaceId, '')
  assert.equal(record.hostId, hostname())
  assert.equal(record.status, 'active')
  assert.equal(record.pid, undefined)
  assert.equal(record.projectPath, undefined)
  assert.equal(record.title, undefined)
  assert.equal(record.backend, undefined)
  assert.equal(record.tmuxSessionName, undefined)
  assert.equal(record.primaryWindowIndex, undefined)
  assert.equal(record.primaryPaneId, undefined)
  assert.equal(record.lastVerifiedAt, undefined)
})

test('toSessionRecord ignores wrong-typed metadata values', () => {
  const record = toSessionRecord(row({
    metadataJson: JSON.stringify({ pid: '4242', primaryWindowIndex: '2', backend: 7 })
  }))
  assert.equal(record.pid, undefined)
  assert.equal(record.primaryWindowIndex, undefined)
  assert.equal(record.backend, undefined)
})

test('sessionControllerFieldsFromMetadataJson extracts only well-typed controller fields', () => {
  const fields = sessionControllerFieldsFromMetadataJson(JSON.stringify({
    backend: 'tmux',
    tmuxSessionName: 'tns-rt',
    primaryWindowIndex: 1,
    primaryPaneId: '%900003',
    lastVerifiedAt: '2026-06-03T10:00:00.000Z',
    unrelated: 'ignored'
  }))
  assert.deepEqual(fields, {
    backend: 'tmux',
    tmuxSessionName: 'tns-rt',
    primaryWindowIndex: 1,
    primaryPaneId: '%900003',
    lastVerifiedAt: '2026-06-03T10:00:00.000Z'
  })
})

test('sessionControllerFieldsFromMetadataJson returns empty object for null or bad input', () => {
  assert.deepEqual(sessionControllerFieldsFromMetadataJson(null), {})
  assert.deepEqual(sessionControllerFieldsFromMetadataJson('not json'), {})
  assert.deepEqual(sessionControllerFieldsFromMetadataJson(JSON.stringify({ primaryWindowIndex: '2' })), {})
})

test('buildSessionControllerMetadata prefers parsed values, falls back to existing, and stamps lastVerifiedAt', () => {
  const existing = {
    sessionId: 'sess-1',
    agentId: 'claude',
    workspaceId: 'ws-1',
    hostId: 'host-x',
    status: 'active' as const,
    startedAt: '2026-06-03T09:00:00.000Z',
    lastHeartbeatAt: '2026-06-03T09:30:00.000Z',
    updatedAt: '2026-06-03T09:30:00.000Z',
    backend: 'tmux',
    tmuxSessionName: 'tns-old-session',
    primaryWindowIndex: 0,
    primaryPaneId: '%900001'
  }
  const merged = buildSessionControllerMetadata(
    { tmuxSessionName: 'tns-new-session', primaryPaneId: '%900009' },
    existing
  )
  assert.equal(merged.backend, 'tmux', 'unspecified field falls back to existing')
  assert.equal(merged.tmuxSessionName, 'tns-new-session', 'parsed value overrides existing')
  assert.equal(merged.primaryWindowIndex, 0, 'existing numeric zero is preserved')
  assert.equal(merged.primaryPaneId, '%900009')
  assert.equal(typeof merged.lastVerifiedAt, 'string', 'lastVerifiedAt is stamped when fields change')
})

test('buildSessionControllerMetadata returns empty (no lastVerifiedAt) when nothing is set', () => {
  const merged = buildSessionControllerMetadata({}, null)
  assert.deepEqual(merged, {})
  assert.equal('lastVerifiedAt' in merged, false, 'no stamp when there are no controller fields')
})
