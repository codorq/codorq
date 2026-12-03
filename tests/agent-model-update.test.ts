import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { MemoryEventLogger } from '../src/memory/events.js'

// Task b45211a8: the Stop hook follows a mid-session /model switch through updateAgentInstance,
// so the registered model and the source it was read from must both land on the identity.
test('a model update replaces the registered model and records where it came from', async () => {
  const db = await createTestMemoryDb()
  const events: Array<Parameters<MemoryEventLogger['log']>[0]> = []
  const service = new MemoryService(db, {
    eventLogger: { log: (event) => events.push(event) },
    redactSensitive: true,
    namespace: 'work',
    agentHeartbeatTtlMs: 2000,
    semantic: { enabled: false, provider: 'local-hash', model: 'test', dims: 384, minScore: 0.22, maxCandidates: 400, scoreWeight: 2, commandTimeoutMs: 8000 },
    policy: 'default',
    sensitivity: 'private'
  })

  try {
    await service.init()
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1', family: 'claude', roles: ['dev'], sessionId: 'sess-model', model: 'claude-fable-5-1',
      metadata: { modelSource: 'payload' }
    })
    assert.equal(agent.metadata?.model, 'claude-fable-5-1')
    assert.equal(agent.metadata?.modelSource, 'payload')

    const updated = await service.updateAgentInstanceAsync({
      agentId: agent.id, model: 'claude-sonnet-5-5', metadata: { modelSource: 'transcript' }
    })
    assert.equal(updated.metadata?.model, 'claude-sonnet-5-5')
    assert.equal(updated.metadata?.modelSource, 'transcript')
    assert.deepEqual(updated.roles, ['dev'], 'a model update leaves the roles alone')
    const modelChange = (model: string) => events.find((event) => event.entity === 'agent_instance' && event.metadata?.model === model)
    assert.equal(modelChange('claude-sonnet-5-5')?.metadata?.previousModel, 'claude-fable-5-1', 'the audit records the model it replaced')

    service.updateAgentInstance({ agentId: agent.id, model: 'claude-opus-5-5' })
    assert.equal(modelChange('claude-opus-5-5')?.metadata?.previousModel, 'claude-sonnet-5-5', 'and so does the synchronous path')
  } finally {
    await db.close()
  }
})
