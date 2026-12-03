import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildWorkspaceTerminalHealth,
  filterPreferredAgents,
  isActiveTerminalSession
} from '../web/src/WorkspacesTab.js'
import type { AgentInstance, WorkspaceTerminalSessionView } from '../web/src/types.js'

const agent = (id: string, roles: string[]): AgentInstance => ({
  id,
  workspaceId: 'ws',
  family: 'codex',
  displayName: id,
  roles,
  isLead: false,
  status: 'active',
  registeredAt: '2026-06-24T00:00:00.000Z',
  updatedAt: '2026-06-24T00:00:00.000Z',
  queueDepth: 0
})

const session = (over: Partial<WorkspaceTerminalSessionView> = {}): WorkspaceTerminalSessionView => ({
  agentId: 'agent-1',
  displayName: 'agent-1',
  family: 'codex',
  roles: ['dev'],
  isLead: false,
  sessionStatus: 'active',
  launchCommand: 'codorq attach',
  startupPrompt: 'c',
  ...over
})

test('isActiveTerminalSession treats only canonical active sessions as live', () => {
  assert.equal(isActiveTerminalSession(session({ sessionStatus: 'active' })), true)
  assert.equal(isActiveTerminalSession(session({ sessionStatus: 'detached' })), false)
  assert.equal(isActiveTerminalSession(session({ sessionStatus: 'dead' })), false)
  assert.equal(isActiveTerminalSession(session({ sessionStatus: 'missing' })), false)
  assert.equal(isActiveTerminalSession(session({ sessionStatus: 'stale' })), false)
})

test('filterPreferredAgents uses active terminal sessions and never the removed connected status', () => {
  const qaLive = agent('qa-live', ['qa'])
  const qaStale = agent('qa-stale', ['qa'])
  const devLive = agent('dev-live', ['dev'])
  const agents = [qaStale, devLive, qaLive]
  const sessions = [
    session({ agentId: 'qa-stale', sessionStatus: 'stale' }),
    session({ agentId: 'dev-live', sessionStatus: 'active' }),
    session({ agentId: 'qa-live', sessionStatus: 'active' })
  ]

  assert.deepEqual(filterPreferredAgents(agents, sessions, (candidate) => candidate.roles.includes('qa')), [qaLive])
  assert.deepEqual(filterPreferredAgents(agents, sessions, (candidate) => candidate.roles.includes('reviewer')), [devLive, qaLive])
})

test('buildWorkspaceTerminalHealth counts canonical statuses and attention cases', () => {
  const health = buildWorkspaceTerminalHealth([
    session({ agentId: 'active-1', sessionStatus: 'active' }),
    session({ agentId: 'active-blocked', sessionStatus: 'active', activityState: 'blocked' }),
    session({ agentId: 'detached-1', sessionStatus: 'detached' }),
    session({ agentId: 'dead-1', sessionStatus: 'dead' }),
    session({ agentId: 'missing-1', sessionStatus: 'missing' }),
    session({ agentId: 'stale-1', sessionStatus: 'stale' }),
    session({ agentId: 'waiting-1', sessionStatus: 'detached', activityState: 'waiting_for_human' })
  ])

  assert.equal(health.active, 2)
  assert.equal(health.detached, 2)
  assert.equal(health.dead, 1)
  assert.equal(health.missing, 1)
  assert.equal(health.stale, 1)
  assert.equal((health as Record<string, unknown>).connected, undefined)
  assert.deepEqual(health.attention.map((item) => item.agentId), ['active-blocked', 'stale-1', 'waiting-1'])
})
