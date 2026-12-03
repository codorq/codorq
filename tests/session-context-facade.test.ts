import test from 'node:test'
import assert from 'node:assert/strict'
import type { StorageAdapter } from '../src/db/adapter.js'
import type { SessionContext } from '../src/core/service.js'
import { MemoryService } from '../src/core/service.js'

test('async SQLite facade keeps the public sync-method call-through and adapter reads', async () => {
  const queryParameters: unknown[][] = []
  const adapter = {
    engine: 'sqlite',
    requireSqlite: () => ({
      prepare: (_sql: string) => ({
        get: (...parameters: unknown[]) => {
          queryParameters.push(parameters)
          return {
            id: 'sess-1', agent: 'codex', title: 'title', projectPath: '/p', metadataJson: null
          }
        },
        all: (...parameters: unknown[]) => {
          queryParameters.push(parameters)
          return [{ role: 'user', content: 'body', timestamp: '2026-01-01T00:00:00.000Z' }]
        }
      })
    })
  } as unknown as StorageAdapter
  const service = Object.create(MemoryService.prototype) as {
    getAdapter(): StorageAdapter
    getSessionContextAsync(sessionId: string, messageLimit?: number): Promise<SessionContext | null>
    options: { namespace: string }
    logEvent(event: unknown): void
  }
  let adapterReads = 0
  const events: unknown[] = []
  service.getAdapter = () => {
    adapterReads++
    return adapter
  }
  service.options = { namespace: 'team' }
  service.logEvent = (event) => events.push(event)

  assert.deepEqual(await service.getSessionContextAsync('sess-1'), {
    sessionId: 'sess-1', agent: 'codex', title: 'title', projectPath: '/p',
    messages: [{ role: 'user', content: 'body', timestamp: '2026-01-01T00:00:00.000Z' }]
  })
  assert.equal(adapterReads, 2)
  assert.deepEqual(queryParameters, [['sess-1'], ['sess-1', 20]])
  assert.deepEqual(events, [{
    action: 'read', entity: 'session_context', entityId: 'sess-1', sessionId: 'sess-1',
    actorAgent: 'codex', projectPath: '/p'
  }])
})
