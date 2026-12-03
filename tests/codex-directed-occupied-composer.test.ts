process.env.NODE_ENV = 'test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { MemoryService } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { namespacedPaneId } from './support/pane-ids.js'
import type { TmuxRunner } from '../src/terminal/tmux-orchestrator.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const recorded = readFileSync(new URL('./fixtures/codex-delivery-0.160.0/lifecycle-pane.txt', import.meta.url), 'utf8')
const empty = 'Worked for 1m\n\n› \n\n  GPT-6.1-Sol high · Context 78% used\n'
const occupied = {
  recorded,
  clipped: recorded.split('\n').slice(-8).join('\n'),
  paragraph: empty.replace('› ', '› operator draft\n\n  wait, do not submit bodies.'),
  empty
}
for (const [shape, initial] of Object.entries(occupied)) {
  test(`directed Codex wake preserves ${shape} composer or verifies empty delivery`, async () => {
    const db = await createTestMemoryDb()
    let screen = initial
    let buffer = ''
    const calls: string[][] = []
    const runner: TmuxRunner = args => {
      calls.push([...args])
      if (args[0] === 'set-buffer') buffer = args.at(-1) || ''
      if (args[0] === 'paste-buffer') screen = shape === 'empty'
        ? empty.replace('› ', `› ${buffer}`) : screen + buffer
      if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) screen = empty.replace('Worked for 1m', '• Working (1s • esc to interrupt)')
      const stdout = args[0] === 'capture-pane' ? screen
        : args.includes('#{pane_current_command}') ? 'codex'
        : args.includes('#{pane_width}:#{pane_height}') ? '120:40' : ''
      return { status: 0, stdout, stderr: '' }
    }
    const provider = providerProcessFixture()
    const service = new MemoryService(db, { ...buildTestMemoryConfig(), schedulerDisabled: true, tmuxRunner: args => provider.merge(args, runner(args) as { status: number; stdout: string; stderr: string }), processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader, wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {} })
    try {
      const workspaceId = `occupied-${shape}`
      await service.upsertWorkspaceAsync({ id: workspaceId, title: workspaceId, paths: ['/fixture'] })
      const agent = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], sessionId: `session-${shape}` })
      provider.declare({ id: namespacedPaneId(38), session: 'tns-codex-occupied', window: 0, index: 38, family: 'codex' })
      await service.startRuntimeSessionAsync({ workspaceId, agentId: agent.id, sessionId: `session-${shape}`, tmuxSessionName: 'tns-codex-occupied', primaryWindowIndex: 0, primaryPaneId: namespacedPaneId(38) })
      await service.createTerminalBinding({ workspaceId, agentId: agent.id, sessionId: `session-${shape}`, tmuxSessionName: 'tns-codex-occupied', tmuxWindowIndex: 0, tmuxPaneIndex: 38, tmuxPaneId: namespacedPaneId(38) })
      const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'] })
      await service.setWorkspaceLeadAsync({ workspaceId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
      calls.length = 0
      const result = await service.sendCheckInPromptAsync({ workspaceId, agentIds: [agent.id], prompt: 'c - read QA handoff', caller: { kind: 'agent', agentId: lead.id } })
      const writes = calls.filter(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0]))
      if (shape === 'empty') {
        assert.deepEqual(result.sent, [agent.id], JSON.stringify(result))
        assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
        assert.equal(calls.filter(c => c[0] === 'send-keys' && (c.includes('C-m') || c.includes('Enter'))).length, 1)
      } else {
        assert.deepEqual(result.sent, [])
        assert.ok(['target_stranded_runtime_directive', 'user_input_present'].includes(result.refused[0]?.reason), JSON.stringify(result))
        assert.deepEqual(writes, [])
        assert.equal(screen, initial)
      }
    } finally { await db.close() }
  })
}
