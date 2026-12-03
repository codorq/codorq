import test from 'node:test'
import assert from 'node:assert/strict'
import { taskActivityAttention } from '../src/mcp/task-activity-attention.js'
import type { ChannelAttentionItem } from '../src/core/workspace-view-types.js'

const now = Date.parse('2026-11-01T12:25:00.000Z')
const own = 'workspace/ws/agent/worker'
function instruction(topic = own, metadata: Record<string, unknown> = {}): ChannelAttentionItem {
  return { type: 'message', topic, sender: 'lead', message: 'priority changed: sealed QA still needs admission',
    timestamp: '2026-11-01T12:20:00.000Z', metadata: { type: 'instruction', priority: 0, ...metadata } }
}

test('own addressed priority instruction yields a read-required hint without message bodies or acknowledgement', () => {
  const row = instruction(own, { audience: [{ type: 'agent', agentId: 'worker' }] })
  const before = JSON.stringify(row)
  const read = (topic: string) => topic === own ? [row] : []
  const first = taskActivityAttention('ws', 'worker', ['dev'], read, now)
  assert.equal(first?.readRequired, true)
  assert.deepEqual(first?.topics, [own])
  assert.equal(first?.acknowledgement, 'none')
  assert.ok(!JSON.stringify(first).includes(row.message))
  assert.match(first!.instruction, /Priority is not execution permission/)
  assert.match(first!.instruction, /stop\/completion\/closure contract/)
  // A hint has no cursor/ACK writer, does not consume the message and repeats on a later ping.
  assert.deepEqual(taskActivityAttention('ws', 'worker', ['dev'], read, now), first)
  assert.equal(JSON.stringify(row), before)
})

test('audiences, topics and freshness exclude peer, foreign, stale and ordinary chatter', () => {
  const calls: string[] = []
  const hint = taskActivityAttention('ws', 'worker', ['dev'], topic => {
    calls.push(topic)
    return [instruction(topic, { audience: [{ type: 'agent', agentId: 'peer' }] }),
      { ...instruction(topic), timestamp: '2026-10-29T12:00:00.000Z' },
      instruction(topic, { type: 'task_updated' })]
  }, now)
  assert.equal(hint, undefined)
  assert.ok(!calls.includes('workspace/foreign/agent/worker'))
  assert.ok(!calls.includes('workspace/ws/agent/peer'))
  assert.ok(!calls.includes('workspace/ws/role/qa'))
})

test('instructions coalesce per topic, rank direct audience first and keep a fixed response budget', () => {
  const hint = taskActivityAttention('ws', 'worker', ['dev', 'reviewer', 'qa'], (topic, limit) => {
    assert.equal(limit, 20)
    const row = instruction(topic, topic === own ? { audience: [{ type: 'agent', agentId: 'worker' }] } : {})
    return Array.from({ length: limit }, () => ({ ...row, message: 'x'.repeat(100_000) }))
  }, now)
  assert.equal(hint?.topics.length, 3)
  assert.equal(hint?.topics[0], own)
  assert.equal(new Set(hint?.topics).size, 3)
  assert.equal(hint?.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(hint)) < 2048)
})

test('absent history with channel transport disabled produces no hint or socket/startup side effects', () => {
  // The helper only receives a history reader: no socket, wake, timer or controller port exists.
  assert.equal(taskActivityAttention('ws', 'worker', ['dev'], () => [], now), undefined)
})

test('role instructions retain existing audience relevance and oversized Unicode topic references are omitted intact', () => {
  const role = 'workspace/ws/role/dev'
  const hint = taskActivityAttention('ws', 'worker', ['dev'], topic => topic === role
    ? [instruction(topic, { audience: [{ type: 'role', role: 'dev' }] })] : [], now)
  assert.deepEqual(hint?.topics, [role])
  const oversized = taskActivityAttention('界'.repeat(500), 'worker', ['dev'], topic => [instruction(topic)], now)
  assert.equal(oversized?.readRequired, true)
  assert.equal(oversized?.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) < 2048)
  assert.ok(oversized?.topics.every(topic => !topic.startsWith('workspace/')))
})
