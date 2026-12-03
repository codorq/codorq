import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createTestMemoryDb } from './support/memory-db.js'
import { MemoryService } from '../src/core/service.js'
import { handleWorkspaceLaunchApi, type WorkspaceLaunchDependencies } from '../src/web/routes/workspace-launch.js'
import { partialServiceOptions } from './support/service-options.js'
import { partialRecord } from './support/partial-shape.js'

async function setup() {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  return { db, service }
}

test('handleWorkspaceLaunchApi supports resume mode', async () => {
  const { db, service } = await setup()
  const wsId = 'ws-resume-api'
  await service.upsertWorkspaceAsync({ id: wsId, title: 'WS Resume', paths: ['/tmp'], namespace: 'work' })

  // 1. Create a "previous" agent with a session
  const agent1 = await service.registerAgentInstance({
    workspaceId: wsId,
    family: 'claude',
    roles: ['dev'],
    metadata: { displayName: 'LogicalA' }
  })
  console.log('Registered Agent DisplayName:', agent1.displayName)
  service.startRuntimeSession({
    workspaceId: wsId,
    agentId: agent1.id,
    sessionId: 'prev-session-id'
  })
  // Unregister so it's expired
  await service.unregisterAgentInstanceAsync(agent1.id, 'exit')

  // 2. Mock dependencies
  const mockCreateTmux = (input: any) => {
    // Assert that resumeId was correctly passed
    const agentId = input.roster[0].agentId
    const cmd = input.commandsByAgentId[agentId]
    if (!cmd) {
      console.error('CommandsByAgentId keys:', Object.keys(input.commandsByAgentId))
      console.error('Expected agentId:', agentId)
    }
    assert.ok(cmd, 'Command for agentId should exist')
    if (!cmd.includes('--resume prev-session-id')) {
      console.error('Actual command:', cmd)
    }
    assert.equal(cmd.includes('--resume prev-session-id'), true)
    return {
      sessionName: 'mock-session',
      plan: { panes: [{ index: 0, agentId }] },
      created: true
    }
  }
  const mockOpenWezterm = async () => 'window-1'

  // 3. Call API with resume=true
  const req = new EventEmitter() as any
  req.method = 'POST'
  req.url = '/api/workspace/launch'

  const res: any = {
    statusCode: 200,
    setHeader: () => {},
    end: (data: string) => {
      let parsed: any
      try {
        parsed = JSON.parse(data)
      } catch (e) {
        console.error('Failed to parse response JSON:', data)
        throw e
      }
      if (parsed.error) {
        console.error('API Error Response:', parsed)
        assert.fail(`API returned error: ${parsed.error}`)
      }
      assert.equal(parsed.workspaceId, wsId)
    }
  }

  const payload = {
    workspace: {
      id: wsId,
      title: 'WS Resume',
      primaryPath: '/tmp',
      paths: ['/tmp'],
      namespace: 'work'
    },
    roster: [{
      family: 'claude',
      role: 'dev',
      displayName: 'LogicalA'
    }],
    launchMode: 'now',
    resume: true
  }

  const handlerPromise = handleWorkspaceLaunchApi({
    req,
    res,
    service,
    deps: partialRecord<WorkspaceLaunchDependencies>({
      createTmuxSessionForWorkspace: mockCreateTmux as any,
      openWezTermForTmuxSession: mockOpenWezterm as any,
      ensureTmuxInstalled: () => true
    })
  })

  req.emit('data', JSON.stringify(payload))
  req.emit('end')

  await handlerPromise

  await db.close()
})
