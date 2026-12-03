import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_AGENT_HEARTBEAT_TTL_MS,
  MAX_AGENT_HEARTBEAT_TTL_MS,
  MIN_AGENT_HEARTBEAT_TTL_MS,
  normalizeAgentHeartbeatTtlMs
} from '../src/config.js'

test('normalizeAgentHeartbeatTtlMs defaults to 10 minutes', () => {
  assert.equal(DEFAULT_AGENT_HEARTBEAT_TTL_MS, 10 * 60 * 1000)
  assert.equal(normalizeAgentHeartbeatTtlMs(undefined), DEFAULT_AGENT_HEARTBEAT_TTL_MS)
  assert.equal(normalizeAgentHeartbeatTtlMs(''), DEFAULT_AGENT_HEARTBEAT_TTL_MS)
  assert.equal(normalizeAgentHeartbeatTtlMs('not-a-number'), DEFAULT_AGENT_HEARTBEAT_TTL_MS)
})

test('normalizeAgentHeartbeatTtlMs clamps to safe operator bounds', () => {
  assert.equal(normalizeAgentHeartbeatTtlMs(1), MIN_AGENT_HEARTBEAT_TTL_MS)
  assert.equal(normalizeAgentHeartbeatTtlMs(MAX_AGENT_HEARTBEAT_TTL_MS + 1), MAX_AGENT_HEARTBEAT_TTL_MS)
})

test('normalizeAgentHeartbeatTtlMs accepts numeric strings', () => {
  assert.equal(normalizeAgentHeartbeatTtlMs('900000'), 15 * 60 * 1000)
})
