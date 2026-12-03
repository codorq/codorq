// Fix coverage for task 9b09c79e: channel delivery must fail closed for invalid workspace and
// agent topics instead of silently misdelivering, e.g. workspace/workspace-portal-auth-theme/agent/<id>
// (a list id's "workspace-<id>" residual reused as the topic's workspace segment).
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolveChannelPost, type ChannelPostResolvers } from '../src/channel/namespace.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

// ── Red regression: the reported list-id-as-workspace-id misroute ──────────────────────────────

test('resolveChannelPost: list id "workspace-<id>" reused as a topic workspace id is rejected with a clear hint', async () => {
  const resolvers: ChannelPostResolvers = {
    workspaceExists: async (id) => id === 'portal-auth-theme',
    resolveAgent: async () => null
  }
  const result = await resolveChannelPost('workspace/workspace-portal-auth-theme/agent/some-agent', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Unknown workspace 'workspace-portal-auth-theme'/)
  assert.match(result.reason || '', /'portal-auth-theme' exists/)
})

test('resolveChannelPost: unknown workspace with no list-id-shaped candidate is rejected without a misleading hint', async () => {
  const resolvers: ChannelPostResolvers = { workspaceExists: async () => false, resolveAgent: async () => null }
  const result = await resolveChannelPost('workspace/totally-unknown/agent/x', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.doesNotMatch(result.reason || '', /list id/)
})

// ── Malformed direct/role addressing must fail clearly, never silently widen to broadcast ──────

test('resolveChannelPost: an agent topic with no id does not silently degrade to broadcast', async () => {
  const resolvers: ChannelPostResolvers = {
    workspaceExists: async () => true,
    resolveAgent: async () => { throw new Error('resolveAgent must not be called for a malformed agent topic') }
  }
  const result = await resolveChannelPost('workspace/ws-a/agent/', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Malformed agent topic/)
})

test('resolveChannelPost: an agent topic with a trailing segment is rejected, not silently truncated', async () => {
  const resolvers: ChannelPostResolvers = {
    workspaceExists: async () => true,
    resolveAgent: async () => { throw new Error('resolveAgent must not be called for a malformed agent topic') }
  }
  const result = await resolveChannelPost('workspace/ws-a/agent/agent-1/extra', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Malformed agent topic/)
})

test('resolveChannelPost: a role topic with no role does not silently degrade to broadcast', async () => {
  const resolvers: ChannelPostResolvers = { workspaceExists: async () => true, resolveAgent: async () => null }
  const result = await resolveChannelPost('workspace/ws-a/role/', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Malformed role topic/)
})

test('resolveChannelPost: a role topic with a trailing segment is rejected, not silently truncated', async () => {
  const resolvers: ChannelPostResolvers = { workspaceExists: async () => true, resolveAgent: async () => null }
  const result = await resolveChannelPost('workspace/ws-a/role/dev/extra', undefined, resolvers)
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Malformed role topic/)
})

// ── Broadcast / role / historical use stays supported, without inventing a live-recipient guarantee ──

test('resolveChannelPost: role, lead, and global topics resolve without ever checking agent liveness', async () => {
  const resolvers: ChannelPostResolvers = {
    workspaceExists: async () => true,
    resolveAgent: async () => { throw new Error('resolveAgent must not be called for non-agent topics') }
  }
  const roleResult = await resolveChannelPost('workspace/ws-a/role/dev', undefined, resolvers)
  assert.equal(roleResult.valid, true)
  assert.deepEqual(roleResult.target, { type: 'role', role: 'dev' })

  const leadResult = await resolveChannelPost('workspace/ws-a/lead', undefined, resolvers)
  assert.equal(leadResult.valid, true)
  assert.deepEqual(leadResult.target, { type: 'broadcast' })

  const globalResult = await resolveChannelPost('global/announcements', undefined, resolvers)
  assert.equal(globalResult.valid, true)
  assert.deepEqual(globalResult.target, { type: 'broadcast' })

  const presenceResult = await resolveChannelPost('agents/presence', undefined, resolvers)
  assert.equal(presenceResult.valid, true)
  assert.deepEqual(presenceResult.target, { type: 'broadcast' })
})

// ── Acknowledgment semantics: a valid resolution never implies the recipient consumed anything ──

test('resolveChannelPost: a valid resolution carries only resolution fields, never consumption/delivery claims', async () => {
  const resolvers: ChannelPostResolvers = {
    workspaceExists: async () => true,
    resolveAgent: async () => ({ displayName: 'cl-test', isLive: true })
  }
  const result = await resolveChannelPost('workspace/ws-a/agent/agent-1', undefined, resolvers)
  assert.equal(result.valid, true)
  assert.ok(result.target && result.target.type === 'agent')
  const target = result.target as unknown as Record<string, unknown>
  assert.equal('acknowledged' in target, false)
  assert.equal('delivered' in target, false)
  assert.equal('consumed' in target, false)
})

// ── Real MemoryService-backed resolvers: unknown agent, expired agent, live agent, offline agent ──

async function newService(overrides: Record<string, unknown> = {}) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: '/tmp/codorq-test',
    ...overrides
  } as any)
  return { db, service }
}

function resolversFor(service: MemoryService): ChannelPostResolvers {
  return {
    workspaceExists: async (workspaceId) => Boolean(await service.getWorkspaceByIdAsync(workspaceId)),
    resolveAgent: async (workspaceId, agentId) => {
      const agent = await service.getAgentInstanceByIdAsync(agentId)
      if (!agent || agent.workspaceId !== workspaceId || agent.status === 'expired') return null
      return { displayName: agent.displayName, isLive: agent.isLive }
    }
  }
}

test('resolveChannelPost: unknown agent, expired agent, and a valid live recipient against a real MemoryService', async () => {
  const { service } = await newService()
  const workspaceId = `ws-${randomUUID()}`
  service.upsertWorkspace({ id: workspaceId, title: 'Channel post fail-closed test', paths: [`/tmp/${workspaceId}`] })

  service.upsertSession({ id: `sess-live-${randomUUID()}`, agent: 'claude' })
  const liveSessionId = `sess-live-${randomUUID()}`
  service.upsertSession({ id: liveSessionId, agent: 'claude' })
  const liveAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: liveSessionId })

  const goneSessionId = `sess-gone-${randomUUID()}`
  service.upsertSession({ id: goneSessionId, agent: 'claude' })
  const goneAgent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: goneSessionId })
  await service.unregisterAgentInstanceAsync(goneAgent.id, 'exit')

  const resolvers = resolversFor(service)

  const unknownAgent = await resolveChannelPost(`workspace/${workspaceId}/agent/does-not-exist`, undefined, resolvers)
  assert.equal(unknownAgent.valid, false)
  assert.match(unknownAgent.reason || '', /Unknown or expired agent/)

  const expired = await resolveChannelPost(`workspace/${workspaceId}/agent/${goneAgent.id}`, undefined, resolvers)
  assert.equal(expired.valid, false, 'an expired agent is not a valid current recipient')

  const live = await resolveChannelPost(`workspace/${workspaceId}/agent/${liveAgent.id}`, undefined, resolvers)
  assert.equal(live.valid, true)
  assert.equal(live.canonicalWorkspaceId, workspaceId)
  assert.ok(live.target && live.target.type === 'agent')
  if (live.target?.type === 'agent') {
    assert.equal(live.target.agentId, liveAgent.id)
    assert.equal(live.target.liveDeliveryPossible, true)
  }
})

test('resolveChannelPost: a registered agent that has gone quiet is a valid offline recipient, not an unknown one', async () => {
  const { db, service } = await newService()
  const workspaceId = `ws-${randomUUID()}`
  service.upsertWorkspace({ id: workspaceId, title: 'Offline recipient test', paths: [`/tmp/${workspaceId}`] })

  const sessionId = `sess-offline-${randomUUID()}`
  service.upsertSession({ id: sessionId, agent: 'claude' })
  const agent = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId })

  // getAgentInstanceByIdAsync judges liveness against DEFAULT_AGENT_HEARTBEAT_TTL_MS (10 minutes),
  // not the service's configured agentHeartbeatTtlMs, so the aged timestamp must clear that default.
  const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString()
  db.raw().prepare('UPDATE sessions SET pid = NULL, updated_at = ? WHERE id = ?').run(stale, sessionId)
  db.raw().prepare('UPDATE agent_instances SET updated_at = ? WHERE id = ?').run(stale, agent.id)

  const result = await resolveChannelPost(`workspace/${workspaceId}/agent/${agent.id}`, undefined, resolversFor(service))
  assert.equal(result.valid, true, 'a merely-offline agent still exists and remains a valid, addressable recipient')
  assert.ok(result.target && result.target.type === 'agent')
  if (result.target?.type === 'agent') {
    assert.equal(result.target.liveDeliveryPossible, false)
  }
})

test('resolveChannelPost: unknown workspace against a real MemoryService is rejected', async () => {
  const { service } = await newService()
  const result = await resolveChannelPost('workspace/does-not-exist-anywhere/agent/x', undefined, resolversFor(service))
  assert.equal(result.valid, false)
  assert.match(result.reason || '', /Unknown workspace/)
})
