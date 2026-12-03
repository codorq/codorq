import test from 'node:test'
import assert from 'node:assert/strict'
import {
  computeAgentIsLive,
  isProcessAlive,
  DEFAULT_AGENT_HEARTBEAT_TTL_MS
} from '../src/core/agent-liveness.js'

test('isProcessAlive returns true for current process', () => {
  assert.equal(isProcessAlive(process.pid), true)
})

test('isProcessAlive returns false for invalid pids', () => {
  assert.equal(isProcessAlive(null), false)
  assert.equal(isProcessAlive(undefined), false)
  assert.equal(isProcessAlive(0), false)
  assert.equal(isProcessAlive(-1), false)
  assert.equal(isProcessAlive(NaN), false)
})

test('isProcessAlive returns false for almost-certainly-dead pid', () => {
  // 2^22 is far above typical Linux kernel.pid_max (4194304) being in active use; safe sentinel for "dead"
  assert.equal(isProcessAlive(4194303), false)
})

test('PID alive + stale heartbeat → isLive=true (PID wins)', () => {
  const now = Date.now()
  const stale = new Date(now - 10 * 60 * 60 * 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: process.pid,
    sessionUpdatedAt: stale,
    agentUpdatedAt: stale,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, true)
})

test('PID dead + fresh heartbeat → isLive=false (PID wins)', () => {
  const now = Date.now()
  const fresh = new Date(now).toISOString()
  const result = computeAgentIsLive({
    sessionPid: 4194303,
    sessionUpdatedAt: fresh,
    agentUpdatedAt: fresh,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, false)
})

test('No PID + fresh heartbeat → isLive=true (backwards compat)', () => {
  const now = Date.now()
  const fresh = new Date(now - 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: null,
    sessionUpdatedAt: fresh,
    agentUpdatedAt: fresh,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, true)
})

test('No PID + stale heartbeat → isLive=false', () => {
  const now = Date.now()
  const stale = new Date(now - 10 * 60 * 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: null,
    sessionUpdatedAt: stale,
    agentUpdatedAt: stale,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, false)
})

test('No PID + missing timestamps → isLive=false', () => {
  const result = computeAgentIsLive({
    sessionPid: null,
    sessionUpdatedAt: null,
    agentUpdatedAt: null
  })
  assert.equal(result, false)
})

test('PID zero is treated as unset (falls through to heartbeat)', () => {
  const now = Date.now()
  const fresh = new Date(now - 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: 0,
    sessionUpdatedAt: fresh,
    agentUpdatedAt: fresh,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, true)
})

test('default TTL is 10 minutes', () => {
  assert.equal(DEFAULT_AGENT_HEARTBEAT_TTL_MS, 10 * 60 * 1000)
})

test('stale heartbeat + live terminal binding → isLive=true', () => {
  const now = Date.now()
  const stale = new Date(now - 10 * 60 * 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: null,
    sessionUpdatedAt: stale,
    agentUpdatedAt: stale,
    hasLiveTerminalBinding: true,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, true)
})

test('stale heartbeat + no terminal binding → isLive=false', () => {
  const now = Date.now()
  const stale = new Date(now - 10 * 60 * 1000).toISOString()
  const result = computeAgentIsLive({
    sessionPid: null,
    sessionUpdatedAt: stale,
    agentUpdatedAt: stale,
    hasLiveTerminalBinding: false,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, false)
})

test('dead PID + live terminal binding → isLive=true (pane visibly running)', () => {
  const now = Date.now()
  const fresh = new Date(now).toISOString()
  const result = computeAgentIsLive({
    sessionPid: 4194303,
    sessionUpdatedAt: fresh,
    agentUpdatedAt: fresh,
    hasLiveTerminalBinding: true,
    ttlMs: 60_000,
    now
  })
  assert.equal(result, true)
})
