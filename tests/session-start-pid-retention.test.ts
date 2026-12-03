import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('session_start without pid retains existing canonical session pid', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: {
      enabled: false,
      provider: 'local-hash',
      model: 'local-hash-v1',
      dims: 384,
      minScore: 0.22,
      maxCandidates: 400,
      scoreWeight: 2,
      commandTimeoutMs: 8000
    }
  })

  try {
    const wsId = 'ws-pid-test'
    await service.upsertWorkspaceAsync({ id: wsId, name: 'pid-test', title: 'Pid Test', paths: ['/tmp/foo'] })
    const agent = await service.registerAgentInstance({ family: 'claude', workspaceId: wsId, roles: ['dev'] })

    // Initial start with pid
    const initialSession = await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-1',
      pid: 1234
    })

    assert.equal(initialSession.pid, 1234)
    assert.equal(initialSession.sessionId, 'sess-1')

    // Check agent instances table metadata
    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(updatedAgent?.sessionId, 'sess-1')
    assert.equal(updatedAgent?.metadata?.sessionPid, 1234)

    // Second start without pid
    const secondSession = await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-1'
    })

    assert.equal(secondSession.sessionId, 'sess-1')
    assert.equal(secondSession.pid, 1234, 'Pid should be retained when omitted in startRuntimeSession')

    const finalAgent = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal(finalAgent?.metadata?.sessionPid, 1234, 'Agent metadata sessionPid should be retained')

  } finally {
    db.close()
  }
})
