import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionStartSchema } from '../src/mcp/server.js'
import { MemoryService } from '../src/core/service.js'
import { createMemoryEventLogger } from '../src/memory/events.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'
import { testFixturePath } from './support/fixture-paths.js'

test('MCP SessionStartSchema preserves tmux adapter fields through parse', () => {
  const parsed = SessionStartSchema.parse({
    sessionId: 'sess-abc',
    agentId: 'claude-ws-1',
    workspaceId: 'ws',
    backend: 'tmux',
    tmuxSessionName: 'tns-codorq-ws-sess-abc',
    primaryWindowIndex: 0,
    primaryPaneId: '%900017'
  })
  assert.equal(parsed.backend, 'tmux')
  assert.equal(parsed.tmuxSessionName, 'tns-codorq-ws-sess-abc')
  assert.equal(parsed.primaryWindowIndex, 0)
  assert.equal(parsed.primaryPaneId, '%900017')
})

test('MCP SessionStartSchema parsed input still persists tmux fields when forwarded to the service', async () => {
  const db = await createTestMemoryDb()
  const logger = createMemoryEventLogger(testFixturePath('events-mcp-session-start-tmux-fields'))
  const provider = providerProcessFixture()
  const service = new MemoryService(db, {
    namespace: 'work',
    dataDir: testFixturePath('mcp-session-start-tmux-fields'),
    eventLogger: logger,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args: readonly string[]) => provider.evidence(args) ?? { status: 0, stdout: '', stderr: '' }
  } as any)
  try {
    service.upsertWorkspace({ id: 'ws', title: 'WS', paths: ['/tmp/ws'] })
    const agent = await service.registerAgentInstance({
      workspaceId: 'ws',
      family: 'claude',
      roles: ['dev']
    })

    const parsed = SessionStartSchema.parse({
      sessionId: 'sess-mcp',
      agentId: agent.id,
      workspaceId: 'ws',
      backend: 'tmux',
      tmuxSessionName: 'tns-codorq-ws-sess-mcp',
      primaryWindowIndex: 1,
      primaryPaneId: '%900099'
    })

    provider.declare({ id: namespacedPaneId(99), session: 'tns-codorq-ws-sess-mcp', window: 1, index: 99, family: 'claude' })
    const session = await service.startRuntimeSessionAsync(parsed)
    assert.equal(session.backend, 'tmux')
    assert.equal(session.tmuxSessionName, 'tns-codorq-ws-sess-mcp')
    assert.equal(session.primaryWindowIndex, 1)
    assert.equal(session.primaryPaneId, '%900099')

    const reloaded = await service.getRuntimeSessionByIdAsync('sess-mcp')
    assert.ok(reloaded)
    assert.equal(reloaded!.backend, 'tmux')
    assert.equal(reloaded!.tmuxSessionName, 'tns-codorq-ws-sess-mcp')
    assert.equal(reloaded!.primaryWindowIndex, 1)
    assert.equal(reloaded!.primaryPaneId, '%900099')
  } finally {
    await db.close()
  }
})
