import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RuntimeLogRecord } from '../web/src/types.js'
import {
  classifyRuntimeLog,
  describeLogsState,
  extractKnownComponents,
  extractRuntimeLogEntities,
  isHighSignalRuntimeLog,
  sanitizeRuntimeLogData
} from '../web/src/LogsTab.js'

function makeRow(overrides: Partial<RuntimeLogRecord>): RuntimeLogRecord {
  return {
    timestamp: overrides.timestamp || '2026-05-25T00:00:00.000Z',
    level: overrides.level || 'info',
    component: overrides.component || 'core',
    event: overrides.event || 'event',
    message: overrides.message || 'message',
    namespace: overrides.namespace,
    data: overrides.data
  } as RuntimeLogRecord
}

test('extractKnownComponents returns distinct sorted components', () => {
  const rows = [
    makeRow({ component: 'mcp' }),
    makeRow({ component: 'core' }),
    makeRow({ component: 'mcp' }),
    makeRow({ component: 'web' }),
    makeRow({ component: 'core' })
  ]
  assert.deepEqual(extractKnownComponents(rows), ['core', 'mcp', 'web'])
})

test('extractKnownComponents handles empty input', () => {
  assert.deepEqual(extractKnownComponents([]), [])
})

test('describeLogsState surfaces error state first', () => {
  const result = describeLogsState({
    rows: [makeRow({})],
    phase: 'idle',
    error: 'boom',
    truncated: false
  })
  assert.equal(result.kind, 'error')
  assert.equal(result.label, 'boom')
})

test('describeLogsState reports loading on first paint', () => {
  const result = describeLogsState({
    rows: null,
    phase: 'fast',
    error: '',
    truncated: false
  })
  assert.equal(result.kind, 'loading')
  assert.match(result.label, /Loading/)
})

test('describeLogsState reports loading more during full-fetch phase', () => {
  const result = describeLogsState({
    rows: [makeRow({})],
    phase: 'full',
    error: '',
    truncated: false
  })
  assert.equal(result.kind, 'ready')
  assert.match(result.label, /more/i)
})

test('describeLogsState reports truncation pill when idle and truncated', () => {
  const result = describeLogsState({
    rows: [makeRow({})],
    phase: 'idle',
    error: '',
    truncated: true
  })
  assert.equal(result.kind, 'ready')
  assert.match(result.label, /truncated/i)
})

test('describeLogsState reports empty when idle and no rows', () => {
  const result = describeLogsState({
    rows: [],
    phase: 'idle',
    error: '',
    truncated: false
  })
  assert.equal(result.kind, 'empty')
  assert.match(result.label, /No runtime logs/)
})

test('describeLogsState reports ready default label when idle with rows', () => {
  const result = describeLogsState({
    rows: [makeRow({})],
    phase: 'idle',
    error: '',
    truncated: false
  })
  assert.equal(result.kind, 'ready')
  assert.equal(result.label, 'Newest first')
})

test('classifyRuntimeLog maps operational events to reviewable domains', () => {
  assert.equal(classifyRuntimeLog(makeRow({ component: 'session-controller', event: 'tmux-kill-session' })), 'terminal')
  assert.equal(classifyRuntimeLog(makeRow({ component: 'memory-service', event: 'assigned-not-claimed-wake-retry' })), 'scheduler')
  assert.equal(classifyRuntimeLog(makeRow({ component: 'memory-service', event: 'agent-reclaim' })), 'agents')
  assert.equal(classifyRuntimeLog(makeRow({ component: 'memory-service', event: 'task-auto-promoted' })), 'tasks')
  assert.equal(classifyRuntimeLog(makeRow({ component: 'notification', event: 'operator-attention-sent' })), 'approvals')
  assert.equal(classifyRuntimeLog(makeRow({ component: 'web', event: 'request-error' })), 'mcp-web')
})

test('isHighSignalRuntimeLog elevates warnings, errors, and operational incidents', () => {
  assert.equal(isHighSignalRuntimeLog(makeRow({ level: 'warn', event: 'routine' })), true)
  assert.equal(isHighSignalRuntimeLog(makeRow({ level: 'info', event: 'scheduler-wake-sent' })), true)
  assert.equal(isHighSignalRuntimeLog(makeRow({ level: 'info', event: 'request-end' })), false)
})

test('extractRuntimeLogEntities returns primary task agent workspace and pane identifiers', () => {
  const result = extractRuntimeLogEntities(makeRow({
    data: {
      workspaceId: 'codorq-runtime',
      taskId: 'task-1',
      agentId: 'agent-1',
      tmuxPane: '%900481',
      ignored: 'value'
    }
  }))
  assert.deepEqual(result, [
    { key: 'workspaceId', value: 'codorq-runtime' },
    { key: 'taskId', value: 'task-1' },
    { key: 'agentId', value: 'agent-1' },
    { key: 'tmuxPane', value: '%900481' }
  ])
})

test('sanitizeRuntimeLogData redacts secrets and truncates large strings', () => {
  const result = sanitizeRuntimeLogData({
    token: 'abc',
    api_key: 'api-key-value',
    'access-key': 'access-key-value',
    clientSecret: 'client-secret-value',
    'client-secret': 'client-secret-kebab-value',
    private_key: 'private-key-value',
    nested: {
      password: 'secret',
      Authorization: 'Bearer abc',
      cookie: 'sid=123',
      session_id: 'session-secret',
      message: 'x'.repeat(300)
    }
  })
  assert.equal(result.token, '[redacted]')
  assert.equal(result.api_key, '[redacted]')
  assert.equal(result['access-key'], '[redacted]')
  assert.equal(result.clientSecret, '[redacted]')
  assert.equal(result['client-secret'], '[redacted]')
  assert.equal(result.private_key, '[redacted]')
  const nested = result.nested as Record<string, unknown>
  assert.equal(nested.password, '[redacted]')
  assert.equal(nested.Authorization, '[redacted]')
  assert.equal(nested.cookie, '[redacted]')
  assert.equal(nested.session_id, '[redacted]')
  assert.equal(String(nested.message).length, 241)
})
