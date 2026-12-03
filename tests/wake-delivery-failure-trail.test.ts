// Task b31d5553, finding 161984ff. The per-attempt trail was added to the agent-wake-failed log
// because diagnosing the Antigravity strand required capturing a live pane by hand at the right
// second: the log said only "delivery_failed" while TmuxDeliveryFailed knew which keys had been
// tried and whether the prompt was still pending after each. The behaviour shipped without a test,
// so nothing stopped a later change from dropping the field again and making the next delivery
// failure just as opaque.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { claudeComposerCapture } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { namespacedPaneId } from './support/pane-ids.js'

test('a failed wake delivery logs the keys it tried, not just that it failed', async () => {
  const warnings: Array<{ event: string; payload: Record<string, unknown> }> = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  // A Claude pane that shows the pasted wake in its composer but never submits it on Enter.
  let pasted = ''
  const buffers = new Map<string, string>()
  const runner = (args: readonly string[]) => {
    if (args[0] === 'set-buffer') buffers.set(args[2], args[args.length - 1])
    if (args[0] === 'paste-buffer') pasted = buffers.get(args[args.indexOf('-b') + 1]) ?? ''
    if (args[0] === 'display-message' && args.includes('#{pane_in_mode}')) return { status: 0, stdout: '0\n', stderr: '' }
    if (args[0] === 'capture-pane') return { status: 0, stdout: claudeComposerCapture([`❯ ${pasted}`]), stderr: '' }
    if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { status: 0, stdout: 'claude\n', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    schedulerDisabled: true,
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => provider.merge(args, runner(args)),
    tmuxDeliverySleeper: () => undefined,
    runtimeLogger: {
      debug: () => {},
      info: () => {},
      warn: (_scope: string, event: string, payload?: Record<string, unknown>) => {
        warnings.push({ event, payload: payload || {} })
      },
      error: () => {}
    }
  }))
  try {
    const wsId = 'ws-wake-trail'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'Wake trail', paths: ['/tmp/ws-wake-trail'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-wake-trail'
    })
    provider.declare({ id: namespacedPaneId(3), session: 'tns-codorq', window: 1, index: 3, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-wake-trail',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: namespacedPaneId(3)
    })
    const binding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: agent.sessionId,
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 3,
      tmuxPaneId: namespacedPaneId(3)
    })

    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Wake that cannot submit',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, assignedAgentId: agent.id, requiredRoles: ['dev'],
        executionReady: true, acceptanceCriteria: ['Preserve failed delivery trail'], testPlan: ['Inspect submit attempts'] }
    })

    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent,
      binding,
      target: `${binding.tmuxSessionName}:${binding.tmuxWindowIndex}.${binding.tmuxPaneIndex}`,
      taskId: task.id,
      title: 'Wake that cannot submit',
      reason: 'test'
    })

    assert.equal(result.ok, false, 'a pane that never submits must not report a delivered wake')

    const failure = warnings.find((entry) => entry.event === 'agent-wake-failed')
    assert.ok(failure, `expected agent-wake-failed, saw: ${warnings.map((w) => w.event).join(', ') || 'none'}`)
    assert.ok(
      typeof failure.payload.deliveryReason === 'string' && failure.payload.deliveryReason,
      'the log must name the delivery reason, not only the coarse wake outcome'
    )

    const attempts = failure.payload.attempts as Array<Record<string, unknown>> | undefined
    assert.ok(Array.isArray(attempts) && attempts.length > 0, 'the per-attempt trail must reach the log')
    assert.ok(
      attempts.some((attempt) => attempt.action === 'paste'),
      'the trail starts at insertion, which is where the Antigravity failure actually was'
    )
    assert.ok(
      attempts.every((attempt) => typeof attempt.action === 'string' && 'pendingAfter' in attempt),
      'each attempt names what was done and whether the prompt was still pending after it'
    )
    assert.ok(
      attempts.some((attempt) => typeof attempt.key === 'string' && /Enter|C-m|paste|literal/.test(String(attempt.key))),
      'and which key was used, which is the question the old log could not answer'
    )
  } finally {
    await db.close()
  }
})
