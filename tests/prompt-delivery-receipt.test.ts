import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { MemoryService } from '../src/core/service.js'
import { describeWakeRefusal } from '../src/core/wake-refusal.js'
import { agentActionsRouter } from '../src/web/routes/agent-actions.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const idle = 'Worked for 1m\n\n› \n\n  GPT-6.1-Sol high · Context 78% used\n  ? for shortcuts\n'

for (const failure of ['unverified', 'paste-write', 'enter-write', 'budget'] as const) {
  test(`guarded agent and UI prompt report ${failure} without claiming nothing arrived`, async () => {
    const db = await createTestMemoryDb()
    let pasted = false
    let prompt = ''
    const calls: string[][] = []
    const provider = providerProcessFixture([{ id: '%900004', session: 'tns-receipt', window: 1, index: 4, family: 'codex' }])
    const service = new MemoryService(db, partialServiceOptions({
      namespace: 'work', wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {},
      processLister: provider.processLister,
      processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: args => provider.merge(args, (() => {
        calls.push([...args])
        if (failure === 'budget' && args.includes('#{pane_width}:#{pane_height}')) return { status: 0, stdout: '28:9', stderr: '' }
        if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
        if (args[0] === 'set-buffer') prompt = args[args.length - 1]
        if (args[0] === 'paste-buffer') {
          pasted = true
          if (failure === 'paste-write') return { status: 1, stdout: '', stderr: 'simulated paste write failure' }
        }
        if (args[0] === 'send-keys' && failure === 'enter-write') return { status: 1, stdout: '', stderr: 'simulated Enter write failure' }
        if (args[0] === 'capture-pane') return { status: 0, stdout: !pasted ? idle : failure === 'unverified'
          ? '  clipped lifecycle tail awaiting a redraw\n' : idle.replace('› ', `› ${prompt}`), stderr: '' }
        return { status: 0, stdout: '', stderr: '' }
      })())
    }))
    let server: ReturnType<ReturnType<typeof express>['listen']> | undefined
    try {
      const ws = 'ws-receipt'
      await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/tmp/ws-receipt'] })
      const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'session-receipt' })
      await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId: 'session-receipt', tmuxSessionName: 'tns-receipt', primaryWindowIndex: 1, primaryPaneId: '%900004' })
      await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: 'session-receipt', tmuxSessionName: 'tns-receipt', tmuxWindowIndex: 1, tmuxPaneIndex: 4 })
      const expected = failure === 'budget' ? 'prompt_exceeds_composer_budget' : failure === 'unverified' ? 'prompt_insertion_unverified' : 'delivery_write_failed'
      // The same guarded service backs authenticated workspace_agent_prompt.
      const result = await service.sendCheckInPromptAsync({ workspaceId: ws, agentIds: [agent.id], prompt: 'c', caller: { kind: 'agent', agentId: agent.id } })
      assert.deepEqual(result.sent, [])
      assert.equal(result.refused[0]?.reason, expected)
      assert.doesNotMatch(result.refused[0].nextStep, /nothing arrived|push again/i)
      assert.match(result.refused[0].nextStep, /inspect/i)
      if (failure === 'unverified') assert.equal(calls.some(c => c[0] === 'send-keys'), false)

      // The actual enter:true HTTP route must preserve the same truthful receipt.
      pasted = false
      const app = express()
      app.use(express.json())
      app.use('/api/agents', agentActionsRouter(service))
      server = app.listen(0, '127.0.0.1')
      await new Promise<void>(resolve => server!.once('listening', resolve))
      const port = (server.address() as AddressInfo).port
      const response = await fetch(`http://127.0.0.1:${port}/api/agents/${agent.id}/send-input?workspaceId=${ws}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: 'c', enter: true })
      })
      const body = await response.json() as { reason: string; error: string; sent: string[] }
      if (failure === 'budget') {
        assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
        assert.match(result.refused[0].nextStep, /direct channel/)
        assert.equal(result.refused[0].selfClearing, false)
      }
      assert.equal(response.status, 409)
      assert.equal(body.reason, expected)
      assert.deepEqual(body.sent, [])
      assert.doesNotMatch(body.error, /nothing arrived|push again|Prompt not sent/i)
    } finally {
      if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
      await db.close()
    }
  })
}

test('delivery guidance distinguishes insertion, submission, verification and write failure', () => {
  for (const reason of ['prompt_insertion_unverified', 'prompt_ownership_unverified', 'prompt_ownership_changed', 'prompt_consumed_without_submitted_turn', 'delivery_write_failed', 'delivery_verification_failed', 'delivery_failed']) {
    const result = describeWakeRefusal(reason)
    assert.equal(result.selfClearing, false)
    assert.match(result.nextStep, /inspect/i, reason)
    assert.doesNotMatch(result.nextStep, /nothing arrived|push again|Unrecognised/i, reason)
  }
})
