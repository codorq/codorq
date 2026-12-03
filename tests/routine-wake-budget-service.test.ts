import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryService } from '../src/core/service.js'
import { SHORT_ROUTINE_CHECK_IN } from '../src/core/routine-wake-prompt.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

const idle = 'Worked for 1m\n\n› \n\n  GPT-6.1-Sol high · Context 78% used\n  ? for shortcuts\n'
const directed = 'codorq-wake: directed runtime prompt (not operator-typed) — c'

// Regression SOURCES only: in-memory DB and fake tmux/process evidence, no actual terminal keys.
for (const scenario of ['fit', 'too-small', 'custom', 'handoff-failure', 'identity-change', 'operator-input', 'busy', 'unverified'] as const) {
  test(`routine budget service ${scenario}: durable current-recipient handoff precedes any short paste`, async () => {
    const db = await createTestMemoryDb()
    const root = mkdtempSync(join(tmpdir(), 'codorq-routine-budget-'))
    const calls: string[][] = []
    let inserted = false
    let submitted = false
    let persisted = false
    let prompt = ''
    const provider = providerProcessFixture([{ id: '%900004', session: 'tns-routine-budget', window: 1, index: 4, family: 'codex' }])
    const service = new MemoryService(db, partialServiceOptions({
      namespace: 'work', dataDir: root, wakeInputRecheckDelayMs: 0, tmuxDeliverySleeper: () => {},
      processLister: provider.processLister, processStartTimeReader: provider.processStartTimeReader,
      tmuxRunner: args => provider.merge(args, (() => {
        calls.push([...args])
        if (args.includes('#{pane_width}:#{pane_height}')) return { status: 0, stdout: scenario === 'too-small' ? '28:9' : '59:9', stderr: '' }
        if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
        if (args[0] === 'set-buffer') { assert.ok(persisted); prompt = args[args.length - 1] }
        if (args[0] === 'paste-buffer') inserted = true
        if (args[0] === 'send-keys') submitted = true
        if (args[0] === 'capture-pane') {
          const text = persisted && scenario === 'operator-input' ? idle.replace('› ', '› please wait')
            : submitted && scenario === 'unverified' ? idle
            : (persisted && scenario === 'busy') || submitted ? idle.replace('Worked for 1m', '• Working (1s • esc to interrupt)')
            : inserted ? idle.replace('› ', `› ${prompt}`) : idle
          return { status: 0, stdout: text, stderr: '' }
        }
        return { status: 0, stdout: '', stderr: '' }
      })())
    }))
    try {
      const ws = 'routine-budget'
      await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: [root] })
      const agent = await service.registerAgentInstance({ workspaceId: ws, family: 'codex', roles: ['dev'], sessionId: 'routine-session' })
      await service.startRuntimeSessionAsync({ workspaceId: ws, agentId: agent.id, sessionId: 'routine-session', tmuxSessionName: 'tns-routine-budget', primaryWindowIndex: 1, primaryPaneId: '%900004' })
      await service.createTerminalBinding({ workspaceId: ws, agentId: agent.id, sessionId: 'routine-session', tmuxSessionName: 'tns-routine-budget', tmuxWindowIndex: 1, tmuxPaneIndex: 4 })
      const addMessage = service.addMessageAsync.bind(service)
      service.addMessageAsync = async value => {
        const message = value as { sessionId: string; content: string; metadata?: { kind?: string; agentId?: string; bindingId?: string; sessionId?: string } }
        if (message.metadata?.kind === 'routine_wake_instruction') {
          assert.equal(message.sessionId, `workspace/${ws}/agent/${agent.id}`)
          assert.equal(message.content, directed)
          assert.equal(message.metadata.agentId, agent.id)
          assert.equal(message.metadata.sessionId, 'routine-session')
          assert.ok(message.metadata.bindingId)
          if (scenario === 'handoff-failure') throw new Error('simulated durable handoff unavailable')
          await addMessage(value)
          persisted = true
          if (scenario === 'identity-change') {
            const internal = service as any
            const readBinding = internal.getTerminalBindingById.bind(service)
            internal.getTerminalBindingById = async (id: string) => { const binding = await readBinding(id); return binding ? { ...binding, agentId: 'foreign-agent' } : binding }
          }
          return
        }
        await addMessage(value)
      }
      const result = await service.sendCheckInPromptAsync({ workspaceId: ws, agentIds: [agent.id], prompt: scenario === 'custom' ? 'c qa — approve release' : 'c', caller: { kind: 'agent', agentId: agent.id } })
      if (scenario === 'fit') {
        assert.deepEqual(result.sent, [agent.id])
        assert.equal(prompt, SHORT_ROUTINE_CHECK_IN)
        assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1)
        assert.equal(calls.filter(c => c[0] === 'send-keys').length, 1)
      } else {
        assert.deepEqual(result.sent, [])
        assert.ok(result.refused.length)
        if (scenario !== 'unverified') assert.equal(calls.some(c => ['set-buffer', 'paste-buffer', 'send-keys'].includes(c[0])), false)
        else assert.equal(calls.filter(c => c[0] === 'paste-buffer').length, 1, 'consumption without submitted turn is not a sent acknowledgement')
        if (scenario === 'custom' || scenario === 'too-small') assert.equal(result.refused[0]?.reason, 'prompt_exceeds_composer_budget')
      }
      assert.equal(calls.some(c => ['resize-pane', 'resize-window'].includes(c[0])), false)
    } finally { await db.close(); rmSync(root, { recursive: true, force: true }) }
  })
}
