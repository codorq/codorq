import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NotificationDispatcher, type NotificationBackend, type Notification } from '../src/notifications/index.js'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'

test('integration: service.updateAgentInstance → event bus → dispatcher.start() → backend.send()', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const calls: Notification[] = []
  const backend: NotificationBackend = {
    name: 'stdout',
    available: () => true,
    send: (n) => { calls.push(n) }
  }
  const dispatcher = new NotificationDispatcher(
    { backends: ['stdout'], throttleMs: 1000, minSeverity: 'low' },
    [backend]
  )
  dispatcher.start()
  try {
    const wsId = 'ws-int-1'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS', paths: ['/'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })

    service.updateAgentInstance({
      agentId: agent.id,
      metadata: {
        activityState: 'waiting_for_human',
        waitingForHumanReason: 'integration-test reason'
      }
    })

    assert.equal(calls.length, 1, 'backend should receive exactly one notification')
    assert.equal(calls[0].severity, 'critical')
    assert.match(calls[0].title, /Agent Waiting:/)
    assert.equal(calls[0].body, 'integration-test reason')
    assert.equal(calls[0].workspaceId, wsId)
  } finally {
    dispatcher.stop()
    await db.close()
  }
})

test('integration: non-waiting metadata update does not trigger backend', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  const calls: Notification[] = []
  const backend: NotificationBackend = {
    name: 'stdout',
    available: () => true,
    send: (n) => { calls.push(n) }
  }
  const dispatcher = new NotificationDispatcher(
    { backends: ['stdout'], throttleMs: 1000, minSeverity: 'low' },
    [backend]
  )
  dispatcher.start()
  try {
    const wsId = 'ws-int-2'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS', paths: ['/'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev']
    })

    service.updateAgentInstance({
      agentId: agent.id,
      metadata: { activityState: 'active' }
    })

    assert.equal(calls.length, 0, 'active state should not trigger notification')
  } finally {
    dispatcher.stop()
    await db.close()
  }
})
