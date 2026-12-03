import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { validateChannelPost } from '../src/channel/namespace.js'
import { validatedChannelPost } from '../src/mcp/server.js'
import {
  ChannelSocketUnavailableError,
  recordActiveChannelSocket,
  resolveChannelSocketPath
} from '../src/channel/socket.js'

// ── validateChannelPost unit tests ────────────────────────────────────────────

test('validateChannelPost: workspace topic from matching workspace is valid', () => {
  const result = validateChannelPost('workspace/ws-a/tasks', 'ws-a')
  assert.equal(result.valid, true)
})

test('validateChannelPost: workspace topic from different workspace is rejected', () => {
  const result = validateChannelPost('workspace/ws-b/tasks', 'ws-a')
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Cross-workspace/)
})

test('validateChannelPost: workspace topic with no sender workspace constraint is valid', () => {
  const result = validateChannelPost('workspace/ws-a/lead')
  assert.equal(result.valid, true)
})

test('validateChannelPost: agents/presence is valid (legacy compat)', () => {
  const result = validateChannelPost('agents/presence')
  assert.equal(result.valid, true)
})

test('validateChannelPost: agents/presence is valid even with senderWorkspaceId', () => {
  const result = validateChannelPost('agents/presence', 'ws-a')
  assert.equal(result.valid, true)
})

test('validateChannelPost: global topic is valid', () => {
  assert.equal(validateChannelPost('global/announcements').valid, true)
  assert.equal(validateChannelPost('global/system').valid, true)
})

test('validateChannelPost: arbitrary unknown topic prefix is rejected', () => {
  const result = validateChannelPost('unknown/topic')
  assert.equal(result.valid, false)
})

test('validateChannelPost: malformed workspace topic (no subtopic) is rejected', () => {
  const result = validateChannelPost('workspace/ws-a')
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Malformed/)
})

test('validateChannelPost: malformed workspace topic (empty workspaceId) is rejected', () => {
  const result = validateChannelPost('workspace//tasks')
  assert.equal(result.valid, false)
})

// ── validatedChannelPost behaviour tests ─────────────────────────────────────

test('validatedChannelPost: invalid topic silently drops without throwing', async () => {
  const warnings: string[] = []
  const logger = {
    warn: (_c: string, event: string, _d: Record<string, unknown>) => { warnings.push(event) }
  }
  // Use a non-existent socket path — if validation didn't drop it, sendChannelPost would throw.
  await assert.doesNotReject(() =>
    validatedChannelPost('/tmp/nonexistent-codorq.sock', {
      topic: 'unknown/invalid-topic',
      sender: 'test',
      message: 'should be dropped'
    }, 'ws-a', logger)
  )
  assert.ok(warnings.includes('channel-post-rejected'))
})

test('validatedChannelPost: cross-workspace topic is logged and dropped', async () => {
  const warnings: string[] = []
  const logger = {
    warn: (_c: string, event: string, _d: Record<string, unknown>) => { warnings.push(event) }
  }
  await assert.doesNotReject(() =>
    validatedChannelPost('/tmp/nonexistent-codorq.sock', {
      topic: 'workspace/ws-b/tasks',
      sender: 'test',
      message: 'cross-workspace post'
    }, 'ws-a', logger)
  )
  assert.ok(warnings.includes('channel-post-rejected'))
})

test('validatedChannelPost: agents/presence is not blocked (legacy compat)', async () => {
  const warnings: string[] = []
  const logger = {
    warn: (_c: string, event: string, _d: Record<string, unknown>) => { warnings.push(event) }
  }
  // Should attempt to send (socket fails, but validation passes — so it rejects rather than silently dropping)
  await assert.rejects(() =>
    validatedChannelPost('/tmp/nonexistent-codorq.sock', {
      topic: 'agents/presence',
      sender: 'test',
      message: 'agent joined'
    }, 'ws-a', logger)
  )
  assert.equal(warnings.length, 0, 'no validation warning should be logged for legacy presence topic')
})

test('validatedChannelPost: missing active socket rejects with recovery so callers cannot mark notified', async () => {
  const socketPath = join('/tmp', `missing-codorq-${randomUUID()}.sock`)
  const dataDir = join(tmpdir(), `missing-codorq-data-${randomUUID()}`)
  recordActiveChannelSocket(dataDir, socketPath, 'up')
  const selected = resolveChannelSocketPath({ dataDir, env: {} })
  const warnings: string[] = []
  const logger = {
    warn: (_c: string, event: string, _d: Record<string, unknown>) => { warnings.push(event) }
  }

  await assert.rejects(
    () => validatedChannelPost(selected, {
      topic: 'workspace/ws-a/lead',
      sender: 'codex',
      message: 'notify lead'
    }, 'ws-a', logger),
    (error: unknown) => {
      assert.ok(error instanceof ChannelSocketUnavailableError)
      assert.equal(error.socketPath, socketPath)
      assert.equal(error.source, 'runtime-state')
      assert.match(error.message, /channel_post could not reach/)
      assert.match(error.message, /Selection source: runtime-state/)
      assert.match(error.message, /CODORQ_CHANNEL_SOCKET=/)
      return true
    }
  )
  assert.deepEqual(warnings, [])
})
