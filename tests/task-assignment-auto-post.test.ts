import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'
import { metadataView } from './support/task-metadata.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

// Scheduler alerts and lead wakes are fire-and-forget side effects of a status transition; a fixed
// sleep was long enough alone and too short under full-suite load. Poll with a bound instead.
async function waitFor(predicate: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function waitForLeadAlert(service: MemoryService, wsId: string, marker: string) {
  const find = () => service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    .find((row) => typeof row.message === 'string' && row.message.includes(marker))
  await waitFor(() => Boolean(find()))
  return find()
}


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

type TmuxRunner = (args: ReadonlyArray<string>) => { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }

function assertSingleWakePaste(calls: string[][], target: string): void {
  const setBufferIndex = calls.findIndex((call) => call[0] === 'set-buffer')
  assert.ok(setBufferIndex >= 0, 'expected a set-buffer wake delivery')
  assert.ok(calls.slice(0, setBufferIndex).some((call) => call[0] === 'capture-pane' && call.includes(target)), 'expected pending-input capture before delivery')
  const setBuffer = calls[setBufferIndex]
  assert.equal(setBuffer[1], '-b')
  const bufferName = setBuffer[2]
  assert.equal(setBuffer[3], '--')
  assert.equal(setBuffer[4], AUTOMATED_WAKE_PROMPT)
  assert.notEqual(setBuffer[4], 'c')
  // Delivery is verified against the pane, so capture-pane probes sit between the delivery
  // calls, and a Claude wake also reads the pane mode before paste and before Enter (4965d4c5).
  // Assert the delivery sequence itself rather than its absolute offsets.
  const delivery = calls.slice(setBufferIndex + 1).filter((call) => call[0] !== 'capture-pane' &&
    !(call[0] === 'display-message' && call.includes('#{pane_in_mode}')))
  assert.deepEqual(delivery[0], ['paste-buffer', '-p', '-b', bufferName, '-t', target])
  assert.deepEqual(delivery[1], ['delete-buffer', '-b', bufferName])
  assert.deepEqual(delivery[2], ['send-keys', '-t', target, 'C-m'])
  const enterIndex = calls.findIndex((call, index) => index > setBufferIndex && call[0] === 'send-keys')
  assert.ok(calls.slice(setBufferIndex + 1, enterIndex).some((call) => call[0] === 'capture-pane' && call.includes(target)), 'expected insertion capture before Enter')
  assert.deepEqual(calls[enterIndex + 1], ['capture-pane', '-t', target, '-p', '-J', '-e'])
}

function assertWakePasteAt(calls: string[][], offset: number, target: string): void {
  const setBufferOffset = calls.slice(offset).findIndex((call) => call[0] === 'set-buffer')
  assert.ok(setBufferOffset >= 0, `expected a wake paste at or after offset ${offset}`)
  assertSingleWakePaste(calls.slice(offset), target)
}

function clearPendingWakeDedupe(service: MemoryService): void {
  const internals = service as any
  internals.pendingAcks?.clear?.()
  internals.pendingWakeTargets?.clear?.()
  internals.pendingWakeContexts?.clear?.()
  internals.pendingFallbackWakes?.clear?.()
}

const providers = new WeakMap<MemoryService, ReturnType<typeof providerProcessFixture>>()

function declarePane(service: MemoryService, pane: Parameters<ReturnType<typeof providerProcessFixture>['declare']>[0]) {
  providers.get(service)!.declare(pane)
}

async function newService(opts: {
  tmuxRunner?: TmuxRunner
  schedulerDisabled?: boolean
  wakeLeadDebounceMs?: number
  wakeAckTimeoutMs?: number
  wakeAssignedNotClaimedTimeoutMs?: number
  runtimeLogger?: {
    debug: (...args: any[]) => void
    info: (...args: any[]) => void
    warn: (...args: any[]) => void
    error: (...args: any[]) => void
  }
} = {}) {
  const db = await createTestMemoryDb()
  const configuredRunner = opts.tmuxRunner
  const provider = providerProcessFixture()
  // Undeclared panes default to Claude, as this fixture's pane_current_command fallback does.
  const capturePane = createPaneCaptureStub({ claudeTargets: target => (provider.familyOf(target) ?? 'claude') === 'claude' })
  const tmuxRunner = configuredRunner
    ? ((args: ReadonlyArray<string>) => {
      const result = provider.merge(args, configuredRunner(args))
      if (result.status === 0 && !result.stdout.trim() && args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { ...result, stdout: 'claude\n' }
      }
      // Wake delivery is verified against the pane, so an empty capture would refuse every
      // send. Emulate a live pane unless the suite's own runner answered.
      if (result.status === 0 && !result.stdout) return capturePane(args) ?? result
      return result
    })
    : undefined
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
    ...opts,
    tmuxRunner
  })
  providers.set(service, provider)
  return { db, service }
}


// Parents must exist: task creation refuses a missing membership parent (scope_mismatch). A released,
// execution-ready summary keeps these children dispatchable exactly as the wake cases intend.
function createReleasedSummary(service: MemoryService, listId: string, wsId: string, id: string) {
  service.createTask({
    id, listId, title: id, status: 'draft', actorAgent: 'human',
    metadata: { workspaceId: wsId, isSummaryTask: true, summaryTask: true, workflow: 'delivery', phase: 'execution',
      planStatus: 'approved', executionReady: true, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
}
test('task assignment emits an instruction message visible to the assignee in channelAttention', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-assign-1'
    service.upsertWorkspace({ id: wsId, title: 'Assign 1', paths: ['/tmp/ws-assign-1'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })
    const other = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-other', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: other.id, sessionId: 'sess-other' })

    const task = service.createTask({
      listId,
      title: 'Assignment auto-post regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    const targetView = await service.workspaceMyWork(wsId, target.id, 20, { detail: 'full' })
    if (!targetView.ok) {
      console.log('FAIL targetView:', JSON.stringify(targetView, null, 2))
    }
    assert.equal(targetView.ok, true)
    const targetAssignmentRow = targetView.channelAttention.find((row) =>
      row.topic === `workspace/${wsId}/instructions` && typeof row.message === 'string' && row.message.includes('ASSIGNMENT')
    )
    assert.ok(targetAssignmentRow, 'assignee should see the assignment instruction in channelAttention')
    assert.equal(targetAssignmentRow?.eventType, 'instruction')

    const audience = (targetAssignmentRow?.metadata as Record<string, unknown> | undefined)?.audience as Array<Record<string, unknown>> | undefined
    assert.ok(Array.isArray(audience), 'assignment metadata must include audience array')
    const directMention = audience?.find((entry) => entry.type === 'agent' && entry.agentId === target.id)
    assert.ok(directMention, 'audience must include a direct agent mention for the assignee')
    const roleMention = audience?.find((entry) => entry.type === 'role' && entry.role === 'dev')
    assert.ok(roleMention, 'audience must include role mention for required roles')

    const otherView = await service.workspaceMyWork(wsId, other.id, 20, { detail: 'full' })
    assert.equal(otherView.ok, true)
    if (!otherView.ok) throw new Error((otherView as any).message || 'workspace_my_work not ok')
    const otherAssignmentRow = otherView.channelAttention.find((row) =>
      row.topic === `workspace/${wsId}/instructions` && typeof row.message === 'string' && row.message.includes('ASSIGNMENT')
    )
    assert.ok(otherAssignmentRow, 'role-matched peer still sees the instruction via role audience (lower priority)')
  } finally {
    await db.close()
  }
})

test('non-assignment task edits do not duplicate assignment instructions', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-assign-2'
    service.upsertWorkspace({ id: wsId, title: 'Assign 2', paths: ['/tmp/ws-assign-2'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })

    const task = service.createTask({
      listId,
      title: 'No-duplicate assignment regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({
      id: task.id,
      actorAgent: 'human',
      description: 'second edit, no reassignment'
    })
    service.updateTask({
      id: task.id,
      actorAgent: 'human',
      priority: 4
    })

    const targetView = await service.workspaceMyWork(wsId, target.id, 50, { detail: 'full' })
    assert.equal(targetView.ok, true)
    if (!targetView.ok) throw new Error((targetView as any).message || 'workspace_my_work not ok')
    const assignmentRows = targetView.channelAttention.filter((row) =>
      row.topic === `workspace/${wsId}/instructions` &&
      typeof row.message === 'string' &&
      row.message.includes('ASSIGNMENT') &&
      row.message.includes(task.id)
    )
    assert.equal(assignmentRows.length, 1, 'expected exactly one assignment instruction for the task')
  } finally {
    await db.close()
  }
})

test('reassignment to a new agent emits a fresh instruction targeted at the new assignee', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-assign-3'
    service.upsertWorkspace({ id: wsId, title: 'Assign 3', paths: ['/tmp/ws-assign-3'] })
    const listId = `work::workspace-${wsId}`

    const first = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-first', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: first.id, sessionId: 'sess-first' })
    const second = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-second', metadata: { nonTerminal: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: second.id, sessionId: 'sess-second' })

    const task = service.createTask({
      listId,
      title: 'Reassignment regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: first.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    service.updateTask({
      id: task.id,
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: second.id
      }
    })

    const secondView = await service.workspaceMyWork(wsId, second.id, 50, { detail: 'full' })
    assert.equal(secondView.ok, true)
    if (!secondView.ok) throw new Error((secondView as any).message || 'workspace_my_work not ok')
    const secondRows = secondView.channelAttention.filter((row) =>
      row.topic === `workspace/${wsId}/instructions` &&
      typeof row.message === 'string' &&
      row.message.includes('ASSIGNMENT') &&
      row.message.includes(second.id) &&
      row.message.includes(task.id)
    )
    assert.ok(secondRows.length >= 1, 'new assignee should see the reassignment instruction')
  } finally {
    await db.close()
  }
})

test('direct assignment on task create wakes a bound tmux agent with c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-assign-wake-create'
    service.upsertWorkspace({ id: wsId, title: 'Assign wake create', paths: ['/tmp/ws-assign-wake-create'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-test', window: 1, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-test',
      primaryWindowIndex: 1,
      primaryPaneId: '%900002'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })

    const task = service.createTask({
      listId,
      title: 'Wake on create regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assertSingleWakePaste(calls, 'tns-codorq-test:1.2')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    const sentEvidence = schedulerRows.find((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent: "Wake on create regression"') &&
      row.message.includes(target.displayName || target.id) &&
      row.message.includes('target tns-codorq-test:1.2') &&
      row.message.includes('pane tns-codorq-test:1.2')
    )
    assert.ok(sentEvidence, 'direct wake should record task-title/displayName-first scheduler evidence')
  } finally {
    await db.close()
  }
})

test('direct assignment scheduler wake refuses a shell prompt left after agent exit', async () => {
  const calls: string[][] = []
  const shellCapture = [
    'SessionEnd hook failed: Hook cancelled',
    'dev@host codorq % codorq-wake:auto',
    'zsh: command not found: codorq-wake:auto',
    'dev@host codorq % '
  ].join('\n')
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'zsh\n', stderr: '' }
      }
      if (args[0] === 'capture-pane') return { status: 0, stdout: shellCapture, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-assign-wake-shell-after-exit'
    service.upsertWorkspace({ id: wsId, title: 'Assign wake shell after exit', paths: ['/tmp/ws-assign-wake-shell-after-exit'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-shell-exit', window: 1, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-shell-exit',
      primaryWindowIndex: 1,
      primaryPaneId: '%900002'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-shell-exit',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })

    service.createTask({
      listId,
      title: 'Scheduler shell prompt refusal regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'scheduler wake must not inject into a plain shell after agent exit')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake skipped: "Scheduler shell prompt refusal regression"') &&
      row.message.includes(target.displayName || target.id) &&
      row.message.includes('target_shell_prompt_no_agent_cli')
    ), 'scheduler skip should be operator-visible with the shell-pane refusal reason')
  } finally {
    await db.close()
  }
})

test('repeated wake requests to the same target are deduped within the debounce window', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-wake-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Wake dedupe', paths: ['/tmp/ws-wake-dedupe'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    declarePane(service, { id: '%900000', session: 'tns-codorq-dedupe', window: 1, index: 0, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-dedupe',
      primaryWindowIndex: 1,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-dedupe',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 0
    })

    const task = service.createTask({
      listId,
      title: 'Wake dedupe regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    await (service as any).maybeWakeAssignedAgentAsync({
      workspaceId: wsId,
      taskId: task.id,
      title: task.title,
      assignedAgentId: target.id,
      reason: 'task_updated'
    })

    assertSingleWakePaste(calls, 'tns-codorq-dedupe:1.0')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake deduped: "Wake dedupe regression"') &&
      row.message.includes(target.displayName || target.id) &&
      row.message.includes('target tns-codorq-dedupe:1.0') &&
      row.message.includes('pane tns-codorq-dedupe:1.0')
    ), 'dedupe should be operator-visible with target and pane id')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt delivers to bound agent with no actionable work', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-checkin-noop'
    service.upsertWorkspace({ id: wsId, title: 'Check-in noop', paths: ['/tmp/ws-checkin-noop'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-noop', window: 0, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900002' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-noop',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, agent.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, agent.id)

    const plain = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c'
    })

    assert.deepEqual(plain.refused, [])
    assert.deepEqual(plain.sent, [agent.id])
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'explicit workspace_agent_prompt should inject even without actionable work')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt reports no terminal control while workspace_my_work stays dispatchable', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-non-terminal-prompt-contract'
    service.upsertWorkspace({ id: wsId, title: 'Non Terminal Prompt Contract', paths: ['/tmp/ws-non-terminal-prompt-contract'] })
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['dev'],
      metadata: { terminalMode: 'none' }
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'non-terminal-session'
    })
    const task = service.createTask({
      listId: `work::workspace-${wsId}`,
      title: 'Non terminal assigned work remains visible',
      status: 'ready',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Agent can see MCP work without terminal control.'],
        testPlan: ['workspace_my_work succeeds and workspace_agent_prompt refuses terminal delivery clearly.']
      }
    })

    const work = await service.workspaceMyWork(wsId, agent.id)
    assert.equal(work.ok, true)
    assert.equal(work.assignedToMe.some((entry) => entry.id === task.id), true)

    const prompt = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c',
      dryRun: true
    })

    assert.deepEqual(prompt.sent, [])
    assert.equal(prompt.refused.length, 1)
    assert.equal(prompt.refused[0].reason, 'no-terminal-control (non-terminal agent mode)')
    assert.equal(calls.length, 0, 'non-terminal prompt must not attempt tmux fallback scanning')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt refuses a visibly busy bound pane without injecting', async () => {
  const calls: string[][] = []
  const busyCapture = [
    '• Working',
    '',
    '› Run /review on my current changes',
    '',
    '  gpt-5.5 high · ~/code/codorq',
    ''
  ].join('\n')
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'capture-pane') return { status: 0, stdout: busyCapture, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-checkin-busy-pane'
    service.upsertWorkspace({ id: wsId, title: 'Check-in busy pane', paths: ['/tmp/ws-checkin-busy-pane'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-busy', window: 1, index: 2, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900002' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-busy',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, agent.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, agent.id)

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c'
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    assert.equal(result.refused[0].agentId, agent.id)
    assert.equal(result.refused[0].reason, 'target_busy_agent_work_visible')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'busy panes must not be modified by workspace_agent_prompt')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt refuses a bound pane after agent exit leaves a shell prompt', async () => {
  const calls: string[][] = []
  const shellCapture = [
    'SessionEnd hook failed: Hook cancelled',
    'dev@host codorq % codorq-wake:auto',
    'zsh: command not found: codorq-wake:auto',
    'dev@host codorq % '
  ].join('\n')
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'zsh\n', stderr: '' }
      }
      if (args[0] === 'capture-pane') return { status: 0, stdout: shellCapture, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-checkin-shell-after-exit'
    service.upsertWorkspace({ id: wsId, title: 'Check-in shell after exit', paths: ['/tmp/ws-checkin-shell-after-exit'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-shell-exit', window: 0, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900002' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-shell-exit',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'codorq-wake:auto'
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    assert.equal(result.refused[0].agentId, agent.id)
    assert.equal(result.refused[0].reason, 'target_shell_prompt_no_agent_cli')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'wake text must not be injected into a plain shell after agent exit')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt delivers to an idle bound pane even when heartbeat is fresh', async () => {
  const calls: string[][] = []
  // Runtime-marked delivery requires positive Codex turn evidence after Enter.
  const capturePane = createPaneCaptureStub({ codexTurnEvidence: true })
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'codex\n', stderr: '' }
      }
      return capturePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-checkin-fresh-heartbeat'
    service.upsertWorkspace({ id: wsId, title: 'Check-in fresh heartbeat', paths: ['/tmp/ws-checkin-fresh-heartbeat'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-fresh-heartbeat', window: 0, index: 2, family: 'codex' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900002' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-fresh-heartbeat',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c'
    })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [agent.id])
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'fresh heartbeat alone must not block explicit workspace_agent_prompt')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt refuses a stale terminal binding without current channel-state', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-checkin-no-channel-state'
    service.upsertWorkspace({ id: wsId, title: 'Check-in no channel-state', paths: ['/tmp/ws-checkin-no-channel-state'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-no-channel-state',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5
    })
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, agent.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, agent.id)

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c'
    })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused.length, 1)
    assert.equal(result.refused[0].agentId, agent.id)
    assert.match(result.refused[0].reason, /not dispatchable: no_current_channel_state/)
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'stale binding must not receive an explicit prompt')
  } finally {
    await db.close()
  }
})

test('explicit workspace_agent_prompt uses verified tmux delivery and retries Enter when prompt remains pending', async () => {
  const calls: string[][] = []
  let verifyCount = 0
  let pastedInput = ''
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_width}')) {
        return { status: 0, stdout: '120\n', stderr: '' }
      }
      if (args[0] === 'set-buffer') pastedInput = args[args.length - 1]
      if (args[0] === 'capture-pane') {
        if (!args.includes('-J') || !args.includes('-e')) return { status: 0, stdout: '$ \n', stderr: '' }
        verifyCount += 1
        // Reads 1 and 2 are the insertion check and the first Enter; the prompt clears only after
        // the Enter retry.
        return { status: 0, stdout: verifyCount <= 2 ? `$ ${pastedInput.split('\n')[0]}\n` : '$ \n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-checkin-verified'
    service.upsertWorkspace({ id: wsId, title: 'Check-in verified', paths: ['/tmp/ws-checkin-verified'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-verified', window: 0, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev', primaryPaneId: '%900002' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-verified',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    const past = new Date(Date.now() - 20_000).toISOString()
    db.raw().prepare(`UPDATE sessions SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ?`).run(past, past, agent.id)
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(past, agent.id)

    // A routine check-in to Claude goes through the strict composer gate, which sends exactly one
    // Enter (4965d4c5). The generic Enter retry still serves directed prompts with real content.
    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'Re-run the focused suite and report the result.'
    })

    assert.deepEqual(result.refused, [])
    assert.deepEqual(result.sent, [agent.id])
    assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('C-m')).length, 1)
    assert.equal(calls.filter((call) => call[0] === 'send-keys' && call.includes('Enter')).length, 1)
    assert.equal(calls.filter((call) => call[0] === 'capture-pane' && call.includes('-J') && call.includes('-e')).length, 3)
    const promptEvidence = service.listChannelHistory('sess-dev', 50)
    const promptMessage = promptEvidence.find((row) =>
      row.metadata?.kind === 'control_plane_prompt' &&
      row.metadata?.agentId === agent.id
    )
    assert.ok(promptMessage, 'explicit workspace_agent_prompt records control-plane prompt metadata')
    assert.deepEqual(metadataView(promptMessage).delivery?.attempts, [
      { action: 'paste', key: 'paste', pendingAfter: false },
      { action: 'initial_enter', key: 'C-m', pendingAfter: true },
      { action: 'enter_retry', key: 'Enter', pendingAfter: false }
    ])
  } finally {
    await db.close()
  }
})

test('missing terminal binding fallback sends identity probe when exactly one unbound pane exists', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-missing-binding-fallback'
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: [
            `%900099\ttns-codorq\t1\t2\tunbound · run c / report identity\t${workspacePath}`,
            '%900088\tother\t0\t0\tunrelated\t/tmp/other'
          ].join('\n'),
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-missing-binding-fallback'
    service.upsertWorkspace({ id: wsId, title: 'Missing binding fallback', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev' })
    service.createTask({
      listId,
      title: 'Missing binding fallback task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    const result = await service.sendCheckInPromptAsync({
      workspaceId: wsId,
      agentIds: [agent.id],
      prompt: 'c'
    })

    assert.deepEqual(result.refused, [])
    assert.equal(result.sent.length, 1)
    assert.equal(result.sent[0], agent.id)
    assert.ok(calls.some((call) => call[0] === 'list-panes' && call.includes('-a')), 'fallback should scan tmux panes')
    assert.ok(calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.2')), 'fallback must inject into the single workspace-scoped unbound pane')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer' && call.includes('%900088')), false, 'fallback must not touch unrelated workspace panes')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('missing_binding_fallback_rebind')
    ), 'fallback should record successful rebind evidence')
  } finally {
    await db.close()
  }
})

test('missing terminal binding rebinds and wakes a pane whose title matches the agent identity', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-missing-binding-rebind'
  let agentDisplayName = ''
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: [
            `%70\ttns-codorq\t1\t3\t${agentDisplayName} dev opus · idle\t${workspacePath}`,
            '%900088\tother\t0\t0\tunrelated\t/tmp/other'
          ].join('\n'),
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-missing-binding-rebind'
    service.upsertWorkspace({ id: wsId, title: 'Missing binding rebind', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-rebind' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-rebind' })
    agentDisplayName = agent.displayName

    service.createTask({
      listId,
      title: 'Rebind fallback task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    assert.equal(await service.getTerminalBinding(agent.id, wsId), null, 'precondition: no binding row exists')

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c' })

    assert.deepEqual(result.refused, [], 'no refusals expected on safe single-pane match')
    assert.deepEqual(result.sent, [agent.id], 'agent should be woken after rebind')

    const rebound = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(rebound, 'a live binding should now exist for the agent')
    assert.equal(rebound?.status, 'live')
    assert.equal(rebound?.tmuxPaneIndex, 3, 'binding should point at the matched pane')

    assert.ok(calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.3')), 'wake must be injected into the matched pane')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer' && call.includes('%900088')), false, 'must not touch unrelated workspace panes')
  } finally {
    await db.close()
  }
})

test('missing terminal binding rebinds a title-matched pane even when a stale foreign binding owns the target', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-title-matched-stale-owner'
  let agentDisplayName = ''
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: `%526\ttns-codorq\t1\t4\t${agentDisplayName} DQ · idle\t${workspacePath}`,
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-title-matched-stale-owner'
    service.upsertWorkspace({ id: wsId, title: 'Title matched stale owner', paths: [workspacePath] })
    const target = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev', 'qa'],
      sessionId: 'sess-target'
    })
    agentDisplayName = target.displayName
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })

    const staleOwner = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'sess-stale-owner',
      metadata: { displayName: 'cl-stale-owner' }
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: staleOwner.id,
      sessionId: 'sess-stale-owner',
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 4,
      paneTitle: 'cl-stale-owner dev'
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(staleOwner.id)

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [target.id], prompt: 'c' })

    assert.deepEqual(result.refused, [], 'live title identity should override stale DB pane ownership')
    assert.deepEqual(result.sent, [target.id])
    assert.ok(calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.4')))

    const rebound = await service.getTerminalBinding(target.id, wsId)
    assert.ok(rebound)
    assert.equal(rebound?.agentId, target.id)
    assert.equal(rebound?.tmuxPaneIndex, 4)
    const staleRow = db.raw().prepare('SELECT status, replaced_by_agent_id FROM terminal_bindings WHERE agent_id = ?')
      .get(staleOwner.id) as any
    assert.equal(staleRow.status, 'replaced')
    assert.equal(staleRow.replaced_by_agent_id, target.id)
  } finally {
    await db.close()
  }
})

test('missing terminal binding refuses ambiguous duplicate-displayName panes without injecting', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-missing-binding-ambiguous'
  let agentDisplayName = ''
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: [
            `%10\ttns-codorq\t1\t1\t${agentDisplayName} dev opus · idle\t${workspacePath}`,
            `%11\ttns-codorq\t1\t2\t${agentDisplayName} dev opus · idle\t${workspacePath}`
          ].join('\n'),
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-missing-binding-ambiguous'
    service.upsertWorkspace({ id: wsId, title: 'Missing binding ambiguous', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-amb' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-amb' })
    agentDisplayName = agent.displayName

    service.createTask({
      listId,
      title: 'Ambiguous fallback task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    const result = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c' })

    assert.deepEqual(result.sent, [])
    assert.equal(result.refused[0]?.reason, 'ambiguous_pane_candidates', 'duplicate-displayName panes must refuse instead of guessing')
    assert.equal(await service.getTerminalBinding(agent.id, wsId), null, 'no binding should be created on ambiguity')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'ambiguous candidates must not be injected')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' && row.message.includes('ambiguous pane candidates')
    ), 'ambiguity should be recorded as operator-visible evidence')
  } finally {
    await db.close()
  }
})

test('direct assignment change wakes a bound tmux agent with c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-assign-wake-update'
    service.upsertWorkspace({ id: wsId, title: 'Assign wake update', paths: ['/tmp/ws-assign-wake-update'] })
    const listId = `work::workspace-${wsId}`

    const first = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-first' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: first.id, sessionId: 'sess-first' })
    const second = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-second' })
    declarePane(service, { id: '%900004', session: 'tns-codorq-test', window: 0, index: 4, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: second.id,
      sessionId: 'sess-second',
      tmuxSessionName: 'tns-codorq-test',
      primaryWindowIndex: 0,
      primaryPaneId: '%900004'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: second.id,
      sessionId: 'sess-second',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 4
    })

    const task = service.createTask({
      listId,
      title: 'Wake on update regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: first.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    calls.length = 0

    service.updateTask({
      id: task.id,
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: second.id
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assertSingleWakePaste(calls, 'tns-codorq-test:0.4')
  } finally {
    await db.close()
  }
})

test('transport-dead binding with a dead pane does not receive wake c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message') return { status: 1, stdout: '', stderr: 'pane not found' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-assign-wake-dead'
    service.upsertWorkspace({ id: wsId, title: 'Assign wake dead', paths: ['/tmp/ws-assign-wake-dead'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 1
    })
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'transport_dead', last_heartbeat_at = ? WHERE agent_id = ? AND workspace_id = ?`)
      .run(new Date(Date.now() - 10 * 60 * 1000).toISOString(), target.id, wsId)

    service.createTask({
      listId,
      title: 'No wake for dead binding',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false)
  } finally {
    await db.close()
  }
})

test('transport-dead binding without refreshed channel-state is not woken from the stale binding alone (strict AC2)', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message') return { status: 0, stdout: '0\n', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-assign-wake-transport-dead-live'
    service.upsertWorkspace({ id: wsId, title: 'Assign wake live transport dead', paths: ['/tmp/ws-assign-wake-transport-dead-live'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'transport_dead', last_heartbeat_at = ? WHERE agent_id = ? AND workspace_id = ?`)
      .run(new Date(Date.now() - 10 * 60 * 1000).toISOString(), target.id, wsId)

    service.createTask({
      listId,
      title: 'Wake live transport-dead binding',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    // Strict AC2: a transport_dead binding with no current channel-state is a ghost and
    // must not be woken from the stale binding alone. Legitimate recovery is the explicit
    // rehydration path's job (it refreshes a live binding/channel-state first).
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'no automated wake into a stale transport-dead binding without refreshed evidence')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    // The refusal now comes from the reachability gate rather than the ghost gate: a persisted
    // transport_dead fails closed before the dispatch diagnostics run, because a surviving pane is
    // not evidence the reaped process came back (task 26b77f27, finding 15d42173). Either reason is
    // an explicit, operator-readable refusal, which is what this assertion is for.
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      (row.message.includes('not dispatchable') || row.message.includes('stale_binding'))
    ), 'the ghost wake is recorded as an explicit unreachable/non-dispatchable skip')
  } finally {
    await db.close()
  }
})

test('unassigned ready_for_review task wakes an independent bound reviewer with c', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-role-ready-wake'
    service.upsertWorkspace({ id: wsId, title: 'Role ready wake', paths: ['/tmp/ws-role-ready-wake'] })
    const listId = `work::workspace-${wsId}`

    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], sessionId: 'sess-reviewer' })
    // Supply current runtime pane evidence; a saved binding alone is not dispatchable.
    declarePane(service, { id: '%900003', session: 'tns-codorq-test', window: 2, index: 3, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: reviewer.id,
      sessionId: 'sess-reviewer',
      tmuxSessionName: 'tns-codorq-test',
      primaryWindowIndex: 2,
      primaryPaneId: '%900003'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: reviewer.id,
      sessionId: 'sess-reviewer',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 2,
      tmuxPaneIndex: 3
    })

    const devAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: devAgent.id, sessionId: 'sess-dev' })

    const task = service.createTask({
      listId,
      title: 'Review wake regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        requiredRoles: ['dev'],
        executionReady: true
      }
    })

    // The reviewer must not author the implementation: the work-aware wake gate
    // correctly refuses self-review even when the reviewer has a live bound pane.
    service.updateTask({
      id: task.id,
      status: 'in_progress',
      actorAgentId: devAgent.id
    })
    const reviewTask = service.updateTask({
      id: task.id,
      status: 'ready_for_review',
      actorAgentId: devAgent.id
    })

    assert.equal(reviewTask?.metadata?.lastImplementerAgentId, devAgent.id)
    assert.equal(reviewTask?.metadata?.assignedAgentId, undefined, 'review handoff starts unassigned')

    await waitFor(() => calls.some((call) => call[0] === 'send-keys'))
    assertSingleWakePaste(calls, 'tns-codorq-test:2.3')
    assert.equal(calls.filter((call) => call[0] === 'set-buffer').length, 1, 'only the selected reviewer is woken')
    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, reviewer.id, 'dispatch persists the independent reviewer before waking')
  } finally {
    await db.close()
  }
})

test('ready_for_qa task does not wake a stale terminal-bound qa agent without current channel-state (strict AC2)', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-stale-qa-wake'
    service.upsertWorkspace({ id: wsId, title: 'Stale QA wake', paths: ['/tmp/ws-stale-qa-wake'] })
    const listId = `work::workspace-${wsId}`

    const qa = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], sessionId: 'sess-qa-stale' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qa.id, sessionId: 'sess-qa-stale' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: qa.id,
      sessionId: 'sess-qa-stale',
      tmuxSessionName: 'tns-codorq-stale-qa',
      tmuxWindowIndex: 2,
      tmuxPaneIndex: 4
    })
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired', updated_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 10 * 60 * 1000).toISOString(), qa.id)
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'stale', last_heartbeat_at = NULL, updated_at = ? WHERE agent_id = ? AND workspace_id = ?`)
      .run(new Date().toISOString(), qa.id, wsId)

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })

    const task = service.createTask({
      listId,
      title: 'Stale QA wake regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    await new Promise((resolve) => setTimeout(resolve, 0))
    // Strict AC2: stale binding + expired identity + no channel-state => ghost => not woken.
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0, 'a stale-bound qa agent with no current channel-state is not woken')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    const sent = schedulerRows.filter((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent') &&
      row.message.includes('Stale QA wake regression')
    )
    assert.equal(sent.length, 0, 'no scheduler wake is sent to the ghost qa binding')
  } finally {
    await db.close()
  }
})

test('unassigned stage task without suitable bound agent alerts an actively working lead', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } },
    wakeLeadDebounceMs: 20
  })
  try {
    const wsId = 'ws-role-ready-alert'
    service.upsertWorkspace({ id: wsId, title: 'Role ready alert', paths: ['/tmp/ws-role-ready-alert'] })
    const listId = `work::workspace-${wsId}`

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-lead', window: 1, index: 2, family: 'claude' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-lead',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })
    await service.touchLivenessAsync('sess-lead', undefined, true)

    const humanDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const humanReviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })

    const task = service.createTask({
      listId,
      title: 'QA wake alert regression',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        requiredRoles: ['dev']
      }
    })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: humanDev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: humanDev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: humanReviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: humanReviewer.id })

    const alert = await waitForLeadAlert(service, wsId, 'no suitable bound agent')
    assert.ok(alert, 'expected lead attention when no suitable bound agent exists')
    // The pane wake is a second, later side effect of the same event; wait for it too.
    await waitFor(() => calls.some((call) => call.includes('tns-codorq-lead:1.2')))
    const leadWakeOffset = calls.findIndex((call) => call.includes('tns-codorq-lead:1.2'))
    assert.notEqual(leadWakeOffset, -1, 'stalled stage backlog should retain attention for the actively working lead')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(
      schedulerRows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention') &&
        row.message.includes('reason lead_event')
      ),
      'lead stall wake outcome should be recorded'
    )
  } finally {
    await db.close()
  }
})

test('disabled scheduler suppresses all wake signals', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    schedulerDisabled: true,
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-scheduler-disabled'
    service.upsertWorkspace({ id: wsId, title: 'Scheduler disabled', paths: ['/tmp/ws-scheduler-disabled'] })
    const listId = `work::workspace-${wsId}`

    const target = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-target' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: target.id, sessionId: 'sess-target' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: target.id,
      sessionId: 'sess-target',
      tmuxSessionName: 'tns-codorq-test',
      tmuxWindowIndex: 3,
      tmuxPaneIndex: 0
    })

    service.createTask({
      listId,
      title: 'No wake when disabled',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: target.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(calls.length, 0, 'no tmux calls when scheduler is disabled')
  } finally {
    await db.close()
  }
})

test('done task promotes blocked dependent to ready', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-dep-promote'
    service.upsertWorkspace({ id: wsId, title: 'Dep promote', paths: ['/tmp/ws-dep-promote'] })
    const listId = `work::workspace-${wsId}`

    const blocker = service.createTask({
      listId,
      title: 'Blocker task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const dependent = service.createTask({
      listId,
      title: 'Dependent task',
      status: 'draft',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], executionReady: true }
    })
    service.addTaskDependency({ taskId: dependent.id, dependsOnTaskId: blocker.id })
    db.raw().prepare(`UPDATE tasks SET status = 'blocked' WHERE id = ?`).run(dependent.id)

    db.raw().prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(blocker.id)
    const completedBlocker = await service.getTaskByIdAsync(blocker.id)
    await (service as any).maybePromoteUnblockedTasksAsync(completedBlocker)

    await new Promise((resolve) => setTimeout(resolve, 50))
    const promoted = await service.getTaskByIdAsync(dependent.id)
    assert.equal(promoted?.status, 'ready', 'dependent should be promoted to ready when blocker is done')
  } finally {
    await db.close()
  }
})

test('changes_required lead event records attention without waking an idle lead pane', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } },
    wakeLeadDebounceMs: 20
  })
  try {
    const wsId = 'ws-lead-wake'
    service.upsertWorkspace({ id: wsId, title: 'Lead wake', paths: ['/tmp/ws-lead-wake'] })
    const listId = `work::workspace-${wsId}`

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })

    const devAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    const devPane = { id: '%920003', session: 'tns-codorq-dev', window: 0, index: 0, family: 'claude' }
    providers.get(service)?.declare(devPane)
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: devPane.session,
      primaryWindowIndex: devPane.window,
      primaryPaneId: devPane.id
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: devAgent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: devPane.session,
      tmuxWindowIndex: devPane.window,
      tmuxPaneIndex: devPane.index,
      tmuxPaneId: devPane.id
    })
    await service.touchLivenessAsync('sess-dev', undefined, true)
    const reviewerAgent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], sessionId: 'sess-reviewer' })

    const task = service.createTask({
      listId,
      title: 'Lead wake task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: devAgent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    calls.length = 0

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devAgent.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: devAgent.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerAgent.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewerAgent.id })

    // Wait for the scheduler's recorded decision, then assert the pane was left alone.
    const skippedRecorded = () => service.listChannelHistory(`workspace/${wsId}/scheduler`, 20).some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake skipped') &&
      row.message.includes('no actionable work')
    )
    await waitFor(skippedRecorded)
    const leadWakes = calls.filter((c) => c.includes('tns-codorq-lead:0.0'))
    assert.equal(leadWakes.length, 0, 'changes_required attention should not wake an idle lead pane with no concrete lead work')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(
      schedulerRows.some((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake skipped') &&
        row.message.includes('no actionable work')
      ),
      'suppressed lead-event wake should be recorded'
    )
  } finally {
    await db.close()
  }
})

test('multiple rapid stalled lead events are coalesced into one lead wake', async () => {
  const calls: string[][] = []
  // Every agent here runs Claude Code, so the panes render its composer (4965d4c5).
  const capturePane = createPaneCaptureStub({ claudeTargets: true })
  const captures: Array<{ target: string; text: string }> = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      const result = capturePane(args)
      if (args[0] === 'capture-pane' && result) captures.push({ target: args[args.indexOf('-t') + 1], text: result.stdout })
      return result ?? { status: 0, stdout: '', stderr: '' }
    },
    wakeLeadDebounceMs: 50
  } as any)
  try {
    const wsId = 'ws-lead-debounce'
    service.upsertWorkspace({ id: wsId, title: 'Lead debounce', paths: ['/tmp/ws-lead-debounce'] })
    const listId = `work::workspace-${wsId}`

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-debounce',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['reviewer'], sessionId: 'sess-reviewer' })

    const task1 = service.createTask({
      listId, title: 'T1', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const task2 = service.createTask({
      listId, title: 'T2', status: 'ready', actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: dev.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    calls.length = 0

    service.updateTask({ id: task1.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task2.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task1.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task2.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task1.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task2.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task1.id, status: 'changes_required', actorAgentId: reviewer.id })
    service.updateTask({ id: task2.id, status: 'changes_required', actorAgentId: reviewer.id })

    const leadCallsBefore = calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-debounce:0.0')).length
    const leadCalls = () => calls.filter((c) => c[0] === 'paste-buffer' && c.includes('tns-codorq-debounce:0.0')).length

    // Wait for the debounced wake to land (bounded), then let two more debounce windows pass so a
    // second, un-coalesced wake would have had every chance to show up before asserting exactly one.
    await waitFor(() => leadCalls() > leadCallsBefore)
    await new Promise((resolve) => setTimeout(resolve, 100))

    const leadCallsAfter = leadCalls()
    assert.equal(leadCallsAfter, leadCallsBefore + 1, 'coalesced stalled lead events should inject one wake')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    const sent = schedulerRows.filter((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent') &&
      row.message.includes('reason lead_event')
    )
    assert.equal(sent.length, 1, 'debounced stalled lead events should produce one sent wake record')
    const target = 'tns-codorq-debounce:0.0'
    assert.equal(calls.filter(c => c[0] === 'send-keys' && c.includes(target) && c.includes('C-m')).length, 1, 'the coalesced prompt is submitted exactly once')
    const buffer = calls.find(c => c[0] === 'set-buffer')
    assert.ok(buffer, 'the wake has actual prompt text')
    assert.ok(captures.some(c => c.target === target && c.text.includes(buffer[buffer.length - 1])), 'capture verifies the actual pasted prompt before Enter')
    assert.ok(captures.some(c => c.target === target && c.text.includes('✻ Working…')), 'capture verifies a submitted turn after Enter')
  } finally {
    await db.close()
  }
})

test('idle wake tick sends c to idle agent with explicitly assigned ready work', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-wake'
    service.upsertWorkspace({ id: wsId, title: 'Idle wake', paths: ['/tmp/ws-idle-wake'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900001', session: 'tns-codorq-idle', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    createReleasedSummary(service, listId, wsId, 'summary-idle-wake')
    const task = service.createTask({
      listId,
      title: 'Idle wake task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        parentTaskId: 'summary-idle-wake',
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assertWakePasteAt(calls, 0, 'tns-codorq-idle:0.1')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    const idleEvidence = schedulerRows.find((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent: "Idle wake task"') &&
      row.message.includes(agent.displayName || agent.id) &&
      row.message.includes('reason idle_tick')
    )
    assert.ok(idleEvidence, 'idle wake should record task title and agent displayName evidence')
    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, agent.id, 'idle wake should dispatch the task to the selected bound agent')
    assert.equal(assigned?.metadata?.dispatchDecision, undefined, 'pre-assigned work does not need a scheduler dispatch decision')
  } finally {
    await db.close()
  }
})

test('idle wake tick probes a single unbound live pane for an agent with assigned work but no binding', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-idle-probe'
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: [
            `%900099\ttns-codorq\t1\t2\tunbound · run c / report identity\t${workspacePath}`,
            '%900088\tother\t0\t0\tunrelated\t/tmp/other'
          ].join('\n'),
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-idle-probe'
    service.upsertWorkspace({ id: wsId, title: 'Idle probe', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-probe' })
    declarePane(service, { id: '%900099', session: 'tns-codorq', window: 1, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-probe',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%900099'
    })
    const materializedProbeBinding = await service.getTerminalBinding(agent.id, wsId)
    if (materializedProbeBinding) {
      await service.deleteTerminalBinding(materializedProbeBinding.id)
    }
    service.createTask({
      listId,
      title: 'Idle probe task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })

    assert.equal(await service.getTerminalBinding(agent.id, wsId), null, 'precondition: agent has no binding')

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assert.ok(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.2')),
      'idle wake should probe the single unbound workspace pane'
    )
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes('%900088')),
      false,
      'idle wake probe must not touch unrelated panes'
    )
    const rebound = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(rebound, 'a live binding should now exist after the identity probe')
  } finally {
    await db.close()
  }
})

test('idle wake tick probes stale agent only when fresh runtime pane evidence exists', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-idle-probe-stale-session'
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: [
            `%900099\ttns-codorq\t1\t2\tunbound · run c / report identity\t${workspacePath}`,
            '%77\ttns-codorq\t1\t3\tlead · cx-codorq-lead\t/tmp/other'
          ].join('\n'),
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-idle-probe-stale-session'
    service.upsertWorkspace({ id: wsId, title: 'Idle stale probe', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-stale-probe' })
    declarePane(service, { id: '%900099', session: 'tns-codorq', window: 1, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-stale-probe',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%900099'
    })
    const materializedStaleProbeBinding = await service.getTerminalBinding(agent.id, wsId)
    if (materializedStaleProbeBinding) {
      await service.deleteTerminalBinding(materializedStaleProbeBinding.id)
    }
    const staleHeartbeat = new Date(Date.now() - 120_000).toISOString()
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(staleHeartbeat, agent.id)
    const task = service.createTask({
      listId,
      title: 'Stale runtime pane probe task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })

    // Task creation now performs its own pane-scan rebind wake; let that
    // settle and undo its binding so the idle-tick fallback path is exercised.
    await new Promise((resolve) => setTimeout(resolve, 150))
    const creationRebind = await service.getTerminalBinding(agent.id, wsId)
    if (creationRebind) {
      await service.deleteTerminalBinding(creationRebind.id)
    }
    assert.equal(await service.getTerminalBinding(agent.id, wsId), null, 'precondition: stale agent has no binding row')

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assert.ok(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.2')),
      'fresh runtime pane evidence should allow one bounded identity probe for an assigned stale agent'
    )
    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq:1.3')),
      false,
      'identity probe must continue excluding likely lead panes'
    )
    const rebound = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(rebound, 'fresh session pane evidence should rebind the probed pane')

    // The runtime session's pane id resolves to a live, process-verified pane, so the tick heals
    // the binding from it before any identity-probe fallback is needed, then wakes through it.
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake heartbeat: "Terminal binding recovery"') &&
      row.message.includes(agent.displayName || agent.id) &&
      row.message.includes('reason terminal_binding_rehydration_live_pane') &&
      row.message.includes('tns-codorq:1.2')
    ), 'scheduler evidence should name the agent, target, and rebind reason')
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake sent: "Stale runtime pane probe task"') &&
      row.message.includes(agent.displayName || agent.id) &&
      row.message.includes('reason idle_tick') &&
      row.message.includes('tns-codorq:1.2')
    ), 'scheduler evidence should name the assigned task woken through the rebound pane')

    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.metadata?.assignedAgentId, agent.id, 'assigned task remains pinned for the revived agent to claim')
  } finally {
    await db.close()
  }
})

test('idle wake tick does not probe an assigned terminal ghost without current pane evidence', async () => {
  const calls: string[][] = []
  const workspacePath = '/tmp/ws-idle-probe-ghost'
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: `%900099\ttns-codorq\t1\t2\tunbound · run c / report identity\t${workspacePath}`,
          stderr: ''
        }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-idle-probe-ghost'
    service.upsertWorkspace({ id: wsId, title: 'Idle probe ghost', paths: [workspacePath] })
    const listId = `work::workspace-${wsId}`

    const ghost = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-ghost' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: ghost.id, sessionId: 'sess-ghost' })
    service.createTask({
      listId,
      title: 'Ghost probe task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: ghost.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assert.equal(
      calls.some((call) => call[0] === 'paste-buffer'),
      false,
      'assigned terminal ghost without channel-state/session pane evidence must not get an unbound probe'
    )
    const report = await service.workspaceIdleReport(wsId)
    assert.equal(
      report.nonDispatchableDiagnostics?.find((diag) => diag.agentId === ghost.id)?.reason,
      undefined
    )
    assert.ok(report.idleAgents.some((a) => a.id === ghost.id), 'fresh non-pane session agent remains dispatchable')
  } finally {
    await db.close()
  }
})

test('idle wake tick does not re-wake assigned work while claim deadline is active', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-wake-assigned-claim'
    service.upsertWorkspace({ id: wsId, title: 'Idle wake assigned claim', paths: ['/tmp/ws-idle-wake-assigned-claim'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev' })
    service.createTask({
      listId,
      title: 'Assigned claim should not spam wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        assignedAgentId: agent.id,
        assignedClaim: {
          agentId: agent.id,
          observedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 120_000).toISOString(),
          retries: 0,
          lastActionAt: null,
          state: 'tracking'
        },
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle-claim',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assert.equal(calls.length, 0, 'idle scan must not re-inject while assigned-claim tracking is within deadline')
  } finally {
    await db.close()
  }
})

test('idle wake tick does not wake unassigned role-ready work without prior dispatch', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-wake-role-ready-only'
    service.upsertWorkspace({ id: wsId, title: 'Idle wake role ready only', paths: ['/tmp/ws-idle-wake-role-ready-only'] })
    const listId = `work::workspace-${wsId}`

    createReleasedSummary(service, listId, wsId, 'summary-idle-role-ready')
    const task = service.createTask({
      listId,
      title: 'Role ready only idle wake task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        parentTaskId: 'summary-idle-role-ready',
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle-role-ready',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    calls.length = 0
    await (service as any).runIdleWakeTick()

    assert.equal(calls.length, 0, 'idle scan must not wake merely because unassigned role-ready work exists')
    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.metadata?.assignedAgentId, undefined, 'role-ready-only work must not be pinned by this no-op idle scan')
    const dispatchDecision = unchanged?.metadata?.dispatchDecision as Record<string, unknown> | undefined
    assert.equal(dispatchDecision?.outcome, 'no_eligible_agent')
    assert.equal(dispatchDecision?.reasonCode, 'no_agents_in_scan')
  } finally {
    await db.close()
  }
})

test('completion-triggered scheduler pass wakes existing ready_for_review backlog', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-stage-review-after-completion'
    service.upsertWorkspace({ id: wsId, title: 'Stage review after completion', paths: ['/tmp/ws-stage-review-after-completion'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const workflowReviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'], metadata: { quotaBlocked: true } })
    const workflowQa = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['qa'] })

    const backlog = service.createTask({
      listId,
      title: 'Review backlog after completion',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: backlog.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'ready_for_review', actorAgentId: dev.id })

    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-reviewer-stage',
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'sess-reviewer-stage' })

    const completed = service.createTask({
      listId,
      title: 'Completing task triggers review sweep',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/completion' } }
    })
    await service.updateTaskAsync({ id: completed.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completed.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completed.id, status: 'review_in_progress', actorAgentId: workflowReviewer.id })
    await service.updateTaskAsync({ id: completed.id, status: 'ready_for_qa', actorAgentId: workflowReviewer.id })
    await service.updateTaskAsync({ id: completed.id, status: 'qa_in_progress', actorAgentId: workflowQa.id })
    await service.addQaResultAsync({ workspaceId: wsId, taskId: completed.id, agentId: workflowQa.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await service.updateTaskAsync({ id: completed.id, status: 'tested', actorAgentId: workflowQa.id })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const assigned = await service.getTaskByIdAsync(backlog.id)
    assert.equal(assigned?.metadata?.assignedAgentId, reviewer.id)
    assert.equal((assigned?.metadata?.routing as any)?.claimMode, 'scheduler_idle_wake')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake attention: "Review backlog after completion"') &&
      row.message.includes(reviewer.displayName || reviewer.id) &&
      row.message.includes('no-terminal-control (non-terminal agent mode)')
    ), 'completion-triggered review sweep should emit durable wake attention for selected reviewer')
  } finally {
    await db.close()
  }
})

test('completion-triggered scheduler pass wakes existing ready_for_qa backlog once', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-stage-qa-after-completion'
    service.upsertWorkspace({ id: wsId, title: 'Stage QA after completion', paths: ['/tmp/ws-stage-qa-after-completion'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })
    const workflowQa = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['qa'], metadata: { quotaBlocked: true } })

    const backlog = service.createTask({
      listId,
      title: 'QA backlog after completion',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: backlog.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    const qa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['qa'],
      sessionId: 'sess-qa-stage',
      metadata: { nonTerminal: true }
    })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: qa.id, sessionId: 'sess-qa-stage' })

    const completeOne = service.createTask({
      listId,
      title: 'Completing task triggers QA sweep',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/completion' } }
    })
    await service.updateTaskAsync({ id: completeOne.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completeOne.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completeOne.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completeOne.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completeOne.id, status: 'qa_in_progress', actorAgentId: workflowQa.id })
    await service.addQaResultAsync({ workspaceId: wsId, taskId: completeOne.id, agentId: workflowQa.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await service.updateTaskAsync({ id: completeOne.id, status: 'tested', actorAgentId: workflowQa.id })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const assigned = await service.getTaskByIdAsync(backlog.id)
    assert.equal(assigned?.metadata?.assignedAgentId, qa.id)
    const firstSchedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(firstSchedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake attention: "QA backlog after completion"') &&
      row.message.includes(qa.displayName || qa.id) &&
      row.message.includes('no-terminal-control (non-terminal agent mode)')
    ), 'completion-triggered QA sweep should emit durable wake attention for selected QA')
    const firstWakeCount = firstSchedulerRows.filter((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake attention: "QA backlog after completion"') &&
      row.message.includes(qa.id)
    ).length

    const completeTwo = service.createTask({
      listId,
      title: 'Second completion should not re-wake assigned QA backlog',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/completion' } }
    })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'qa_in_progress', actorAgentId: workflowQa.id })
    await service.addQaResultAsync({ workspaceId: wsId, taskId: completeTwo.id, agentId: workflowQa.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })
    await service.updateTaskAsync({ id: completeTwo.id, status: 'tested', actorAgentId: workflowQa.id })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 50)
    assert.equal(
      schedulerRows.filter((row) =>
        typeof row.message === 'string' &&
        row.message.includes('Scheduler wake attention: "QA backlog after completion"') &&
        row.message.includes(qa.id)
      ).length,
      firstWakeCount,
      'assigned stage backlog must not be woken repeatedly'
    )
  } finally {
    await db.close()
  }
})

test('completion-triggered stage pass records lead attention when idle agents lack QA role coverage', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } },
    wakeLeadDebounceMs: 5
  })
  try {
    const wsId = 'ws-stage-qa-role-gap-after-completion'
    service.upsertWorkspace({ id: wsId, title: 'Stage QA role gap after completion', paths: ['/tmp/ws-stage-qa-role-gap-after-completion'] })
    const listId = `work::workspace-${wsId}`

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead'], sessionId: 'sess-lead-stage-gap' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead-stage-gap' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead-stage-gap',
      tmuxSessionName: 'tns-codorq-stage-gap-lead',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const idleDev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-idle-dev-stage-gap' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: idleDev.id, sessionId: 'sess-idle-dev-stage-gap' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: idleDev.id,
      sessionId: 'sess-idle-dev-stage-gap',
      tmuxSessionName: 'tns-codorq-stage-gap-dev',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })
    const workflowQa = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['qa'], metadata: { quotaBlocked: true } })

    const backlog = service.createTask({
      listId,
      title: 'QA role gap backlog',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    await service.updateTaskAsync({ id: backlog.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: backlog.id, status: 'ready_for_qa', actorAgentId: reviewer.id })

    const completed = service.createTask({
      listId,
      title: 'Completion exposes missing QA coverage',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], completionPolicy: 'git', evidence: { commit: 'a'.repeat(40), branch: 'feat/completion' } }
    })
    await service.updateTaskAsync({ id: completed.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completed.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: completed.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completed.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    await service.updateTaskAsync({ id: completed.id, status: 'qa_in_progress', actorAgentId: workflowQa.id })
    await service.addQaResultAsync({ workspaceId: wsId, taskId: completed.id, agentId: workflowQa.id, outcome: 'pass', executedChecks: ['TP'], candidateCommit: 'a'.repeat(40) })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await service.updateTaskAsync({ id: completed.id, status: 'tested', actorAgentId: workflowQa.id })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const unchanged = await service.getTaskByIdAsync(backlog.id)
    assert.equal(unchanged?.metadata?.assignedAgentId, undefined, 'missing QA role coverage must not pin an idle non-QA agent')
    assert.equal(calls.some((call) => call.includes('tns-codorq-stage-gap-dev:0.2')), false, 'idle non-QA agent must not be woken for QA backlog')

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.ok(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('no suitable bound agent') &&
      row.message.includes('QA role gap backlog') &&
      row.message.includes('role qa')
    ), 'lead should receive role-coverage attention for unwakeable QA backlog')
  } finally {
    await db.close()
  }
})

test('idle wake tick does not revive a stale terminal binding without refreshed channel-state (strict AC2)', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-stale-binding-guard'
    service.upsertWorkspace({ id: wsId, title: 'Stale binding guard', paths: ['/tmp/ws-stale-binding-guard'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-stale' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-stale' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-stale',
      tmuxSessionName: 'tns-codorq-stale',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 5
    })
    // Repro of the 34720a8d class: the agent is live/idle but its terminal binding
    // has aged out (no recent heartbeat -> derived transport_dead), so
    // workspace_agent_prompt dry-run refuses it with stale_binding.
    const staleHeartbeat = new Date(Date.now() - 120_000).toISOString()
    db.raw().prepare(`UPDATE agent_instances SET updated_at = ? WHERE id = ?`).run(staleHeartbeat, agent.id)
    db.raw().prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(staleHeartbeat, 'sess-stale')
    db.raw().prepare(`UPDATE terminal_bindings SET status = 'transport_dead', last_heartbeat_at = ? WHERE agent_id = ?`).run(staleHeartbeat, agent.id)

    createReleasedSummary(service, listId, wsId, 'summary-stale-binding')
    const task = service.createTask({
      listId,
      title: 'Stale-binding guard task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, parentTaskId: 'summary-stale-binding', assignedAgentId: agent.id, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'], executionReady: true }
    })

    // Even though the bound pane still probes alive, the agent has no current
    // channel-state evidence, so strict AC2 forbids reviving it from the stale
    // binding alone. The explicit workspace_agent_prompt path must share that
    // ghost gate instead of reporting a dry-run "sent" for stale pane evidence.
    const dryRun = await service.sendCheckInPromptAsync({ workspaceId: wsId, agentIds: [agent.id], prompt: 'c', dryRun: true })
    assert.deepEqual(dryRun.sent, [])
    assert.equal(dryRun.refused.length, 1)
    assert.match(dryRun.refused[0].reason, /not dispatchable: no_current_channel_state/)

    calls.length = 0
    await (service as any).maybeWakeIdleAgentsForWorkspaceAsync(wsId)

    assert.equal(
      calls.filter((call) => call[0] === 'paste-buffer').length,
      0,
      'strict AC2: no wake is delivered to a no_current_channel_state ghost via its stale binding'
    )

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.metadata?.assignedAgentId, agent.id, 'explicit assignment stays pinned for the assigned-not-claimed watchdog to unpin/escalate')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('not dispatchable: no_current_channel_state') &&
      row.message.includes(agent.displayName || agent.id)
    ), 'dispatcher should surface the non-dispatchable ghost diagnostic for the operator/lead')
  } finally {
    await db.close()
  }
})

test('idle wake assignment refuses non-dispatchable review candidates before pinning the task', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-idle-assign-dispatchable-guard'
    service.upsertWorkspace({ id: wsId, title: 'Idle assign dispatchable guard', paths: ['/tmp/ws-idle-assign-dispatchable-guard'] })
    const listId = `work::workspace-${wsId}`

    const reviewer = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['reviewer'],
      sessionId: 'sess-reviewer-ghost'
    })

    const task = service.createTask({
      listId,
      title: 'Ghost reviewer must not be assigned',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const reviewTask = await service.getTaskByIdAsync(task.id)
    assert.ok(reviewTask, 'precondition: review task exists')

    const returned = await (service as any).assignTaskForIdleWakeAsync(
      wsId,
      reviewTask,
      reviewer,
      'test candidate selected from stale/raw roster'
    )
    const persisted = await service.getTaskByIdAsync(task.id)

    assert.equal(returned, null, 'non-dispatchable reviewer must not be returned as an in-memory assignment')
    assert.equal(persisted?.metadata?.assignedAgentId, undefined, 'non-dispatchable reviewer must not be persisted as assigned')
    assert.equal((persisted?.metadata?.routing as any)?.assignedAgentId, undefined, 'non-dispatchable reviewer must not be persisted in routing metadata')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Ghost reviewer must not be assigned') &&
      row.message.includes('not dispatchable')
    ), 'scheduler should record why the selected reviewer was skipped')
  } finally {
    await db.close()
  }
})

test('workspace_my_work invalid-assignment repair clears stale display-only assignment fields', async () => {
  const { db, service } = await newService()
  try {
    const wsId = 'ws-invalid-assignment-display-repair'
    service.upsertWorkspace({ id: wsId, title: 'Invalid assignment display repair', paths: ['/tmp/ws-invalid-assignment-display-repair'] })
    const listId = `work::workspace-${wsId}`

    const reviewerQa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer', 'qa'],
      sessionId: 'sess-display-repair',
      metadata: {
        onboardingRoles: ['dev', 'reviewer', 'qa']
      }
    })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: reviewerQa.id,
      sessionId: 'sess-display-repair'
    })

    const task = service.createTask({
      listId,
      title: 'Dev task with stale display pin',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    const staleAssignedMetadata = {
      ...(task.metadata || {}),
      assignedAgentId: reviewerQa.id,
      assignedDisplayName: reviewerQa.displayName,
      routing: {
        ...((task.metadata?.routing as Record<string, unknown> | undefined) || {}),
        assignedAgentId: reviewerQa.id,
        assignedDisplayName: reviewerQa.displayName,
        customKey: 'kept'
      }
    }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(staleAssignedMetadata), task.id)

    const view = await service.workspaceMyWork(wsId, reviewerQa.id, 20, { detail: 'full' })
    assert.equal(view.ok, true)

    const repaired = await service.getTaskByIdAsync(task.id)
    const routing = repaired?.metadata?.routing as Record<string, unknown>
    assert.equal(repaired?.metadata?.assignedAgentId, undefined, 'invalid assignment repair clears top-level assignee id')
    assert.equal(repaired?.metadata?.assignedDisplayName, undefined, 'invalid assignment repair clears top-level display-only assignee')
    assert.equal(routing?.assignedAgentId, undefined, 'invalid assignment repair clears nested assignee id')
    assert.equal(routing?.assignedDisplayName, undefined, 'invalid assignment repair clears nested display-only assignee')
    assert.equal(routing?.customKey, 'kept', 'unrelated routing metadata is preserved')
    assert.deepEqual(repaired?.metadata?.requiredRoles, ['dev'])
    assert.equal((repaired?.metadata?.dispatchDecision as Record<string, unknown>)?.reasonCode, 'invalid_assignment_for_roles')
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed watchdog unpins missing-binding assignments with lead evidence', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeAssignedNotClaimedTimeoutMs: 5,
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-assigned-not-claimed-missing'
    service.upsertWorkspace({ id: wsId, title: 'Assigned claim missing', paths: ['/tmp/ws-assigned-not-claimed-missing'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], sessionId: 'sess-qa' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-qa' })
    const task = service.createTask({
      listId,
      title: 'Missing binding claim deadline',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({
      id: task.id,
      actorAgentId: reviewer.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    const tracking = await service.getTaskByIdAsync(task.id)
    assert.equal(metadataView(tracking).assignedClaim?.state, 'tracking')
    assert.equal(tracking?.metadata?.assignedAgentId, agent.id)
    assert.equal(tracking?.lastMcpSessionId, 'system:scheduler', 'assigned-claim tracking must stamp system provenance')

    await new Promise((resolve) => setTimeout(resolve, 10))
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const recovered = await service.getTaskByIdAsync(task.id)
    assert.equal(recovered?.metadata?.assignedAgentId, undefined, 'missing binding should unpin the task for role-pull')
    assert.equal(metadataView(recovered).assignedClaim?.state, 'unassigned')
    assert.equal(recovered?.metadata?.assignmentRecoveredFrom, agent.id)
    assert.equal(metadataView(recovered).assignedNotClaimed?.classification, 'missing_binding')
    assert.equal(metadataView(recovered).assignedNotClaimed?.roleLane, 'qa')
    assert.equal(recovered?.lastMcpSessionId, 'system:scheduler', 'assigned-claim recovery must preserve scheduler provenance')
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'missing binding must not inject wake c')

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.ok(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Assigned-but-not-claimed') &&
      row.message.includes('Missing binding claim deadline') &&
      row.message.includes('missing_binding')
    ), 'lead should receive assigned-but-not-claimed evidence')
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed watchdog retries live runtime-session panes without binding rows', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeAssignedNotClaimedTimeoutMs: 5,
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-assigned-not-claimed-runtime-session'
    service.upsertWorkspace({ id: wsId, title: 'Assigned claim runtime session', paths: ['/tmp/ws-assigned-not-claimed-runtime-session'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['qa'], sessionId: 'sess-qa' })
    declarePane(service, { id: '%901055', session: 'tns-codorq-runtime-session', window: 0, index: 1055, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-qa',
      tmuxSessionName: 'tns-codorq-runtime-session',
      primaryPaneId: '%901055'
    })
    const materializedRuntimeSessionBinding = await service.getTerminalBinding(agent.id, wsId)
    if (materializedRuntimeSessionBinding) {
      await service.deleteTerminalBinding(materializedRuntimeSessionBinding.id)
    }
    const task = service.createTask({
      listId,
      title: 'Runtime-session claim deadline',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['dev'] })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'human', roles: ['reviewer'] })
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'ready_for_qa', actorAgentId: reviewer.id })
    service.updateTask({
      id: task.id,
      actorAgentId: reviewer.id,
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['qa'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assertWakePasteAt(calls, 0, '%901055')
    const retried = await service.getTaskByIdAsync(task.id)
    assert.equal(retried?.metadata?.assignedAgentId, agent.id, 'live runtime-session pane keeps assignment pinned')
    assert.equal(metadataView(retried).assignedClaim?.state, 'waking')
    assert.equal(metadataView(retried).assignedClaim?.retries, 1)
    assert.equal(metadataView(retried).assignedNotClaimed?.action, 'wake_retry')
    assert.equal(metadataView(retried).assignedNotClaimed?.classification, 'reachable_runtime_session')
    assert.equal(metadataView(retried).assignedNotClaimed?.bindingResult, 'reachable_runtime_session')
    assert.equal(retried?.lastMcpSessionId, 'system:scheduler', 'runtime-session retry must stamp scheduler provenance')

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.equal(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Assigned-but-not-claimed') &&
      row.message.includes('Runtime-session claim deadline')
    ), false, 'live runtime-session pane should not escalate to lead as missing binding')
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed watchdog unpins role-ineligible reachable assignments instead of waking them', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeAssignedNotClaimedTimeoutMs: 5,
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'capture-pane') return { status: 0, stdout: 'idle pane', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-assigned-not-claimed-role-mismatch'
    service.upsertWorkspace({ id: wsId, title: 'Assigned claim role mismatch', paths: ['/tmp/ws-assigned-not-claimed-role-mismatch'] })
    const listId = `work::workspace-${wsId}`
    const reviewerQa = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'codex',
      roles: ['reviewer', 'qa'],
      sessionId: 'sess-reviewer-qa',
      metadata: {
        onboardingRoles: ['dev', 'reviewer', 'qa']
      }
    })
    declarePane(service, { id: '%900003', session: 'tns-codorq-role-mismatch', window: 0, index: 3, family: 'codex' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: reviewerQa.id,
      sessionId: 'sess-reviewer-qa',
      primaryPaneId: '%900003'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: reviewerQa.id,
      sessionId: 'sess-reviewer-qa',
      tmuxSessionName: 'tns-codorq-role-mismatch',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 3
    })
    const task = service.createTask({
      listId,
      title: 'Dev task pinned to reviewer QA',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const staleAssignedMetadata = {
      ...(task.metadata || {}),
      assignedAgentId: reviewerQa.id,
      assignedDisplayName: reviewerQa.displayName,
      routing: {
        ...((task.metadata?.routing as Record<string, unknown> | undefined) || {}),
        assignedAgentId: reviewerQa.id,
        assignedDisplayName: reviewerQa.displayName
      }
    }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(staleAssignedMetadata), task.id)

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const recovered = await service.getTaskByIdAsync(task.id)
    const routing = recovered?.metadata?.routing as Record<string, unknown>
    assert.equal(recovered?.metadata?.assignedAgentId, undefined, 'role-ineligible target is unpinned')
    assert.equal(recovered?.metadata?.assignedDisplayName, undefined, 'display-only assignee is also cleared')
    assert.equal(routing?.assignedAgentId, undefined, 'nested routing assignee is cleared')
    assert.equal(routing?.assignedDisplayName, undefined, 'nested display-only assignee is cleared')
    assert.equal(metadataView(recovered).assignedClaim?.state, 'unassigned')
    assert.equal(metadataView(recovered).assignedNotClaimed?.classification, 'role_mismatch')
    assert.equal(metadataView(recovered).assignedNotClaimed?.roleLane, 'dev')
    assert.match(String(metadataView(recovered).assignedNotClaimed?.roleMismatch || ''), /requiredRoles dev/)
    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'role mismatch must not wake the reachable pane')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Dev task pinned to reviewer QA') &&
      row.message.includes('assigned_not_claimed role mismatch') &&
      row.message.includes('requiredRoles dev')
    ), 'scheduler evidence should identify the title and role mismatch')
    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.ok(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Dev task pinned to reviewer QA') &&
      row.message.includes('role_mismatch') &&
      row.message.includes('requiredRoles dev')
    ), 'lead attention should include title and role mismatch diagnostics')
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed watchdog sends one bounded retry for reachable bindings', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeAssignedNotClaimedTimeoutMs: 5,
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-assigned-not-claimed-retry'
    service.upsertWorkspace({ id: wsId, title: 'Assigned claim retry', paths: ['/tmp/ws-assigned-not-claimed-retry'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900002', session: 'tns-codorq-claim', window: 0, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-claim',
      primaryWindowIndex: 0,
      primaryPaneId: '%900002'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-claim',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })
    const task = service.createTask({
      listId,
      title: 'Reachable claim deadline',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    assertWakePasteAt(calls, 0, 'tns-codorq-claim:0.2')
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'cooldown must suppress c storms after the retry')

    const retried = await service.getTaskByIdAsync(task.id)
    assert.equal(retried?.metadata?.assignedAgentId, agent.id, 'reachable retry keeps assignment pinned')
    assert.equal(metadataView(retried).assignedClaim?.state, 'waking')
    assert.equal(metadataView(retried).assignedClaim?.retries, 1)
    assert.equal(metadataView(retried).assignedNotClaimed?.action, 'wake_retry')
    assert.equal(metadataView(retried).assignedNotClaimed?.classification, 'reachable')
    assert.equal(retried?.lastMcpSessionId, 'system:scheduler', 'assigned-claim wake retry must stamp scheduler provenance')
  } finally {
    await db.close()
  }
})

test('assigned-but-not-claimed watchdog skips waiting_for_human and blocked work', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    wakeAssignedNotClaimedTimeoutMs: 5,
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-assigned-not-claimed-held'
    service.upsertWorkspace({ id: wsId, title: 'Assigned claim held', paths: ['/tmp/ws-assigned-not-claimed-held'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: agent.id, sessionId: 'sess-dev' })
    service.updateAgentInstance({
      agentId: agent.id,
      metadata: { activityState: 'waiting_for_human', waitingForHumanReason: 'Pending approval' }
    })
    const waitingTask = service.createTask({
      listId,
      title: 'Waiting claim deadline',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    const blocker = service.createTask({
      listId,
      title: 'Blocker',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })
    const blockedTask = service.createTask({
      listId,
      title: 'Blocked claim deadline',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    service.addTaskDependency({ taskId: blockedTask.id, dependsOnTaskId: blocker.id })

    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await (service as any).evaluateAssignedNotClaimedForWorkspaceAsync(wsId)

    const waitingAfter = await service.getTaskByIdAsync(waitingTask.id)
    const blockedAfter = await service.getTaskByIdAsync(blockedTask.id)
    assert.equal(waitingAfter?.metadata?.assignedClaim, undefined, 'waiting_for_human task should not enter claim recovery')
    assert.equal(waitingAfter?.metadata?.assignedAgentId, agent.id)
    assert.equal(blockedAfter?.metadata?.assignedClaim, undefined, 'blocked task should not enter claim recovery')
    assert.equal(blockedAfter?.metadata?.assignedAgentId, agent.id)
    assert.equal(calls.length, 0, 'held work should not be woken by the assigned-claim watchdog')
  } finally {
    await db.close()
  }
})

for (const overlap of [true, false]) test(`changes_required idle wake ${overlap ? 'overlaps setup delivery' : 'has an isolated producer'}`, async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    // Observe the actual delivery producer and its completed result, not only paste count.
    const runtime = service as any
    const send = runtime.sendWakeToBindingAsync.bind(service)
    const attempts: Array<{ taskId: string; title: string; reason: string; result?: unknown }> = []
    const completed: Promise<unknown>[] = []
    runtime.sendWakeToBindingAsync = (input: { taskId: string; title: string; reason: string }) => {
      const row = { taskId: input.taskId, title: input.title, reason: input.reason, result: undefined as unknown }
      attempts.push(row)
      const result = send(input).then((value: unknown) => { row.result = value; return value })
      completed.push(result)
      return result
    }
    let entered!: () => void
    let release!: () => void
    const setupEntered = new Promise<void>(resolve => { entered = resolve })
    const released = new Promise<void>(resolve => { release = resolve })
    const cadence = runtime.sendWakeToBindingWithCadenceAsync.bind(service)
    runtime.sendWakeToBindingWithCadenceAsync = async (input: { reason: string }) => {
      if (overlap && input.reason === 'task_updated') {
        entered()
        await released
      }
      return cadence(input)
    }
    const drainDeliveries = async () => {
      for (let pass = 0; pass < 10; pass++) {
        const count = completed.length
        await Promise.all(completed)
        await new Promise(resolve => setTimeout(resolve, 0))
        if (completed.length === count) return
      }
      assert.fail('setup delivery producers did not settle')
    }
    const wsId = 'ws-idle-changes-required'
    service.upsertWorkspace({ id: wsId, title: 'Idle changes required', paths: ['/tmp/ws-idle-changes-required'] })
    const listId = `work::workspace-${wsId}`

    const dev = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900001', session: 'tns-codorq-changes', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-changes',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    const reviewer = await service.registerAgentInstance({ workspaceId: wsId, family: 'codex', roles: ['reviewer'], sessionId: 'sess-reviewer' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: reviewer.id, sessionId: 'sess-reviewer' })

    const task = service.createTask({
      listId,
      title: 'Changes required wake task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: dev.id,
        acceptanceCriteria: ['Fix review finding'],
        testPlan: ['Run focused test']
      }
    })
    await service.updateTaskAsync({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    await service.updateTaskAsync({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await service.updateTaskAsync({
      id: task.id,
      status: 'changes_required',
      actorAgentId: reviewer.id,
      metadata: { assignedAgentId: dev.id }
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: dev.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-changes',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    const assigned = await service.getTaskByIdAsync(task.id)
    assert.equal(assigned?.status, 'changes_required')
    assert.equal(assigned.metadata?.assignedAgentId, dev.id)
    if (overlap) {
      try {
        await setupEntered
        await runtime.runIdleWakeTick()
      } finally { release() }
      await drainDeliveries()
      assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, 1)
    } else {
      await drainDeliveries()
      // The fixture agent consumed the setup wake before the next idle producer runs.
      service.noteAgentActionEvidence(dev.id)
      calls.length = 0
      const before = new Set(service.listChannelHistory(`workspace/${wsId}/scheduler`, 100).map(row => row.messageId))
      await runtime.runIdleWakeTick()
      await drainDeliveries()
      assertWakePasteAt(calls, 0, 'tns-codorq-changes:0.1')
      assert.equal(calls.filter(call => call[0] === 'paste-buffer').length, 1)
      const fresh = service.listChannelHistory(`workspace/${wsId}/scheduler`, 100).filter(row => !before.has(row.messageId))
      assert.ok(fresh.some(row => row.metadata?.kind === 'scheduler_wake_sent' &&
        row.metadata?.taskId === task.id && row.metadata?.reason === 'idle_tick'), JSON.stringify({ attempts, fresh }))
    }
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 100)
    if (overlap) {
      assert.ok(schedulerRows.some(row => row.metadata?.kind === 'scheduler_wake_sent' &&
        row.metadata?.taskId === task.id && row.metadata?.reason === 'task_updated'))
      assert.ok(schedulerRows.some(row => row.metadata?.kind === 'scheduler_wake_deduped' &&
        row.metadata?.taskId === task.id && row.metadata?.reason === 'wake_delivery_in_progress'))
      assert.ok(attempts.some(row => row.reason === 'idle_tick' &&
        JSON.stringify(row.result) === JSON.stringify({ ok: false, reason: 'wake_delivery_in_progress' })),
      JSON.stringify({ attempts, schedulerRows }))
    }
  } finally {
    await db.close()
  }
})

test('idle wake tick does not auto-dispatch Antigravity while quota-exhausted routing is active', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-quota-block'
    service.upsertWorkspace({ id: wsId, title: 'Idle quota block', paths: ['/tmp/ws-idle-quota-block'] })
    const listId = `work::workspace-${wsId}`

    const antigravity = await service.registerAgentInstance({ workspaceId: wsId, family: 'antigravity', roles: ['dev'], sessionId: 'sess-ag', metadata: { quotaBlocked: true } })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: antigravity.id, sessionId: 'sess-ag' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: antigravity.id,
      sessionId: 'sess-ag',
      tmuxSessionName: 'tns-codorq-ag',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const task = service.createTask({
      listId,
      title: 'Quota blocked wake task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Stay unassigned to blocked families'],
        testPlan: ['Run idle wake tick'],
        executionReady: true
      }
    })

    calls.length = 0
    await (service as any).runIdleWakeTick()

    assert.equal(calls.length, 0)
    const held = await service.getTaskByIdAsync(task.id)
    assert.equal(held?.metadata?.assignedAgentId, undefined)
    const dispatchDecision = held?.metadata?.dispatchDecision as Record<string, unknown> | undefined
    assert.equal(dispatchDecision?.outcome, 'no_eligible_agent')
    assert.equal(dispatchDecision?.reasonCode, 'no_agents_in_scan')
  } finally {
    await db.close()
  }
})

test('idle wake batch excludes the workspace lead pane by default', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-lead-excluded'
    service.upsertWorkspace({ id: wsId, title: 'Idle lead excluded', paths: ['/tmp/ws-idle-lead-excluded'] })
    const listId = `work::workspace-${wsId}`

    const lead = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['lead', 'dev'], sessionId: 'sess-lead' })
    await service.startRuntimeSessionAsync({ workspaceId: wsId, agentId: lead.id, sessionId: 'sess-lead' })
    await service.setWorkspaceLeadAsync({ workspaceId: wsId, agentId: lead.id, actorAgentId: lead.id, trigger: 'manual', leadState: 'locked' })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: lead.id,
      sessionId: 'sess-lead',
      tmuxSessionName: 'tns-codorq-lead-excluded',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })

    service.createTask({
      listId,
      title: 'Lead should not self-wake',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    calls.length = 0
    await (service as any).runIdleWakeTick()

    assert.equal(calls.length, 0, 'idle wake batch must not inject c into the lead pane')
    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake skipped: "Idle wake scan"') &&
      row.message.includes(lead.displayName || lead.id) &&
      row.message.includes('workspace lead pane excluded from idle wake batch')
    ), 'lead pane exclusion should be operator-visible')
  } finally {
    await db.close()
  }
})

test('repeated idle wake ticks do not reinject while claim window is active', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-idle-wake-dedupe'
    service.upsertWorkspace({ id: wsId, title: 'Idle wake dedupe', paths: ['/tmp/ws-idle-wake-dedupe'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900001', session: 'tns-codorq-idle-dedupe', window: 0, index: 1, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle-dedupe',
      primaryWindowIndex: 0,
      primaryPaneId: '%900001'
    })
    createReleasedSummary(service, listId, wsId, 'summary-idle-dedupe')
    const task = service.createTask({
      listId,
      title: 'Idle wake dedupe task',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        parentTaskId: 'summary-idle-dedupe',
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP'],
        executionReady: true
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-idle-dedupe',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })

    calls.length = 0
    clearPendingWakeDedupe(service)
    await (service as any).runIdleWakeTick()

    assertWakePasteAt(calls, 0, 'tns-codorq-idle-dedupe:0.1')

    // Now trigger a second idle tick in rapid succession. The first wake records
    // an assigned-claim deadline, so the second tick should not reinject.
    await (service as any).runIdleWakeTick()

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'no second wake paste should be sent during the deduplication window')
    const guarded = await service.getTaskByIdAsync(task.id)
    assert.equal(metadataView(guarded).assignedClaim?.state, 'tracking', 'claim tracking is the durable no-reinject guard')
  } finally {
    await db.close()
  }
})

test('unresponsive pane is escalated after ack timeout without retry injection', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } },
    wakeAckTimeoutMs: 10
  })
  try {
    const wsId = 'ws-ack-timeout'
    service.upsertWorkspace({ id: wsId, title: 'Ack timeout', paths: ['/tmp/ws-ack-timeout'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900000', session: 'tns-codorq-ack', window: 0, index: 0, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-ack',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-ack',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })

    await new Promise((resolve) => setTimeout(resolve, 20))

    service.createTask({
      listId,
      title: 'Ack timeout task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    assertWakePasteAt(calls, 0, 'tns-codorq-ack:0.0')

    const bindingBefore = await service.getTerminalBinding(agent.id, wsId)
    assert.ok(bindingBefore, 'binding should exist')
    assert.equal(bindingBefore?.status, 'live', 'binding starts live')

    await new Promise((resolve) => setTimeout(resolve, 30))
    await (service as any).checkPendingAcksAsync()
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer' && call.includes('tns-codorq-ack:0.0')).length, 1, 'ack timeout must not inject a second c')

    const bindingAfter = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(bindingAfter?.status, 'stale', 'binding should be marked stale after ack timeout')

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake escalated: "Ack timeout task"') &&
      row.message.includes(agent.displayName || agent.id)
    ), 'escalation should be operator-visible')

    const leadRows = service.listChannelHistory(`workspace/${wsId}/lead`, 20)
    assert.ok(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler escalation: task "Ack timeout task"') &&
      row.message.includes(agent.displayName || agent.id)
    ), 'repeated ack timeout should request lead attention')
  } finally {
    await db.close()
  }
})

test('a post-wake heartbeat alone leaves the wake unacknowledged', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } },
    wakeAckTimeoutMs: 10
  })
  try {
    const wsId = 'ws-ack-heartbeat'
    service.upsertWorkspace({ id: wsId, title: 'Ack heartbeat', paths: ['/tmp/ws-ack-heartbeat'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-dev' })
    declarePane(service, { id: '%900000', session: 'tns-codorq-heartbeat', window: 0, index: 0, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-heartbeat',
      primaryWindowIndex: 0,
      primaryPaneId: '%900000'
    })
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-dev',
      tmuxSessionName: 'tns-codorq-heartbeat',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 0
    })

    await new Promise((resolve) => setTimeout(resolve, 20))

    service.createTask({
      listId,
      title: 'Ack heartbeat task',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId: wsId, requiredRoles: ['dev'], assignedAgentId: agent.id, acceptanceCriteria: ['AC'], testPlan: ['TP'] }
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    db.raw().prepare(`UPDATE terminal_bindings SET last_heartbeat_at = ?, updated_at = ? WHERE agent_id = ? AND workspace_id = ?`)
      .run(new Date().toISOString(), new Date().toISOString(), agent.id, wsId)

    await new Promise((resolve) => setTimeout(resolve, 30))
    await (service as any).checkPendingAcksAsync()

    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 1, 'the pending prompt must not be reinjected in the same pass')
    const bindingAfter = await service.getTerminalBinding(agent.id, wsId)
    assert.equal(bindingAfter?.status, 'live', 'a live process keeps the binding live: an unconsumed prompt is not a dead pane')

    // The heartbeat proves the process is alive, nothing more. Acknowledgement needs an agent
    // action, so the wake stays pending and operator-visible instead of silently clearing.
    const ackStates = service.listWakeAcknowledgementStates(wsId)
    assert.equal(ackStates.length, 1, 'the woken binding should carry acknowledgement state')
    assert.equal(ackStates[0].state, 'pending', 'a heartbeat must not acknowledge the prompt')
    assert.equal(ackStates[0].processAlive, true, 'process liveness is reported separately from prompt state')
    assert.equal(ackStates[0].unacknowledgedCount, 1)

    const schedulerRows = service.listChannelHistory(`workspace/${wsId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' && row.message.includes('wake_pending_no_action_evidence')
    ), 'the pending prompt should be operator-visible')
  } finally {
    await db.close()
  }
})

test('binding with no tmuxWindowIndex still receives wake c via session:.pane fallback', async () => {
  const calls: string[][] = []
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => { calls.push([...args]); return { status: 0, stdout: '', stderr: '' } }
  })
  try {
    const wsId = 'ws-no-win-idx'
    service.upsertWorkspace({ id: wsId, title: 'No window index', paths: ['/tmp/ws-no-win-idx'] })
    const listId = `work::workspace-${wsId}`

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-nowin' })
    declarePane(service, { id: '%900003', session: 'tns-no-window-session', window: 0, index: 3, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-nowin',
      tmuxSessionName: 'tns-no-window-session',
      primaryPaneId: '%900003'
    })
    const materializedNoWindowBinding = await service.getTerminalBinding(agent.id, wsId)
    if (materializedNoWindowBinding) {
      await service.deleteTerminalBinding(materializedNoWindowBinding.id)
    }
    // A window-less legacy binding only arises for a pane the snapshot no longer lists.
    providers.get(service)!.retire('%900003')
    await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-nowin',
      tmuxSessionName: 'tns-no-window-session',
      tmuxPaneIndex: 3
    })

    service.createTask({
      listId,
      title: 'No-window-index wake test',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId: wsId,
        requiredRoles: ['dev'],
        assignedAgentId: agent.id,
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    assertSingleWakePaste(calls, 'tns-no-window-session:.3')
  } finally {
    await db.close()
  }
})

test('repeated shell-prompt wake skips escalate to lead attention once per streak', async () => {
  const calls: string[][] = []
  const shellCapture = [
    'dev@host codorq % codorq-wake:auto',
    'zsh: command not found: codorq-wake:auto',
    'dev@host codorq % '
  ].join('\n')
  const { db, service } = await newService({
    tmuxRunner: (args: ReadonlyArray<string>) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'zsh\n', stderr: '' }
      }
      if (args[0] === 'capture-pane') return { status: 0, stdout: shellCapture, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const wsId = 'ws-shell-skip-escalation'
    service.upsertWorkspace({ id: wsId, title: 'Shell skip escalation', paths: ['/tmp/ws-shell-skip-escalation'] })

    const agent = await service.registerAgentInstance({ workspaceId: wsId, family: 'claude', roles: ['dev'], sessionId: 'sess-shell-esc' })
    declarePane(service, { id: '%900009', session: 'tns-codorq-shell-esc', window: 1, index: 9, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-shell-esc',
      tmuxSessionName: 'tns-codorq-shell-esc',
      primaryWindowIndex: 1,
      primaryPaneId: '%900009'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-shell-esc',
      tmuxSessionName: 'tns-codorq-shell-esc',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 9
    })
    const target = 'tns-codorq-shell-esc:1.9'

    const wakeOnce = () => (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent,
      binding,
      target,
      taskId: 'task-shell-esc',
      title: 'Shell escalation regression',
      reason: 'idle_tick'
    })

    const leadRows = () => service.listChannelHistory(`workspace/${wsId}/lead`, 20)
      .filter((row) => typeof row.message === 'string' && row.message.includes('Shell-pane wake skips escalated'))

    const first = await wakeOnce()
    assert.equal(first.ok, false)
    assert.equal(first.reason, 'target_shell_prompt_no_agent_cli')
    await wakeOnce()
    assert.equal(leadRows().length, 0, 'one-off safe skips must not escalate')

    await wakeOnce()
    const escalated = leadRows()
    assert.equal(escalated.length, 1, 'third consecutive skip escalates to lead attention')
    assert.ok(
      (escalated[0].message as string).includes('Shell escalation regression') &&
      (escalated[0].message as string).includes(agent.displayName || agent.id) &&
      (escalated[0].message as string).includes(target),
      'escalation is title-first and names agent displayName plus pane target'
    )

    await wakeOnce()
    assert.equal(leadRows().length, 1, 'streak escalates once, not on every subsequent skip')

    assert.equal(calls.some((call) => call[0] === 'paste-buffer'), false, 'escalation path never injects into the shell pane')

    const report = await service.workspaceIdleReport(wsId)
    assert.ok(
      report.wakeDelivery && report.wakeDelivery.reasonCodes['target_shell_prompt_no_agent_cli'] >= 3,
      'idle-report wakeDelivery summary includes the shell skip reason'
    )
  } finally {
    await db.close()
  }
})
