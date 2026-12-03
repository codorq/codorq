import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'
import { observeAgentWorkDiagnosticInPane, type TmuxRunner } from '../src/terminal/tmux-orchestrator.js'

const semanticDisabled: SemanticRuntimeConfig = {
  enabled: false,
  provider: 'local-hash',
  model: 'local-hash-v1',
  dims: 384,
  minScore: 0.22,
  maxCandidates: 400,
  scoreWeight: 2,
  commandTimeoutMs: 8000
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('both reproduced idle Antigravity shapes classify as idle while active footer, running command, and real spinner stay busy with sanitized diagnostics', () => {
  const bareIdle = [
    '⣷  Calling MCP tool...',
    'Completed the handoff and updated metadata.',
    '> ',
    'Gemini 3.8 Flash · medium'
  ].join('\n')
  const bareDiag = observeAgentWorkDiagnosticInPane('ag:0.1', () => ({ status: 0, stdout: bareIdle, stderr: '' }), { family: 'antigravity' })
  assert.deepEqual(bareDiag, {
    observation: 'idle',
    classifierReason: 'composer_idle',
    composerRecognized: true,
    activeFooter: false,
    relativeRow: null
  })

  const ruledProseIdle = [
    '⣷  Calling MCP tool...',
    '• Running the targeted test suite confirmed 21 passing checks.',
    '──────────────────────────────',
    '> ',
    '──────────────────────────────',
    'Gemini 3.8 Flash · medium'
  ].join('\n')
  const ruledDiag = observeAgentWorkDiagnosticInPane('ag:0.1', () => ({ status: 0, stdout: ruledProseIdle, stderr: '' }), { family: 'antigravity' })
  assert.deepEqual(ruledDiag, {
    observation: 'idle',
    classifierReason: 'composer_idle',
    composerRecognized: true,
    activeFooter: false,
    relativeRow: null
  })

  const activeEmptyComposer = [
    '──────────────────────────────',
    '> ',
    '──────────────────────────────',
    'esc to cancel   Gemini 3.8 Flash · medium'
  ].join('\n')
  const activeDiag = observeAgentWorkDiagnosticInPane('ag:0.1', () => ({ status: 0, stdout: activeEmptyComposer, stderr: '' }), { family: 'antigravity' })
  assert.equal(activeDiag.observation, 'busy')
  assert.equal(activeDiag.classifierReason, 'active_turn_footer')
  assert.equal(activeDiag.composerRecognized, true)
  assert.equal(activeDiag.activeFooter, true)
  assert.equal(activeDiag.relativeRow, 2)

  const belowCommand = [
    '──────────────────────────────',
    '> ',
    '──────────────────────────────',
    '● [20:53:48] node /tmp/evi.mjs running',
    'Gemini 3.8 Flash · medium'
  ].join('\n')
  const cmdDiag = observeAgentWorkDiagnosticInPane('ag:0.1', () => ({ status: 0, stdout: belowCommand, stderr: '' }), { family: 'antigravity' })
  assert.equal(cmdDiag.observation, 'busy')
  assert.equal(cmdDiag.classifierReason, 'running_command_below_composer')
  assert.equal(cmdDiag.composerRecognized, true)
  assert.equal(cmdDiag.activeFooter, false)
  assert.equal(cmdDiag.relativeRow, 2)

  const adjacentSpinner = [
    '● Working',
    '──────────────────────────────',
    '> ',
    '──────────────────────────────',
    'Gemini 3.8 Flash · medium'
  ].join('\n')
  const spinnerDiag = observeAgentWorkDiagnosticInPane('ag:0.1', () => ({ status: 0, stdout: adjacentSpinner, stderr: '' }), { family: 'antigravity' })
  assert.equal(spinnerDiag.observation, 'busy')
  assert.equal(spinnerDiag.classifierReason, 'adjacent_status_indicator')
  assert.equal(spinnerDiag.composerRecognized, true)
  assert.equal(spinnerDiag.activeFooter, false)
  assert.equal(spinnerDiag.relativeRow, -2)
})

test('changes_required handback defers while active with sanitized classifier metadata and delivers once on idle tick', async () => {
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const capturePane = createPaneCaptureStub({ claudeTargets: (target) => (provider.familyOf(target) ?? 'claude') === 'claude' })
  let paneBusy = true
  const calls: string[][] = []
  const logs: Array<{ event: string; meta: Record<string, unknown> }> = []
  const tmuxRunner: TmuxRunner = (args: ReadonlyArray<string>) => {
    calls.push([...args])
    const base = (() => {
      if (args[0] === 'capture-pane') {
        const pasted = calls.some((call) => call[0] === 'paste-buffer')
        const prompt = calls.filter((call) => call[0] === 'set-buffer').at(-1)?.at(-1) ?? AUTOMATED_WAKE_PROMPT
        const entered = pasted && calls.some((call) => call[0] === 'send-keys' && (call.includes('Enter') || call.includes('C-m')))
        return {
          status: 0,
          stderr: '',
          stdout: [
            ...(entered ? ['> ' + prompt, '⣷  Working...'] : ['⣷  Calling MCP tool...', '• Running the checks finished cleanly.']),
            '──────────────────────────────',
            pasted && !entered ? '> ' + prompt : '> ',
            '──────────────────────────────',
            (paneBusy || entered ? 'esc to cancel   ' : '') + 'Gemini 3.8 Flash · medium'
          ].join('\n')
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    })()
    const merged = provider.merge(args, base)
    if (merged.status === 0 && !merged.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
      return { ...merged, stdout: 'agy\n' }
    }
    if (merged.status === 0 && !merged.stdout) return capturePane(args) ?? merged
    return merged
  }

  const service = new MemoryService(db, {
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    tmuxDeliverySleeper: () => {},
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunnerAsync: provider.observationRunner(),
    tmuxRunner,
    runtimeLogger: {
      debug: () => {},
      info: (_scope: string, event: string, meta?: Record<string, unknown>) => {
        if (meta) logs.push({ event, meta })
      },
      warn: () => {},
      error: () => {}
    } as any
  })

  try {
    const wsId = 'ws-ag-idle-retry'
    service.upsertWorkspace({ id: wsId, title: 'AG Idle Retry', paths: ['/tmp/ws-ag-idle-retry'] })
    const listId = `work::workspace-${wsId}`
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-dev' })
    provider.declare({ id: '%900001', session: 'tns-ag-retry', window: 0, index: 1, family: 'antigravity' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-ag-retry',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], sessionId: 'sess-rev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'sess-rev' })

    const task = service.createTask({
      listId,
      title: 'Retry idle Antigravity wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    const oldReceipt = {
      state: 'inserted',
      submissionAttemptId: 'prior-review',
      taskStatus: 'ready_for_review',
      agentId: reviewer.id,
      bindingId: 'old-review-binding',
      target: 'review-pane',
      prompt: AUTOMATED_WAKE_PROMPT,
      insertedAt: new Date().toISOString()
    }
    db.raw().prepare("UPDATE tasks SET metadata_json=json_set(metadata_json,'$.wakeSubmission',json(?)) WHERE id=?").run(JSON.stringify(oldReceipt), task.id)

    await service.updateTaskAsync({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: dev.id }
    })

    await waitFor(() => logs.some((entry) => entry.event === 'agent-wake-deferred-visible-work'))
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)
    const deferredLog = logs.find((entry) => entry.event === 'agent-wake-deferred-visible-work')!
    assert.equal(deferredLog.meta.classifierReason, 'active_turn_footer')
    assert.equal(deferredLog.meta.composerRecognized, true)
    assert.equal(deferredLog.meta.activeFooter, true)
    assert.equal(deferredLog.meta.relativeRow, 2)
    assert.doesNotMatch(JSON.stringify(deferredLog), /Calling MCP tool|Running the checks/)

    const skippedRow = service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
      .find((row) => row.metadata?.reason === 'target_busy_agent_work_visible')
    assert.deepEqual(skippedRow?.metadata?.classifierDiagnostic, {
      classifierReason: 'active_turn_footer',
      composerRecognized: true,
      activeFooter: true,
      relativeRow: 2
    })

    paneBusy = false
    calls.length = 0
    await (service as any).runIdleWakeTick()
    await waitFor(() => calls.some((call) => call[0] === 'send-keys' && call.includes('tns-ag-retry:0.1')))
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1)
    const sentRow = service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
      .find((row) => row.metadata?.kind === 'scheduler_wake_sent' && row.metadata?.taskId === task.id && row.metadata?.reason === 'idle_tick')
    assert.ok(sentRow)
  } finally {
    await db.close()
  }
})
