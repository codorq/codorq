import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { defaultTmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { testFixturePath } from './support/fixture-paths.js'

async function createTestService() {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events-runtime-session-tmux-metadata'))
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('runtime-session-tmux-metadata'),
    eventLogger: logger,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? defaultTmuxRunner(args)
  } as any)
  return { db, service, provider }
}

test('startRuntimeSession persists tmux metadata fields and surfaces them on the record', async () => {
  const { db, service, provider } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    provider.declare({ id: '%900042', session: 'tns-codorq-ws1-sess-tmux-1', window: 0, index: 42, family: 'claude' })
    const started = await service.startRuntimeSessionAsync({
      sessionId: 'sess-tmux-1',
      agentId: agent.id,
      workspaceId: 'ws1',
      backend: 'tmux',
      tmuxSessionName: 'tns-codorq-ws1-sess-tmux-1',
      primaryWindowIndex: 0,
      primaryPaneId: '%900042'
    })

    assert.equal(started.backend, 'tmux')
    assert.equal(started.tmuxSessionName, 'tns-codorq-ws1-sess-tmux-1')
    assert.equal(started.primaryWindowIndex, 0)
    assert.equal(started.primaryPaneId, '%900042')
    assert.ok(started.lastVerifiedAt, 'lastVerifiedAt should be set when adapter metadata is supplied')

    const reloaded = await service.getRuntimeSessionByIdAsync('sess-tmux-1')
    assert.ok(reloaded, 'session should be reloadable')
    assert.equal(reloaded!.backend, 'tmux')
    assert.equal(reloaded!.tmuxSessionName, 'tns-codorq-ws1-sess-tmux-1')
    assert.equal(reloaded!.primaryWindowIndex, 0)
    assert.equal(reloaded!.primaryPaneId, '%900042')
  } finally {
    await db.close()
  }
})

test('startRuntimeSession without tmux fields leaves adapter metadata unset', async () => {
  const { db, service } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    const started = await service.startRuntimeSessionAsync({
      sessionId: 'sess-plain',
      agentId: agent.id,
      workspaceId: 'ws1'
    })

    assert.equal(started.backend, undefined)
    assert.equal(started.tmuxSessionName, undefined)
    assert.equal(started.primaryWindowIndex, undefined)
    assert.equal(started.primaryPaneId, undefined)
    assert.equal(started.lastVerifiedAt, undefined)
  } finally {
    await db.close()
  }
})

test('startRuntimeSession preserves prior tmux metadata across re-binds', async () => {
  const { db, service, provider } = await createTestService()
  try {
    service.upsertWorkspace({ id: 'ws1', title: 'WS1', paths: ['/tmp/ws1'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws1',
      family: 'claude',
      roles: ['dev']
    })

    provider.declare({ id: '%900001', session: 'tns-codorq-ws1-sess-rebind', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      sessionId: 'sess-rebind',
      agentId: agent.id,
      workspaceId: 'ws1',
      backend: 'tmux',
      tmuxSessionName: 'tns-codorq-ws1-sess-rebind',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })

    const rebound = await service.startRuntimeSessionAsync({
      sessionId: 'sess-rebind',
      agentId: agent.id,
      workspaceId: 'ws1'
    })

    assert.equal(rebound.backend, 'tmux')
    assert.equal(rebound.tmuxSessionName, 'tns-codorq-ws1-sess-rebind')
    assert.equal(rebound.primaryWindowIndex, 0)
    assert.equal(rebound.primaryPaneId, '%900001')
  } finally {
    await db.close()
  }
})
