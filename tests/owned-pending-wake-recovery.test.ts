import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryService, AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { buildTestMemoryConfig, createTestMemoryDb } from './support/memory-db.js'
import { wakeInsertedRecord, WAKE_ACK_WINDOW_MS } from '../src/core/wake-submission.js'
import type { TmuxRunner, PaneProcessLister } from '../src/terminal/tmux-orchestrator.js'

function boxed(content: string, opts: { above?: string[]; footer?: string } = {}): string[] {
  const width = 78
  const body = `\u2502 > ${content}`
  return [
    ...(opts.above ?? ['\u273b previous agent output']),
    `\u256d${'\u2500'.repeat(width)}\u256e`,
    `${body}${' '.repeat(Math.max(1, width + 1 - body.length))}\u2502`,
    `\u2570${'\u2500'.repeat(width)}\u256f`,
    `  ${opts.footer ?? '? for shortcuts'}`,
    ''
  ]
}

function modalLines(): string[] {
  return [
    'Do you want to proceed?',
    '❯ 1. Yes',
    '  2. No, and tell agent what to do differently',
    ''
  ]
}

test('owned pending wake: recovers an exact current-session taskless check-in via Enter-only (Antigravity)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const executedCommands: (readonly string[])[] = []
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    executedCommands.push(args)
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      if (format.includes('#{pane_id}|#{pane_pid}')) return { status: 0, stdout: '%35|12345\n', stderr: '' }
      return { status: 0, stdout: 'tns-test\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      // Before enter: composer holds prompt. After enter: composer empty and turn output echoed.
      if (enterCount === 0) {
        return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
      }
      return { status: 0, stdout: boxed('', { above: ['\u273b previous output', `> ${AUTOMATED_WAKE_PROMPT}`] }).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      if (args.includes('Enter')) enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 12345, ppid: 1, command: '/usr/local/bin/antigravity' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-owned-pending-antigravity'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-alpha-394'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 35,
      tmuxPaneId: '%35'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.35'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-alpha-394'
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })

    assert.equal(result.ok, true, 'routine check-in must be satisfied by completing the pending wake')
    assert.equal(enterCount, 1, 'must send exactly one Enter')
    assert.equal(executedCommands.some(cmd => cmd[0] === 'paste-buffer'), false, 'must not paste duplicate text')

    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    const updatedRecord = updatedAgent?.metadata?.wakeSubmission as any
    assert.equal(updatedRecord?.state, 'verified', 'wake submission state must be transitioned to verified')
  } finally {
    await db.close()
  }
})

test('owned pending wake: recovers real task wake via Enter-only with insertion-time session and native identity (Codex)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const executedCommands: (readonly string[])[] = []
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    executedCommands.push(args)
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      if (format.includes('#{pane_id}|#{pane_pid}')) return { status: 0, stdout: '%10|22222\n', stderr: '' }
      return { status: 0, stdout: 'tns-test\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      if (enterCount === 0) {
        return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
      }
      return { status: 0, stdout: boxed('', { above: ['\u273b previous output', `> ${AUTOMATED_WAKE_PROMPT}`] }).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      if (args.includes('Enter') || args.includes('C-m')) enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 22222, ppid: 1, command: '/usr/local/bin/codex' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-owned-pending-codex-task'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const lead = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'human',
      roles: ['lead']
    })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-task-1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-codex-task-1'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-codex-task-1',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10,
      tmuxPaneId: '%10'
    })

    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Codex task wake recovery',
      status: 'ready',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: ws,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.10'
    const nativeIdentity = '%10|22222|22222'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        taskStatus: 'ready',
        target,
        at: insertedAt
      }),
      sessionId: 'sess-codex-task-1',
      nativeIdentity
    }

    await (service as any).writeSchedulerTaskStateAsync(ws, task, {
      metadata: { ...task.metadata, wakeSubmission: record },
      eventReason: 'test_inserted'
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: task.id,
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Task Wake'
    })

    assert.equal(result.ok, true, 'task wake must be satisfied by Enter-only recovery')
    assert.equal(enterCount, 1, 'must send exactly one Enter')
    assert.equal(executedCommands.some(cmd => cmd[0] === 'paste-buffer'), false, 'must not paste duplicate text')

    const updatedTask = await service.getTaskByIdAsync(task.id)
    const updatedRecord = updatedTask?.metadata?.wakeSubmission as any
    assert.equal(updatedRecord?.state, 'verified', 'task wake submission state must be transitioned to verified')
  } finally {
    await db.close()
  }
})

test('owned pending wake: refuses task wake recovery when insertion-time session has drifted', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const executedCommands: (readonly string[])[] = []
  const runner: TmuxRunner = (args) => {
    executedCommands.push(args)
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      if (format.includes('#{pane_id}|#{pane_pid}')) return { status: 0, stdout: '%10|22222\n', stderr: '' }
      return { status: 0, stdout: 'tns-test\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 22222, ppid: 1, command: '/usr/local/bin/codex' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-task-session-drift'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'human', roles: ['lead'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-current'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-codex-current',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10,
      tmuxPaneId: '%10'
    })

    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Drift task',
      status: 'ready',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: ws,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    // Stamped with old drifted session ID but all native process/pane identities matching
    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.10'
    const nativeIdentity = '%10|22222|22222'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        taskStatus: 'ready',
        target,
        at: insertedAt
      }),
      sessionId: 'sess-codex-old-drifted',
      nativeIdentity
    }

    await (service as any).writeSchedulerTaskStateAsync(ws, task, {
      metadata: { ...task.metadata, wakeSubmission: record },
      eventReason: 'test_inserted'
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: task.id,
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Task Wake'
    })

    // Must refuse recovery because historical session does not match current session
    assert.equal(result.ok, false)
    assert.equal(executedCommands.some(cmd => cmd[0] === 'send-keys' && (cmd.includes('Enter') || cmd.includes('C-m'))), false, 'must not send Enter on session drift')
    assert.equal(executedCommands.some(cmd => cmd[0] === 'paste-buffer'), false, 'must not paste duplicate text on session drift')

    const unchangedTask = await service.getTaskByIdAsync(task.id)
    assert.equal((unchangedTask?.metadata?.wakeSubmission as any)?.state, 'inserted', 'task wake submission state must remain unchanged')
    assert.equal((unchangedTask?.metadata?.wakeSubmission as any)?.sessionId, 'sess-codex-old-drifted', 'historical session must be preserved')
  } finally {
    await db.close()
  }
})

test('owned pending wake: recovers pending check-in when a different wake arrives, returning target_busy_agent_work_visible', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      return { status: 0, stdout: '%35|12345\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      if (enterCount === 0) {
        return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
      }
      return { status: 0, stdout: boxed('', { above: ['\u273b previous output', `> ${AUTOMATED_WAKE_PROMPT}`] }).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      if (args.includes('Enter')) enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 12345, ppid: 1, command: '/usr/local/bin/antigravity' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-different-wake'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-alpha-394'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 35,
      tmuxPaneId: '%35'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.35'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-alpha-394'
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: `context-compact:${agent.id}`,
      prompt: 'codorq-compact: soft context checkpoint directive',
      title: 'Context Checkpoint'
    })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'target_busy_agent_work_visible', 'caller must receive busy deferral since pending wake was submitted')
    assert.equal(enterCount, 1, 'must send exactly one Enter to submit the pending wake')

    const updatedAgent = await service.getAgentInstanceByIdAsync(agent.id)
    const updatedRecord = updatedAgent?.metadata?.wakeSubmission as any
    assert.equal(updatedRecord?.state, 'verified', 'pending wake must have been verified upon Enter delivery')
  } finally {
    await db.close()
  }
})

test('owned pending wake: refuses redrive when user has edited the composer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      return { status: 0, stdout: '%35|12345\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed(`${AUTOMATED_WAKE_PROMPT} my manual edit`).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 12345, ppid: 1, command: '/usr/local/bin/antigravity' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-edited-composer'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-alpha-394'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 35,
      tmuxPaneId: '%35'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.35'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-alpha-394'
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'inserted_generic_wake_recovery_deferred')
    assert.equal(enterCount, 0, 'must not press Enter on user edited draft')
  } finally {
    await db.close()
  }
})

test('owned pending wake: refuses redrive when pane is busy or has modal dialog', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let enterCount = 0

  const runnerBusy: TmuxRunner = (args) => {
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      return { status: 0, stdout: '%35|12345\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT, { above: ['\u2726 Running tests...'] }).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 12345, ppid: 1, command: '/usr/local/bin/antigravity' }
  ]

  const serviceBusy = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runnerBusy,
    processLister
  })

  try {
    const ws = 'ws-busy-pane'
    await serviceBusy.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await serviceBusy.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-alpha-394'
    })
    const binding = await serviceBusy.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 35,
      tmuxPaneId: '%35'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await serviceBusy.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.35'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-alpha-394'
    }

    await serviceBusy.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(serviceBusy as any).wakeTargetDenotesBindingPane = () => true
    ;(serviceBusy as any).hasLiveBoundSessionProcessAsync = async () => true

    const resultBusy = await (serviceBusy as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })

    assert.equal(resultBusy.ok, false)
    assert.equal(resultBusy.reason, 'target_busy_before_submit')
    assert.equal(enterCount, 0, 'must not send Enter when pane is busy')

    // Modal dialog case
    const runnerModal: TmuxRunner = (args) => {
      if (args[0] === 'display-message') {
        const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
        if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
        if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
        return { status: 0, stdout: '%35|12345\n', stderr: '' }
      }
      if (args[0] === 'capture-pane') {
        return { status: 0, stdout: modalLines().join('\n'), stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    const serviceModal = new MemoryService(db, {
      ...buildTestMemoryConfig(),
      schedulerDisabled: true,
      tmuxRunner: runnerModal,
      processLister
    })
    ;(serviceModal as any).wakeTargetDenotesBindingPane = () => true
    ;(serviceModal as any).hasLiveBoundSessionProcessAsync = async () => true

    const resultModal = await (serviceModal as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })
    assert.equal(resultModal.ok, false)
    assert.equal(resultModal.reason, 'inserted_generic_wake_recovery_deferred')
  } finally {
    await db.close()
  }
})

test('owned pending wake: refuses redrive when ACK window is still open', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      return { status: 0, stdout: '%35|12345\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 12345, ppid: 1, command: '/usr/local/bin/antigravity' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-ack-window-open'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-alpha-394'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-alpha-394',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 35,
      tmuxPaneId: '%35'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    // Inserted only 10 seconds ago (< 45s ACK window)
    const insertedAt = new Date(Date.now() - 10_000).toISOString()
    const target = 'tns-test:0.35'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-alpha-394'
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'wake_submission_ack_window_open')
    assert.equal(enterCount, 0, 'must not send Enter while ACK window is open')
  } finally {
    await db.close()
  }
})

test('owned pending wake: marks stale when composer is empty and turn consumed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  let enterCount = 0

  const runner: TmuxRunner = (args) => {
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      return { status: 0, stdout: '%10|22222\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed('').join('\n'), stderr: '' }
    }
    if (args[0] === 'send-keys') {
      enterCount++
      return { status: 0, stdout: '', stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 22222, ppid: 1, command: '/usr/local/bin/codex' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-turn-consumed'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-1'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-codex-1',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10,
      tmuxPaneId: '%10'
    })

    // Seed eligible queued work in workspace to satisfy worker work eligibility
    await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Eligible dev work',
      status: 'ready',
      metadata: {
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['Valid dev criteria'],
        testPlan: ['Valid dev test plan']
      }
    })

    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.10'
    const nativeIdentity = '%10|22222|22222'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: insertedAt
      }),
      sessionId: 'sess-codex-1',
      nativeIdentity
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: 'routine-check-in',
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Routine Check-In'
    })

    assert.equal(result.ok, false)
    assert.equal(result.reason, 'inserted_generic_wake_consumed')
    assert.equal(enterCount, 0, 'must not send Enter when prompt already consumed')

    const updated = await service.getAgentInstanceByIdAsync(agent.id)
    assert.equal((updated?.metadata?.wakeSubmission as any)?.state, 'stale')
  } finally {
    await db.close()
  }
})

test('owned pending wake: workspace_my_work acknowledges redriven taskless wake submission', async () => {
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true
  })

  try {
    const ws = 'ws-ack-redriven'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'sess-redriven-1'
    })
    await service.startRuntimeSessionAsync({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-redriven-1'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-redriven-1',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 12,
      tmuxPaneId: '%900012'
    })

    const target = 'tns-test:0.12'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        target,
        at: new Date().toISOString()
      }),
      state: 'redriven' as const,
      sessionId: 'sess-redriven-1'
    }

    await service.updateAgentInstanceAsync({
      agentId: agent.id,
      metadata: { wakeSubmission: record }
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).getActiveChannelStateFiles = () => [{
      agentId: agent.id,
      sessionId: 'sess-redriven-1',
      tmuxPane: '%900012'
    }]
    ;(service as any).workspaceMyWorkRecipientAsync = async () => ({
      agentId: agent.id,
      sessionId: 'sess-redriven-1',
      bindingId: binding.id
    })

    await service.workspaceMyWork(ws, agent.id, 10, { callerVerified: true })

    const updated = await service.getAgentInstanceByIdAsync(agent.id)
    const afterRecord = updated?.metadata?.wakeSubmission as any
    assert.equal(afterRecord?.state, 'verified')
    assert.ok(afterRecord?.retiredAt)
  } finally {
    await db.close()
  }
})

test('owned pending wake: refuses task wake recovery when insertion-time session ID was omitted (legacy record)', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = await createTestMemoryDb({ dbEngine: 'sqlite' })
  const executedCommands: (readonly string[])[] = []
  const runner: TmuxRunner = (args) => {
    executedCommands.push(args)
    if (args[0] === 'display-message') {
      const format = args[args.indexOf('#{pane_current_command}') >= 0 ? args.indexOf('#{pane_current_command}') : args.length - 1]
      if (format.includes('#{pane_current_command}')) return { status: 0, stdout: 'codex\n', stderr: '' }
      if (format.includes('#{pane_width}')) return { status: 0, stdout: '80:24\n', stderr: '' }
      if (format.includes('#{pane_id}|#{pane_pid}')) return { status: 0, stdout: '%10|22222\n', stderr: '' }
      return { status: 0, stdout: 'tns-test\n', stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      return { status: 0, stdout: boxed(AUTOMATED_WAKE_PROMPT).join('\n'), stderr: '' }
    }
    return { status: 0, stdout: '', stderr: '' }
  }

  const processLister: PaneProcessLister = () => [
    { pid: 22222, ppid: 1, command: '/usr/local/bin/codex' }
  ]

  const service = new MemoryService(db, {
    ...buildTestMemoryConfig(),
    schedulerDisabled: true,
    tmuxRunner: runner,
    processLister
  })

  try {
    const ws = 'ws-legacy-session-omitted'
    await service.upsertWorkspaceAsync({ id: ws, title: ws, paths: ['/fixture'] })
    const lead = await service.registerAgentInstance({ workspaceId: ws, family: 'human', roles: ['lead'] })
    const agent = await service.registerAgentInstance({
      workspaceId: ws,
      family: 'codex',
      roles: ['dev'],
      sessionId: 'sess-codex-legacy'
    })
    const binding = await service.createTerminalBinding({
      workspaceId: ws,
      agentId: agent.id,
      sessionId: 'sess-codex-legacy',
      tmuxSessionName: 'tns-test',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 10,
      tmuxPaneId: '%10'
    })

    const task = await service.createTaskAsync({
      listId: `work::workspace-${ws}`,
      title: 'Legacy task wake',
      status: 'ready',
      actorAgentId: lead.id,
      metadata: {
        workspaceId: ws,
        assignedAgentId: agent.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC1'],
        testPlan: ['TP1']
      }
    })

    // Legacy record: unproven without sessionId stamp at insertion time
    const insertedAt = new Date(Date.now() - (WAKE_ACK_WINDOW_MS + 5_000)).toISOString()
    const target = 'tns-test:0.10'
    const nativeIdentity = '%10|22222|22222'
    const record = {
      ...wakeInsertedRecord({
        bindingId: binding.id,
        prompt: AUTOMATED_WAKE_PROMPT,
        agentId: agent.id,
        taskStatus: 'ready',
        target,
        at: insertedAt
      }),
      // sessionId explicitly omitted
      nativeIdentity
    }

    await (service as any).writeSchedulerTaskStateAsync(ws, task, {
      metadata: { ...task.metadata, wakeSubmission: record },
      eventReason: 'test_inserted'
    })

    ;(service as any).wakeTargetDenotesBindingPane = () => true
    ;(service as any).hasLiveBoundSessionProcessAsync = async () => true

    const result = await (service as any).sendWakeToBindingUnlockedAsync({
      workspaceId: ws,
      agent,
      binding,
      target,
      taskId: task.id,
      prompt: AUTOMATED_WAKE_PROMPT,
      title: 'Task Wake'
    })

    // Must refuse recovery because legacy record lacks proof of insertion-time sessionId
    assert.equal(result.ok, false)
    assert.equal(executedCommands.some(cmd => cmd[0] === 'send-keys' && (cmd.includes('Enter') || cmd.includes('C-m'))), false, 'must not send Enter on legacy unproven record')
    assert.equal(executedCommands.some(cmd => cmd[0] === 'paste-buffer'), false, 'must not paste duplicate text on legacy unproven record')

    const unchangedTask = await service.getTaskByIdAsync(task.id)
    assert.equal((unchangedTask?.metadata?.wakeSubmission as any)?.state, 'inserted', 'legacy task wake submission state must remain unchanged')
  } finally {
    await db.close()
  }
})
