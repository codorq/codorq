import test from 'node:test'
import assert from 'node:assert/strict'
import {
  agentIdsHoldingRecoverableWorkFromGraph,
  agentHasActionableWakeWork,
  agentHasAssignedActionableWakeWork,
  agentHasConcreteAutomatedWakeWork,
  buildTerminalBindingWakeTarget,
  classifyAgentWakeSuppression,
  isNativeOpenCodeTuiAgent,
  classifyWakeBindingReachability,
  classifyWorkspaceWakeSuppression,
  findAssignedSchedulerWakeTask,
  hasRecentAssignedClaimSuppression,
  schedulerWakeAttentionRole,
  schedulerWakeRequiredRoles,
  selectRoleReadyWakeCandidate,
  resolveSodExcludedFamilies,
  isLeadActiveRecently,
  isAgentQuotaBlocked
} from '../src/core/scheduler-wake.js'

const baseTask = {
  id: 'task-1',
  title: 'Task',
  status: 'ready',
  priority: 1,
  complexity: 3,
  ownerAgent: null,
  tags: [],
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] },
  lastMcpSessionId: 'test',
  dependsOn: [],
  blockedBy: [],
  isReady: true
} as const

const graph = (tasks: any[]) => ({ list: null, tasks, dependencies: [] })

const agent = (overrides: Record<string, unknown> = {}) => ({
  id: 'agent-1',
  family: 'claude',
  roles: ['dev'],
  status: 'idle',
  displayName: 'cl-test-1',
  registeredAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  metadata: {},
  ...overrides
}) as any

const binding = (overrides: Record<string, unknown> = {}) => ({
  id: 'binding-1',
  workspaceId: 'ws-1',
  agentId: 'agent-1',
  sessionId: 'sess-1',
  status: 'live',
  tmuxSessionName: 'tns-codorq',
  tmuxWindowIndex: 1,
  tmuxPaneIndex: 3,
  createdAt: '2026-06-05T00:00:00.000Z',
  updatedAt: '2026-06-05T00:00:00.000Z',
  ...overrides
}) as any

test('scheduler wake helper classifies workspace and human-wait suppression', () => {
  assert.equal(classifyWorkspaceWakeSuppression({ status: 'active' } as any), null)
  assert.deepEqual(classifyWorkspaceWakeSuppression({ status: 'paused' } as any), {
    reason: 'workspace_paused_or_draining',
    detail: 'workspace paused: automated wake suppressed'
  })
  assert.deepEqual(classifyAgentWakeSuppression({ metadata: { activityState: 'waiting_for_human' } } as any), {
    reason: 'agent_waiting_for_human',
    detail: 'agent waiting_for_human: automated wake suppressed'
  })
})

test('headless native OpenCode TUI agents are attention-only; bound TUI and linear adapter stay wakeable', () => {
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: {} } as any), true)
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: { openCodeTerminalMode: 'native-tui' } } as any), true)
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: { openCodeTerminalMode: 'linear' } } as any), false)
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: { openCodeTerminalMode: 'linear', adapterTransportStatus: 'timed_out' } } as any), false)
  // Transport health is not a mode marker: a legacy linear identity relaunched natively keeps a
  // stale ready status, and an explicit-linear identity may never have published one.
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: { openCodeTerminalMode: 'native-tui', adapterTransportStatus: 'ready' } } as any), true)
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'opencode', metadata: { adapterTransportStatus: 'ready' } } as any), true)
  assert.equal(isNativeOpenCodeTuiAgent({ family: 'claude', metadata: {} } as any), false)

  assert.deepEqual(classifyAgentWakeSuppression({ family: 'opencode', metadata: {} } as any), {
    reason: 'opencode_native_tui_attention_only',
    detail: 'headless native OpenCode TUI (no live pane binding) is attention-only: automated wake suppressed'
  })
  assert.equal(classifyAgentWakeSuppression({ family: 'opencode', metadata: {} } as any, { hasLiveBinding: true }), null)
  assert.equal(classifyAgentWakeSuppression({ family: 'opencode', metadata: { openCodeTerminalMode: 'linear' } } as any), null)
  assert.equal(classifyAgentWakeSuppression({ family: 'codex', metadata: {} } as any), null)
})
test('scheduler wake helper classifies binding reachability without side effects', () => {
  assert.equal(buildTerminalBindingWakeTarget(binding()), 'tns-codorq:1.3')
  assert.equal(buildTerminalBindingWakeTarget(binding({ tmuxWindowIndex: null })), 'tns-codorq:.3')
  assert.deepEqual(classifyWakeBindingReachability(binding()), { ok: true, target: 'tns-codorq:1.3' })
  assert.deepEqual(classifyWakeBindingReachability(binding({ status: 'transport_dead' })), { ok: false, reason: 'stale_binding' })
  assert.deepEqual(classifyWakeBindingReachability(binding({ status: 'replaced' })), { ok: false, reason: 'missing_binding' })
  assert.deepEqual(classifyWakeBindingReachability(binding({ tmuxPaneIndex: null })), { ok: false, reason: 'ambiguous_binding' })
})

test('role-broadcast wake gate counts only actionable work already assigned to the agent', () => {
  const me = agent({ roles: ['dev', 'reviewer'] })
  const assignedReady = { ...baseTask, metadata: { ...baseTask.metadata, assignedAgentId: 'agent-1' } }
  const routingAssigned = { ...baseTask, id: 'routing', metadata: { ...baseTask.metadata, routing: { assignedAgentId: 'agent-1' } } }
  const unassignedQaFailed = {
    ...baseTask,
    id: 'stale-qa-failed',
    status: 'qa_failed',
    metadata: { ...baseTask.metadata, routing: { implementationAssignedAgentId: 'agent-departed' } }
  }
  const pinnedElsewhere = {
    ...baseTask,
    id: 'pinned-elsewhere',
    status: 'changes_required',
    metadata: { ...baseTask.metadata, routing: { implementationAssignedAgentId: 'agent-2' } }
  }
  const assignedToOther = { ...baseTask, id: 'other', metadata: { ...baseTask.metadata, assignedAgentId: 'agent-2' } }
  const assignedBlocked = { ...assignedReady, id: 'blocked', blockedBy: ['dep-1'] }
  const assignedReleaseHeld = { ...assignedReady, id: 'release-held', releaseExecutionMode: 'planning_only' }
  const assignedOwnReview = {
    ...baseTask,
    id: 'own-review',
    status: 'ready_for_review',
    metadata: { ...baseTask.metadata, requiredRoles: ['reviewer'], assignedAgentId: 'agent-1', lastImplementerAgentId: 'agent-1' }
  }

  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedReady]), me, new Set()), true)
  assert.equal(agentHasAssignedActionableWakeWork(graph([routingAssigned]), me, new Set()), true)
  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedReady]), me, new Set(['agent-1'])), false, 'occupied agent stays quiet')
  assert.equal(agentHasAssignedActionableWakeWork(graph([unassignedQaFailed, pinnedElsewhere]), me, new Set()), false)
  assert.equal(agentHasActionableWakeWork(graph([unassignedQaFailed, pinnedElsewhere]), me, new Set()), true, 'the role-pull predicate still sees them')
  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedToOther]), me, new Set()), false)
  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedBlocked]), me, new Set()), false)
  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedReleaseHeld]), me, new Set()), false)
  assert.equal(agentHasAssignedActionableWakeWork(graph([assignedOwnReview]), me, new Set()), false, 'separation of duties still applies')
})

test('scheduler wake helper distinguishes assigned actionable work from generic role-ready work', () => {
  const assignedReady = { ...baseTask, metadata: { ...baseTask.metadata, assignedAgentId: 'agent-1' } }
  const blockedAssigned = { ...assignedReady, id: 'blocked', blockedBy: ['dep-1'] }
  const unassignedRoleReady = { ...baseTask, id: 'role-ready', status: 'ready_for_review' }
  const unassignedChangesRequired = { ...baseTask, id: 'changes-required', status: 'changes_required' }
  const unassignedQaFailed = { ...baseTask, id: 'qa-failed', status: 'qa_failed' }
  const inProgress = { ...assignedReady, id: 'active', status: 'in_progress' }

  assert.equal(agentHasConcreteAutomatedWakeWork(graph([assignedReady]), 'agent-1'), true)
  assert.equal(agentHasConcreteAutomatedWakeWork(graph([inProgress]), 'agent-1'), false)
  assert.equal(agentHasConcreteAutomatedWakeWork(graph([blockedAssigned]), 'agent-1'), false)
  assert.equal(agentHasConcreteAutomatedWakeWork(graph([unassignedRoleReady]), 'agent-1'), false)
  assert.equal(agentHasActionableWakeWork(graph([unassignedRoleReady]), agent({ roles: ['reviewer'] }), new Set()), true)
  assert.equal(agentHasActionableWakeWork(graph([unassignedRoleReady]), agent({ roles: ['reviewer'] }), new Set(['agent-1'])), false)
  assert.equal(agentHasActionableWakeWork(graph([unassignedChangesRequired]), agent({ roles: ['dev'] }), new Set()), true)
  assert.equal(agentHasActionableWakeWork(graph([unassignedQaFailed]), agent({ roles: ['dev'] }), new Set()), false)
  assert.equal(agentHasActionableWakeWork(graph([{ ...unassignedQaFailed, metadata: { ...baseTask.metadata, assignedAgentId: 'agent-1' } }]), agent({ roles: ['dev'] }), new Set()), true)
  assert.equal(agentHasActionableWakeWork(graph([{ ...unassignedQaFailed, metadata: { ...baseTask.metadata, routing: { implementationAssignedAgentId: 'agent-1' } } }]), agent({ roles: ['dev'] }), new Set()), true)
  assert.equal(agentHasActionableWakeWork(graph([unassignedQaFailed]), agent({ roles: ['reviewer', 'qa'] }), new Set()), false)
  assert.equal(agentHasActionableWakeWork(graph([unassignedChangesRequired]), agent({ roles: ['reviewer'] }), new Set()), false)
  assert.equal(schedulerWakeAttentionRole('changes_required', []), 'dev')
  assert.equal(schedulerWakeAttentionRole('qa_failed', []), 'dev')
})

test('scheduler wake helper follows the release execution policy, not the lifecycle state', () => {
  const held = {
    ...baseTask,
    id: 'release-policy-task',
    metadata: { ...baseTask.metadata, assignedAgentId: 'agent-1' }
  }

  // planning_only holds regardless of how the release is labelled in its lifecycle, and an open
  // release wakes its members even while the release itself is still planned.
  for (const releaseState of ['planned', 'active', 'cancelled', 'released'] as const) {
    assert.equal(
      findAssignedSchedulerWakeTask(graph([{ ...held, releaseState, releaseExecutionMode: 'planning_only' }]), agent()),
      null,
      releaseState
    )
    assert.equal(
      findAssignedSchedulerWakeTask(graph([{ ...held, releaseState, releaseExecutionMode: 'open' }]), agent())?.id,
      held.id,
      releaseState
    )
  }

  // selective wakes only the tasks that opted in, and never a held one.
  assert.equal(
    findAssignedSchedulerWakeTask(graph([{ ...held, releaseExecutionMode: 'selective' }]), agent()),
    null
  )
  assert.equal(
    findAssignedSchedulerWakeTask(graph([{ ...held, releaseExecutionMode: 'selective', releaseExecution: 'allow_early' }]), agent())?.id,
    held.id
  )
  assert.equal(
    findAssignedSchedulerWakeTask(graph([{ ...held, releaseExecutionMode: 'open', releaseExecution: 'hold' }]), agent()),
    null
  )
})

test('scheduler wake helper suppresses assigned tasks while claim recovery is active', () => {
  const nowMs = Date.parse('2026-06-05T00:01:00.000Z')
  const assignedTracking = {
    ...baseTask,
    metadata: {
      ...baseTask.metadata,
      assignedAgentId: 'agent-1',
      assignedClaim: {
        agentId: 'agent-1',
        observedAt: '2026-06-05T00:00:00.000Z',
        deadlineAt: '2026-06-05T00:02:00.000Z',
        retries: 0,
        lastActionAt: null,
        state: 'tracking'
      }
    }
  }
  const assignedWaking = {
    ...baseTask,
    id: 'waking',
    metadata: {
      ...baseTask.metadata,
      assignedAgentId: 'agent-1',
      assignedClaim: {
        agentId: 'agent-1',
        observedAt: '2026-06-05T00:00:00.000Z',
        deadlineAt: '2026-06-05T00:00:30.000Z',
        retries: 1,
        lastActionAt: '2026-06-05T00:00:30.000Z',
        state: 'waking'
      }
    }
  }
  const expiredWaking = {
    ...assignedWaking,
    id: 'expired-waking',
    metadata: {
      ...assignedWaking.metadata,
      assignedClaim: {
        ...(assignedWaking.metadata.assignedClaim as Record<string, unknown>),
        lastActionAt: '2026-06-04T23:58:30.000Z'
      }
    }
  }

  assert.equal(hasRecentAssignedClaimSuppression(assignedTracking.metadata, { nowMs, cooldownMs: 120_000 }), true)
  assert.equal(findAssignedSchedulerWakeTask(graph([assignedTracking]), agent(), { nowMs, cooldownMs: 120_000 }), null)
  assert.equal(findAssignedSchedulerWakeTask(graph([assignedWaking]), agent(), { nowMs, cooldownMs: 120_000 }), null)
  assert.equal(findAssignedSchedulerWakeTask(graph([expiredWaking]), agent(), { nowMs, cooldownMs: 120_000 })?.id, 'expired-waking')
})

test('scheduler wake helper suppresses recently recovered role-ready tasks', () => {
  const nowMs = Date.parse('2026-06-05T00:01:00.000Z')
  const recentlyRecovered = {
    ...baseTask,
    metadata: {
      ...baseTask.metadata,
      assignmentRecoveredAt: '2026-06-05T00:00:30.000Z',
      assignmentRecoveredFrom: 'agent-1',
      assignedNotClaimed: {
        classification: 'missing_binding',
        action: 'escalated_missing_binding'
      }
    }
  }

  const selected = selectRoleReadyWakeCandidate({
    task: recentlyRecovered as any,
    graph: graph([recentlyRecovered]),
    workspace: null,
    bindings: [binding()],
    agents: [agent()],
    agentRoutingScores: new Map([['agent-1', 3]]),
    occupiedAgentIds: new Set(),
    nowMs,
    cooldownMs: 120_000
  })

  assert.equal(hasRecentAssignedClaimSuppression(recentlyRecovered.metadata, { nowMs, cooldownMs: 120_000 }), true)
  assert.equal(selected, null, 'recently unpinned assigned-not-claimed work must not immediately re-enter role-ready wake')
})

test('scheduler wake helper selects a different agent after an unclaimed submitted wake is released', () => {
  const task = {
    ...baseTask,
    metadata: {
      ...baseTask.metadata,
      wakeSubmissionRecovery: { reason: 'submitted_wake_unclaimed', releasedAgentId: 'agent-1' }
    }
  }
  const replacement = agent({ id: 'agent-2', registeredAt: '2026-06-05T00:00:01.000Z' })
  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: null,
    bindings: [binding(), binding({ id: 'binding-2', agentId: 'agent-2', tmuxPaneIndex: 4 })],
    agents: [agent(), replacement],
    agentRoutingScores: new Map([['agent-1', 3], ['agent-2', 3]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selected?.agent.id, 'agent-2', 'the released pane cannot immediately receive the same task again')
})

test('scheduler wake helper resolves role-ready candidate while excluding lead and quota-exhausted families', () => {
  const task = { ...baseTask, status: 'ready_for_review', metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }
  const lead = agent({ id: 'lead-1', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:00.000Z' })
  const quotaExhausted = agent({ id: 'ag-1', family: 'antigravity', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:01.000Z', metadata: { quotaBlocked: true } })
  const reviewer = agent({ id: 'reviewer-1', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:02.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: { leadAgentId: 'lead-1' } as any,
    bindings: [
      binding({ id: 'lead-binding', agentId: 'lead-1', tmuxPaneIndex: 1 }),
      binding({ id: 'ag-binding', agentId: 'ag-1', tmuxPaneIndex: 2 }),
      binding({ id: 'reviewer-binding', agentId: 'reviewer-1', tmuxPaneIndex: 3 })
    ],
    agents: [lead, quotaExhausted, reviewer],
    agentRoutingScores: new Map([['lead-1', 5], ['ag-1', 5], ['reviewer-1', 3]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(schedulerWakeRequiredRoles(task.metadata)[0], 'reviewer')
  assert.equal(schedulerWakeAttentionRole('ready', schedulerWakeRequiredRoles(task.metadata)), 'reviewer')
  assert.equal(selected?.agent.id, 'reviewer-1')
  assert.equal(selected?.target, 'tns-codorq:1.3')
})

test('scheduler wake helper routes changes_required and qa_failed to implementation agents', () => {
  const dev = agent({ id: 'dev-1', roles: ['dev'], registeredAt: '2026-06-05T00:00:00.000Z' })
  const reviewer = agent({ id: 'reviewer-1', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:01.000Z' })
  const bindings = [
    binding({ id: 'dev-binding', agentId: 'dev-1', tmuxPaneIndex: 1 }),
    binding({ id: 'reviewer-binding', agentId: 'reviewer-1', tmuxPaneIndex: 2 })
  ]

  for (const status of ['changes_required', 'qa_failed'] as const) {
    const task = {
      ...baseTask,
      id: `task-${status}`,
      status,
      metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] }
    }
    const selected = selectRoleReadyWakeCandidate({
      task: task as any,
      graph: graph([task]),
      workspace: { leadAgentId: null } as any,
      bindings,
      agents: [reviewer, dev],
      agentRoutingScores: new Map([['reviewer-1', 5], ['dev-1', 3]]),
      occupiedAgentIds: new Set()
    })

    assert.equal(selected?.agent.id, 'dev-1')
    assert.equal(selected?.target, 'tns-codorq:1.1')
  }
})

test('selectRoleReadyWakeCandidate excludes expired agents even when they still have old live bindings', () => {
  const task = { ...baseTask, status: 'ready_for_review', metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }
  const expired = agent({ id: 'expired-reviewer', roles: ['reviewer'], status: 'expired', registeredAt: '2026-06-05T00:00:00.000Z' })
  const idle = agent({ id: 'idle-reviewer', roles: ['reviewer'], status: 'idle', registeredAt: '2026-06-05T00:00:01.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: {} as any,
    bindings: [
      binding({ id: 'expired-binding', agentId: 'expired-reviewer', tmuxPaneIndex: 2 }),
      binding({ id: 'idle-binding', agentId: 'idle-reviewer', tmuxPaneIndex: 3 })
    ],
    agents: [expired, idle],
    agentRoutingScores: new Map([['expired-reviewer', 3], ['idle-reviewer', 6]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selected?.agent.id, 'idle-reviewer')
  assert.equal(selected?.target, 'tns-codorq:1.3')
})

test('selectRoleReadyWakeCandidate excludes agents blocked by canonical dispatch diagnostics', () => {
  const task = { ...baseTask, status: 'ready_for_review', metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }
  const duplicate = agent({ id: 'duplicate-reviewer', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:00.000Z' })
  const clean = agent({ id: 'clean-reviewer', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:01.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: {} as any,
    bindings: [
      binding({ id: 'duplicate-binding', agentId: 'duplicate-reviewer', tmuxPaneIndex: 2 }),
      binding({ id: 'clean-binding', agentId: 'clean-reviewer', tmuxPaneIndex: 3 })
    ],
    agents: [duplicate, clean],
    agentRoutingScores: new Map([['duplicate-reviewer', 3], ['clean-reviewer', 6]]),
    occupiedAgentIds: new Set(),
    dispatchDiagnostics: new Map([
      ['duplicate-reviewer', { reason: 'duplicate_identity', details: 'duplicate active identity' }]
    ])
  })

  assert.equal(selected?.agent.id, 'clean-reviewer')
  assert.equal(selected?.target, 'tns-codorq:1.3')
})

test('selectRoleReadyWakeCandidate honors per-agent quota override: antigravity quotaBlocked:false is selectable, quotaBlocked:true is excluded (AC5)', () => {
  const task = { ...baseTask, status: 'ready_for_review', metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }

  // quotaBlocked:false overrides the antigravity family default -> selectable.
  const unblocked = agent({ id: 'ag-ok', family: 'antigravity', roles: ['reviewer'], metadata: { quotaBlocked: false } })
  const selectedUnblocked = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: {} as any,
    bindings: [binding({ id: 'ag-ok-binding', agentId: 'ag-ok', tmuxPaneIndex: 2 })],
    agents: [unblocked],
    agentRoutingScores: new Map([['ag-ok', 5]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selectedUnblocked?.agent.id, 'ag-ok', 'antigravity with quotaBlocked:false is selectable')

  // quotaBlocked:true excludes the antigravity agent; a SoD-clean reviewer wins instead.
  const blocked = agent({ id: 'ag-blocked', family: 'antigravity', roles: ['reviewer'], metadata: { quotaBlocked: true } })
  const reviewer = agent({ id: 'reviewer-1', family: 'codex', roles: ['reviewer'] })
  const selectedBlocked = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: {} as any,
    bindings: [
      binding({ id: 'ag-blocked-binding', agentId: 'ag-blocked', tmuxPaneIndex: 2 }),
      binding({ id: 'reviewer-binding', agentId: 'reviewer-1', tmuxPaneIndex: 3 })
    ],
    agents: [blocked, reviewer],
    agentRoutingScores: new Map([['ag-blocked', 5], ['reviewer-1', 3]]),
    occupiedAgentIds: new Set()
  })
  assert.equal(selectedBlocked?.agent.id, 'reviewer-1', 'antigravity with quotaBlocked:true is excluded from selection')
})

test('isAgentQuotaBlocked defaults every family to not-exhausted with no hardcoded list (d81badf1)', () => {
  const originalEnv = process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
  delete process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
  try {
    // No CODORQ_QUOTA_EXHAUSTED_FAMILIES configured: a fresh antigravity/gemini
    // agent with no quota evidence is dispatchable by default, same as any family.
    assert.equal(isAgentQuotaBlocked(agent({ family: 'antigravity', metadata: {} })), false)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'gemini', metadata: {} })), false)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'claude', metadata: {} })), false)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'codex', metadata: {} })), false)
  } finally {
    if (originalEnv === undefined) delete process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
    else process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES = originalEnv
  }
})

test('isAgentQuotaBlocked is model-family aware: explicit override wins over configured family default (AC5)', () => {
  const originalEnv = process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
  process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES = 'antigravity,gemini'
  try {
    // Operator-configured family default: antigravity/gemini are exhausted, claude/codex are not.
    assert.equal(isAgentQuotaBlocked(agent({ family: 'antigravity', metadata: {} })), true)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'gemini', metadata: {} })), true)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'claude', metadata: {} })), false)
    assert.equal(isAgentQuotaBlocked(agent({ family: 'codex', metadata: {} })), false)

    // Explicit per-agent override wins both ways.
    assert.equal(
      isAgentQuotaBlocked(agent({ family: 'antigravity', metadata: { quotaBlocked: false } })),
      false,
      'an Antigravity agent whose model bucket still has quota stays dispatchable'
    )
    assert.equal(
      isAgentQuotaBlocked(agent({ family: 'claude', metadata: { quotaBlocked: true } })),
      true,
      'any agent can be explicitly marked quota-blocked'
    )
  } finally {
    if (originalEnv === undefined) delete process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES
    else process.env.CODORQ_QUOTA_EXHAUSTED_FAMILIES = originalEnv
  }
})

test('resolveSodExcludedFamilies only falls back to family when agent-level SoD is unavailable', () => {
  const devClaude = agent({ id: 'dev-claude', family: 'claude', roles: ['dev'] })
  const revCodex = agent({ id: 'rev-codex', family: 'codex', roles: ['reviewer'] })

  const reviewTask = { status: 'ready_for_review', metadata: { lastImplementerAgentId: 'dev-claude' } } as any
  const reviewExcluded = resolveSodExcludedFamilies(reviewTask, [devClaude, revCodex])
  assert.equal(reviewExcluded.has('claude'), false, 'agent-level implementer evidence must not exclude the whole family')
  assert.equal(reviewExcluded.has('codex'), false)

  const qaTask = { status: 'ready_for_qa', metadata: { lastImplementerAgentId: 'dev-claude', lastReviewerAgentId: 'rev-codex' } } as any
  const qaExcluded = resolveSodExcludedFamilies(qaTask, [devClaude, revCodex])
  assert.equal(qaExcluded.has('claude'), false, 'agent-level implementer evidence must not exclude the whole family')
  assert.equal(qaExcluded.has('codex'), false, 'agent-level reviewer evidence must not exclude the whole family')

  const legacyQaTask = { status: 'ready_for_qa', metadata: { implementerFamily: 'claude', reviewerFamily: 'codex' } } as any
  const legacyExcluded = resolveSodExcludedFamilies(legacyQaTask, [devClaude, revCodex])
  assert.equal(legacyExcluded.has('claude'), true, 'legacy implementer family is still excluded')
  assert.equal(legacyExcluded.has('codex'), true, 'legacy reviewer family is still excluded')

  const readyTask = { status: 'ready', metadata: { lastImplementerAgentId: 'dev-claude' } } as any
  assert.equal(resolveSodExcludedFamilies(readyTask, [devClaude]).size, 0, 'no SoD exclusion for fresh dev-ready work')
})

test('selectRoleReadyWakeCandidate keeps same-family distinct reviewer eligible on review handoff', () => {
  const task = {
    ...baseTask,
    id: 'task-rfr',
    status: 'ready_for_review',
    metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'], lastImplementerAgentId: 'dev-claude' }
  }
  const devClaude = agent({ id: 'dev-claude', family: 'claude', roles: ['dev'] })
  const revClaude = agent({ id: 'rev-claude', family: 'claude', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:01.000Z' })
  const revCodex = agent({ id: 'rev-codex', family: 'codex', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:02.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: { leadAgentId: null } as any,
    bindings: [
      binding({ id: 'b-claude', agentId: 'rev-claude', tmuxPaneIndex: 1 }),
      binding({ id: 'b-codex', agentId: 'rev-codex', tmuxPaneIndex: 2 })
    ],
    agents: [devClaude, revClaude, revCodex],
    // The same-family reviewer is not the implementer, so agent-level SoD allows it.
    agentRoutingScores: new Map([['rev-claude', 5], ['rev-codex', 3]]),
    occupiedAgentIds: new Set()
  })

  assert.notEqual(selected?.agent.id, 'dev-claude')
  assert.ok(['rev-claude', 'rev-codex'].includes(selected?.agent.id || ''))
})

test('selectRoleReadyWakeCandidate permits review when only a same-family distinct reviewer is available', () => {
  const task = {
    ...baseTask,
    id: 'task-rfr-blocked',
    status: 'ready_for_review',
    metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'], lastImplementerAgentId: 'dev-claude' }
  }
  const devClaude = agent({ id: 'dev-claude', family: 'claude', roles: ['dev'] })
  const revClaude = agent({ id: 'rev-claude', family: 'claude', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:01.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: { leadAgentId: null } as any,
    bindings: [binding({ id: 'b-claude', agentId: 'rev-claude', tmuxPaneIndex: 1 })],
    agents: [devClaude, revClaude],
    agentRoutingScores: new Map([['rev-claude', 5]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selected?.agent.id, 'rev-claude')
})

test('selectRoleReadyWakeCandidate permits same-family distinct QA on QA handoff', () => {
  const task = {
    ...baseTask,
    id: 'task-rfq',
    status: 'ready_for_qa',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['qa'],
      lastImplementerAgentId: 'dev-claude',
      lastReviewerAgentId: 'rev-codex'
    }
  }
  const devClaude = agent({ id: 'dev-claude', family: 'claude', roles: ['dev'] })
  const revCodex = agent({ id: 'rev-codex', family: 'codex', roles: ['reviewer'] })
  const qaClaude = agent({ id: 'qa-claude', family: 'claude', roles: ['qa'], registeredAt: '2026-06-05T00:00:01.000Z' })
  const qaCodex = agent({ id: 'qa-codex', family: 'codex', roles: ['qa'], registeredAt: '2026-06-05T00:00:02.000Z' })
  const qaClean = agent({ id: 'qa-clean', family: 'opencode', roles: ['qa'], registeredAt: '2026-06-05T00:00:03.000Z' })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: { leadAgentId: null } as any,
    bindings: [
      binding({ id: 'b-qc', agentId: 'qa-claude', tmuxPaneIndex: 1 }),
      binding({ id: 'b-qx', agentId: 'qa-codex', tmuxPaneIndex: 2 }),
      binding({ id: 'b-qk', agentId: 'qa-clean', tmuxPaneIndex: 3 })
    ],
    agents: [devClaude, revCodex, qaClaude, qaCodex, qaClean],
    // Same-family QA agents are distinct from implementer/reviewer, so the best score wins.
    agentRoutingScores: new Map([['qa-claude', 5], ['qa-codex', 5], ['qa-clean', 1]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selected?.agent.id, 'qa-claude')
})

test('selectRoleReadyWakeCandidate excludes exact routing last-agent SoD matches', () => {
  const reviewTask = {
    ...baseTask,
    id: 'task-routing-rfr',
    status: 'ready_for_review',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['reviewer'],
      routing: { lastImplementerAgentId: 'dev-reviewer' }
    }
  }
  const devReviewer = agent({ id: 'dev-reviewer', family: 'codex', roles: ['dev', 'reviewer'], registeredAt: '2026-06-05T00:00:01.000Z' })
  const cleanReviewer = agent({ id: 'clean-reviewer', family: 'codex', roles: ['reviewer'], registeredAt: '2026-06-05T00:00:02.000Z' })

  const selectedReview = selectRoleReadyWakeCandidate({
    task: reviewTask as any,
    graph: graph([reviewTask]),
    workspace: { leadAgentId: null } as any,
    bindings: [
      binding({ id: 'b-dev-reviewer', agentId: 'dev-reviewer', tmuxPaneIndex: 1 }),
      binding({ id: 'b-clean-reviewer', agentId: 'clean-reviewer', tmuxPaneIndex: 2 })
    ],
    agents: [devReviewer, cleanReviewer],
    agentRoutingScores: new Map([['dev-reviewer', 3], ['clean-reviewer', 6]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selectedReview?.agent.id, 'clean-reviewer')

  const qaTask = {
    ...baseTask,
    id: 'task-routing-rfq',
    status: 'ready_for_qa',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['qa'],
      routing: {
        lastImplementerAgentId: 'dev-reviewer',
        lastReviewerAgentId: 'reviewer-qa'
      }
    }
  }
  const reviewerQa = agent({ id: 'reviewer-qa', family: 'claude', roles: ['reviewer', 'qa'], registeredAt: '2026-06-05T00:00:01.000Z' })
  const cleanQa = agent({ id: 'clean-qa', family: 'claude', roles: ['qa'], registeredAt: '2026-06-05T00:00:02.000Z' })

  const selectedQa = selectRoleReadyWakeCandidate({
    task: qaTask as any,
    graph: graph([qaTask]),
    workspace: { leadAgentId: null } as any,
    bindings: [
      binding({ id: 'b-reviewer-qa', agentId: 'reviewer-qa', tmuxPaneIndex: 1 }),
      binding({ id: 'b-clean-qa', agentId: 'clean-qa', tmuxPaneIndex: 2 })
    ],
    agents: [reviewerQa, cleanQa],
    agentRoutingScores: new Map([['reviewer-qa', 3], ['clean-qa', 6]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selectedQa?.agent.id, 'clean-qa')
})

test('lead work activity is independent of binding and session liveness', () => {
  const now = 1717670000000
  const recent = new Date(now - 5000).toISOString()
  const stale = new Date(now - 120000).toISOString()
  const binding = { lastHeartbeatAt: recent, updatedAt: recent }
  assert.equal(isLeadActiveRecently(binding, { lastHeartbeatAt: recent }, 10000, 60000, now), false)
  assert.equal(isLeadActiveRecently(binding, { lastHeartbeatAt: recent, metadata: { lastWorkActivityAt: stale } }, 10000, 60000, now), false)
  assert.equal(isLeadActiveRecently(null, { lastHeartbeatAt: stale, metadata: { lastWorkActivityAt: recent } }, 10000, 60000, now), true)
  for (const invalid of ['invalid', new Date(now + 1000).toISOString()]) {
    assert.equal(isLeadActiveRecently(binding, { metadata: { lastWorkActivityAt: invalid } }, 10000, 60000, now), false)
  }
})

test('selectRoleReadyWakeCandidate selects non-terminal agent without terminal binding', () => {
  const task = { ...baseTask, metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] } }
  const manualAgent = agent({
    id: 'agent-manual',
    family: 'claude',
    roles: ['dev'],
    metadata: { terminalMode: 'manual' }
  })

  const selected = selectRoleReadyWakeCandidate({
    task: task as any,
    graph: graph([task]),
    workspace: { leadAgentId: null } as any,
    bindings: [], // no bindings!
    agents: [manualAgent],
    agentRoutingScores: new Map([['agent-manual', 5]]),
    occupiedAgentIds: new Set()
  })

  assert.equal(selected?.agent.id, 'agent-manual')
  assert.equal(selected?.binding, undefined)
  assert.equal(selected?.target, undefined)
})

test('hasRecentAssignedClaimSuppression applies exponential backoff based on wakeBackoff consecutiveNoOpCount', () => {
  const metadataWithNoBackoff = {
    assignedClaim: {
      state: 'waking',
      lastActionAt: new Date(Date.now() - 150000).toISOString()
    }
  }
  assert.equal(hasRecentAssignedClaimSuppression(metadataWithNoBackoff, { cooldownMs: 120000 }), false)

  const metadataWithBackoff1 = {
    assignedClaim: {
      state: 'waking',
      lastActionAt: new Date(Date.now() - 150000).toISOString()
    },
    wakeBackoff: {
      consecutiveNoOpCount: 2
    }
  }
  assert.equal(hasRecentAssignedClaimSuppression(metadataWithBackoff1, { cooldownMs: 120000 }), true)

  const metadataWithBackoff1Older = {
    assignedClaim: {
      state: 'waking',
      lastActionAt: new Date(Date.now() - 270000).toISOString()
    },
    wakeBackoff: {
      consecutiveNoOpCount: 2
    }
  }
  assert.equal(hasRecentAssignedClaimSuppression(metadataWithBackoff1Older, { cooldownMs: 120000 }), false)
})

test('agentHasActionableWakeWork respects SoD boundaries', () => {
  const sodTask = {
    ...baseTask,
    status: 'ready_for_review',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['reviewer'],
      routing: { lastImplementerAgentId: 'agent-1' }
    }
  }
  
  const testAgent = agent({ id: 'agent-1', roles: ['reviewer'] })
  const occupied = new Set<string>()

  assert.equal(agentHasActionableWakeWork(graph([sodTask]), testAgent, occupied), false)
  const ownReview = {
    ...sodTask,
    metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'], lastImplementerAgentId: 'agent-1' }
  }
  assert.equal(agentHasActionableWakeWork(graph([ownReview]), testAgent, occupied, new Set(['agent-1'])), false)

  const devTask = {
    ...baseTask,
    status: 'ready',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['dev']
    }
  }
  const testAgentDev = agent({ id: 'agent-1', roles: ['dev'] })
  assert.equal(agentHasActionableWakeWork(graph([devTask]), testAgentDev, occupied), true)
})

test('role-attention eligibility follows role queue pins, SoD, dependency and release gates', () => {
  const reviewer = agent({ roles: ['reviewer'] })
  const dev = agent({ roles: ['dev'] })
  const liveIds = new Set(['agent-1', 'agent-2'])
  const review = { ...baseTask, status: 'ready_for_review', metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }
  const ready = { ...baseTask, metadata: { workspaceId: 'ws-1', requiredRoles: ['dev'] } }

  const cases = [
    { task: { ...review, metadata: { ...review.metadata, routing: { assignedAgentId: 'agent-2' } } }, candidate: reviewer },
    { task: { ...review, metadata: { ...review.metadata, execution: { history: [{ to: 'ready_for_review', actorAgentId: 'agent-1', actorFamily: 'claude' }] } } }, candidate: reviewer },
    { task: { ...review, metadata: { ...review.metadata, implementerFamily: 'claude' } }, candidate: reviewer },
    { task: { ...ready, blockedBy: ['dependency'] }, candidate: dev },
    { task: { ...ready, releaseExecutionMode: 'planning_only' }, candidate: dev },
    { task: { ...ready, status: 'blocked' }, candidate: dev }
  ]
  for (const { task, candidate } of cases) {
    assert.equal(agentHasActionableWakeWork(graph([task]), candidate, new Set(), liveIds), false, JSON.stringify(task))
  }

  const stalePin = { ...ready, metadata: { ...ready.metadata, routing: { assignedAgentId: 'agent-2' } } }
  assert.equal(agentHasActionableWakeWork(graph([stalePin]), dev, new Set(), new Set(['agent-1'])), true)
})


// Finding dbfe822a: recovery previously received occupiedAgentIdsFromGraph, which excludes
// changes_required. The observed live stall hit an implementer whose task sat in exactly that
// status, so the recovery would have skipped the incident it exists to close.
test('agentIdsHoldingRecoverableWorkFromGraph covers rework lanes via the implementation pin', () => {
  // This is task 1d28bd50's own routing shape at the moment it stalled: no top-level
  // metadata.assignedAgentId, ownership carried only by routing.implementationAssignedAgentId,
  // alongside reviewer and QA pins that must NOT be read as implementation ownership.
  const reworkPinnedOnly = {
    ...baseTask,
    id: 'rework-pinned',
    status: 'changes_required',
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['dev'],
      routing: {
        implementationAssignedAgentId: 'claude-codorq-runtime-521',
        implementationAssignedDisplayName: 'cl-codorq-gamma',
        reviewerAgentId: 'codex-codorq-runtime-208',
        qaAssignedAgentId: 'antigravity-codorq-runtime-60'
      },
      lastImplementerAgentId: 'claude-codorq-runtime-521'
    }
  }
  const holders = agentIdsHoldingRecoverableWorkFromGraph(graph([
    { ...baseTask, id: 'active', status: 'in_progress', metadata: { assignedAgentId: 'busy' } },
    reworkPinnedOnly,
    { ...baseTask, id: 'rework-flat', status: 'changes_required', metadata: { assignedAgentId: 'flatOwner' } },
    { ...baseTask, id: 'qa-failed', status: 'qa_failed', metadata: { routing: { implementationAssignedAgentId: 'qaFailOwner' } } },
    { ...baseTask, id: 'rework-unowned', status: 'changes_required', metadata: {} },
    { ...baseTask, id: 'backlog', status: 'ready', metadata: { routing: { implementationAssignedAgentId: 'idleBacklog' } } },
    { ...baseTask, id: 'blocked', status: 'blocked', metadata: { assignedAgentId: 'waiting' } }
  ]) as any)

  assert.ok(holders.has('busy'))
  assert.ok(holders.has('claude-codorq-runtime-521'))
  assert.ok(holders.has('flatOwner'))
  assert.ok(holders.has('qaFailOwner'))
  // Reviewer/QA lane ids are not implementation ownership.
  assert.equal(holders.has('codex-codorq-runtime-208'), false)
  assert.equal(holders.has('antigravity-codorq-runtime-60'), false)
  // Backlog nobody is mid-turn on stays out, so idle panes are still never touched (AC4).
  assert.equal(holders.has('idleBacklog'), false)
  assert.equal(holders.has('waiting'), false)
  assert.equal(holders.size, 4)
})

test('selectRoleReadyWakeCandidate keeps an exceptional-use model out of routine routing but honours an explicit pin', () => {
  const astra = agent({
    id: 'cx-astra',
    family: 'codex',
    model: 'gpt-6-astra',
    registeredAt: '2026-06-05T00:00:00.000Z'
  })
  // Capable of the complexity-4 task and cheaper, so the cost rule already prefers it here; the
  // Astra-only cases below are what prove the fence.
  const cheap = agent({
    id: 'cx-mini',
    family: 'codex',
    model: 'gpt-5.4-mini',
    registeredAt: '2026-06-05T00:00:01.000Z'
  })
  const bindings = [
    binding({ id: 'astra-binding', agentId: 'cx-astra', tmuxPaneIndex: 1 }),
    binding({ id: 'mini-binding', agentId: 'cx-mini', tmuxPaneIndex: 2 })
  ]
  const scores = new Map([['cx-astra', 6], ['cx-mini', 4]])

  const routine = { ...baseTask, complexity: 4 }
  assert.equal(
    selectRoleReadyWakeCandidate({
      task: routine as any,
      graph: graph([routine]),
      workspace: null,
      bindings,
      agents: [astra, cheap],
      agentRoutingScores: scores,
      occupiedAgentIds: new Set()
    })?.agent.id,
    'cx-mini',
    'routine work must fall through to the cheaper lane instead of the exceptional-use model'
  )

  const routineAstraOnly = { ...baseTask, id: 'task-astra-only', complexity: 3 }
  assert.equal(
    selectRoleReadyWakeCandidate({
      task: routineAstraOnly as any,
      graph: graph([routineAstraOnly]),
      workspace: null,
      bindings: [bindings[0]],
      agents: [astra],
      agentRoutingScores: scores,
      occupiedAgentIds: new Set()
    }),
    null,
    'routine work waits rather than waking the exceptional-use model as the only candidate'
  )

  const hardest = { ...baseTask, id: 'task-hard', complexity: 5 }
  assert.equal(
    selectRoleReadyWakeCandidate({
      task: hardest as any,
      graph: graph([hardest]),
      workspace: null,
      bindings: [bindings[0]],
      agents: [astra],
      agentRoutingScores: scores,
      occupiedAgentIds: new Set()
    })?.agent.id,
    'cx-astra',
    'complexity-5 work may still reach the exceptional-use model'
  )

  const pinned = {
    ...baseTask,
    id: 'task-pinned',
    complexity: 2,
    metadata: {
      workspaceId: 'ws-1',
      requiredRoles: ['dev'],
      routing: { implementationAssignedAgentId: 'cx-astra' }
    }
  }
  assert.equal(
    selectRoleReadyWakeCandidate({
      task: pinned as any,
      graph: graph([pinned]),
      workspace: null,
      bindings,
      agents: [astra, cheap],
      agentRoutingScores: scores,
      occupiedAgentIds: new Set()
    })?.agent.id,
    'cx-astra',
    'an explicit lead/operator pin still reaches the exceptional-use model at low complexity'
  )
})

test('selectRoleReadyWakeCandidate fences Claude Fable out of routine routing under every shipped spelling', () => {
  // Task 83afe3a9: the fence listed Astra alone, so switching a live Claude agent to Fable left
  // the most expensive model taking ordinary work. The spellings matter because Fable ships as
  // several ids at once and a missed one fails open.
  for (const model of ['claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-1[1m]']) {
    const fable = agent({
      id: 'cl-fable',
      family: 'claude',
      model,
      registeredAt: '2026-06-05T00:00:00.000Z'
    })
    // Registered later, so the tie-break would hand the task to Fable unless the fence intervenes.
    const routine = agent({
      id: 'cl-opus',
      family: 'claude',
      model: 'claude-opus-5',
      registeredAt: '2026-06-05T00:00:01.000Z'
    })
    const bindings = [
      binding({ id: 'fable-binding', agentId: 'cl-fable', tmuxPaneIndex: 1 }),
      binding({ id: 'opus-binding', agentId: 'cl-opus', tmuxPaneIndex: 2 })
    ]
    const scores = new Map([['cl-fable', 6], ['cl-opus', 5]])

    const ordinary = { ...baseTask, id: `task-routine-${model}`, complexity: 4 }
    assert.equal(
      selectRoleReadyWakeCandidate({
        task: ordinary as any,
        graph: graph([ordinary]),
        workspace: null,
        bindings,
        agents: [fable, routine],
        agentRoutingScores: scores,
        occupiedAgentIds: new Set()
      })?.agent.id,
      'cl-opus',
      `${model}: routine work must fall through to the cheaper Claude lane`
    )

    const fableOnly = { ...baseTask, id: `task-fable-only-${model}`, complexity: 3 }
    assert.equal(
      selectRoleReadyWakeCandidate({
        task: fableOnly as any,
        graph: graph([fableOnly]),
        workspace: null,
        bindings: [bindings[0]],
        agents: [fable],
        agentRoutingScores: scores,
        occupiedAgentIds: new Set()
      }),
      null,
      `${model}: routine work waits rather than waking Fable as the only candidate`
    )

    const hardest = { ...baseTask, id: `task-hard-${model}`, complexity: 5 }
    assert.equal(
      selectRoleReadyWakeCandidate({
        task: hardest as any,
        graph: graph([hardest]),
        workspace: null,
        bindings: [bindings[0]],
        agents: [fable],
        agentRoutingScores: scores,
        occupiedAgentIds: new Set()
      })?.agent.id,
      'cl-fable',
      `${model}: complexity-5 work may still reach Fable`
    )

    const pinned = {
      ...baseTask,
      id: `task-pinned-${model}`,
      complexity: 2,
      metadata: {
        workspaceId: 'ws-1',
        requiredRoles: ['dev'],
        routing: { implementationAssignedAgentId: 'cl-fable' }
      }
    }
    assert.equal(
      selectRoleReadyWakeCandidate({
        task: pinned as any,
        graph: graph([pinned]),
        workspace: null,
        bindings,
        agents: [fable, routine],
        agentRoutingScores: scores,
        occupiedAgentIds: new Set()
      })?.agent.id,
      'cl-fable',
      `${model}: an explicit lead/operator pin still reaches Fable at low complexity`
    )
  }
})

test('selectRoleReadyWakeCandidate applies the Antigravity exceptional-use fence across picker and CLI spellings', () => {
  const ordinary = { ...baseTask, complexity: 4 }
  const pinned = {
    ...ordinary,
    metadata: { ...ordinary.metadata, routing: { implementationAssignedAgentId: 'picker-agent' } }
  }
  const hydrogen = agent({ id: 'hydrogen', family: 'antigravity', model: 'gemini-4-hydrogen-high' })
  const select = (task: typeof ordinary, model: string, { alternative = false, family = 'antigravity' } = {}) =>
    selectRoleReadyWakeCandidate({
      task: task as any,
      graph: graph([task]),
      workspace: null,
      bindings: [
        binding({ id: 'picker-binding', agentId: 'picker-agent', tmuxPaneIndex: 1 }),
        ...(alternative ? [binding({ id: 'hydrogen-binding', agentId: 'hydrogen', tmuxPaneIndex: 2 })] : [])
      ],
      agents: [agent({ id: 'picker-agent', family, model }), ...(alternative ? [hydrogen] : [])],
      agentRoutingScores: new Map([['picker-agent', 6], ['hydrogen', 6]]),
      occupiedAgentIds: new Set()
    })?.agent.id

  for (const model of [
    'Gemini 4 Neon (Extra)', 'gemini-4-neon-xhigh',
    'Gemini 4 Carbon (High)', 'gemini-4-carbon-high',
    'Orchestrator (Neon)', 'gemini-pro-orchestrator-neon',
    'Orchestrator (Carbon)', 'gemini-pro-orchestrator',
    'Orchestrator'
  ]) {
    assert.equal(select(ordinary, model), undefined, model)
    assert.equal(select(ordinary, model, { alternative: true }), 'hydrogen', model)
    assert.equal(select({ ...ordinary, complexity: 5 }, model), 'picker-agent', model)
    assert.equal(select(pinned, model, { alternative: true }), 'picker-agent', model)
  }
  for (const model of [
    'Gemini 4 Hydrogen (Extra)', 'gemini-4-hydrogen-high',
    'Gemini 4 Argon (High)', 'gemini-4-argon-high',
    'Orchestrator (Argon)', 'gemini-pro-orchestrator-g1-pro'
  ]) {
    assert.equal(select(ordinary, model), 'picker-agent', model)
  }
  assert.equal(select(ordinary, 'Orchestrator', { family: 'opencode' }), 'picker-agent')
})

test('selectRoleReadyWakeCandidate leaves non-Fable Claude models in routine routing', () => {
  // Guards the other half of the fence: the prefix must not swallow sibling Claude lanes.
  const opus = agent({
    id: 'cl-opus-only',
    family: 'claude',
    model: 'claude-opus-5[1m]',
    registeredAt: '2026-06-05T00:00:00.000Z'
  })
  const routine = { ...baseTask, id: 'task-opus-routine', complexity: 3 }
  assert.equal(
    selectRoleReadyWakeCandidate({
      task: routine as any,
      graph: graph([routine]),
      workspace: null,
      bindings: [binding({ id: 'opus-only-binding', agentId: 'cl-opus-only', tmuxPaneIndex: 1 })],
      agents: [opus],
      agentRoutingScores: new Map([['cl-opus-only', 5]]),
      occupiedAgentIds: new Set()
    })?.agent.id,
    'cl-opus-only',
    'a non-Fable Claude model must still take routine work as the only candidate'
  )
})

test('selectRoleReadyWakeCandidate routes to the cheapest capable agent, falls back upward, and never below the task complexity (task c920f735)', () => {
  // Finding bbc82e6c: the rule is general, not an Opus exception. Tier tracks cost, so among
  // eligible agents whose tier covers the task the lowest tier wins, and a more expensive capable
  // agent is the fallback when the cheaper one is busy, unbound, underqualified or excluded.
  const opus = agent({ id: 'cl-opus-55', family: 'claude', model: 'claude-opus-5-5[1m]', registeredAt: '2026-06-05T00:00:00.000Z' })
  const sol = agent({ id: 'cx-sol', family: 'codex', model: 'gpt-6-sol', registeredAt: '2026-06-05T00:00:01.000Z' })
  const luna = agent({ id: 'cx-luna', family: 'codex', model: 'gpt-6-luna', registeredAt: '2026-06-05T00:00:02.000Z' })
  const haiku = agent({ id: 'cl-haiku', family: 'claude', model: 'claude-haiku-4-5', registeredAt: '2026-06-05T00:00:03.000Z' })
  const astra = agent({ id: 'cx-astra', family: 'codex', model: 'gpt-6-astra', registeredAt: '2026-06-05T00:00:04.000Z' })
  const all = [opus, sol, luna, haiku, astra]
  const bindings = all.map((entry, index) => binding({ id: `${entry.id}-binding`, agentId: entry.id, tmuxPaneIndex: index + 1 }))
  const scores = new Map([['cl-opus-55', 6], ['cx-sol', 5], ['cx-luna', 4], ['cl-haiku', 1], ['cx-astra', 6]])
  const pick = (complexity: number, options: { agents?: typeof all; occupied?: string[]; bindings?: typeof bindings; metadata?: Record<string, unknown>; refusals?: Map<string, string> } = {}) => {
    const task = { ...baseTask, id: `task-${complexity}-${Math.random()}`, complexity, ...(options.metadata ? { metadata: options.metadata } : {}) }
    return selectRoleReadyWakeCandidate({
      task: task as any,
      graph: graph([task]),
      workspace: null,
      bindings: options.bindings ?? bindings,
      agents: options.agents ?? all,
      agentRoutingScores: scores,
      occupiedAgentIds: new Set(options.occupied ?? []),
      refusals: options.refusals
    })?.agent.id ?? null
  }

  assert.equal(pick(3), 'cx-luna', 'the cheapest capable agent wins ordinary work')
  assert.equal(pick(1), 'cl-haiku', 'a tier that exactly covers the task is cheapest')
  assert.equal(pick(3, { occupied: ['cx-luna'] }), 'cx-sol', 'the next capable tier up is the fallback')
  assert.equal(pick(3, { occupied: ['cx-luna', 'cx-sol'] }), 'cl-opus-55', 'Opus 5.5 takes routine work when no cheaper capable agent is free')
  assert.equal(
    pick(3, { bindings: bindings.filter((entry) => entry.agentId !== 'cx-luna' && entry.agentId !== 'cx-sol') }),
    'cl-opus-55',
    'an unbound cheaper agent does not strand the task'
  )
  // The test plan's "never select an incapable agent": with every capable agent busy the task
  // waits, and the refusal names why, instead of landing on an underqualified model.
  const refusals = new Map<string, string>()
  assert.equal(pick(4, { occupied: ['cx-luna', 'cx-sol', 'cl-opus-55'], refusals }), null, 'no underqualified last resort')
  assert.equal(refusals.get('cl-haiku'), 'capability_below_task_complexity')
  const haikuPin = { routing: { implementationAssignedAgentId: 'cl-haiku' } }
  assert.equal(
    pick(4, { agents: [haiku], metadata: { ...baseTask.metadata, ...haikuPin } }),
    null,
    'a routine lane pin does not bypass the floor (task 545f9b3e)'
  )
  assert.equal(
    pick(4, {
      agents: [haiku],
      metadata: {
        ...baseTask.metadata,
        ...haikuPin,
        capabilityFloorOverride: { agentId: 'cl-haiku', authorizedBy: 'operator', reason: 'approved mechanical run' }
      }
    }),
    'cl-haiku',
    'only an explicit capabilityFloorOverride naming the agent lets it through'
  )
  assert.equal(pick(4, { agents: [haiku, opus] }), 'cl-opus-55', 'a capable agent beats a cheaper underqualified one')
  assert.equal(pick(3, { agents: [astra] }), null, 'the approved Astra absolute fence is unchanged')
  assert.equal(
    pick(3, { metadata: { workspaceId: 'ws-1', requiredRoles: ['reviewer'] } }),
    null,
    'role-ineligible agents are never selected, whatever their cost'
  )
})

test('a prior-stage claim does not suppress the next-stage QA wake, but a same-stage claim still does (f83b1e7b)', () => {
  // Shape of the 2026-10-04 incident: the reviewer's tracking claim (deadline +120s) outlived the
  // review stage and the scheduler refused QA with recent_assigned_claim_suppression.
  const nowMs = Date.parse('2026-10-04T17:24:36.241Z')
  const reviewerClaim = {
    agentId: 'reviewer-1',
    status: 'review_in_progress',
    observedAt: '2026-10-04T17:23:17.993Z',
    deadlineAt: '2026-10-04T17:25:17.993Z',
    retries: 0,
    lastActionAt: null,
    state: 'tracking'
  }
  const qaReady = {
    ...baseTask,
    status: 'ready_for_qa',
    metadata: { ...baseTask.metadata, requiredRoles: ['qa'], assignedClaim: reviewerClaim }
  }
  const qaAgent = agent({ id: 'qa-1', roles: ['qa'], displayName: 'qa-one' })
  const input = {
    task: qaReady as any,
    graph: graph([qaReady]),
    workspace: null,
    bindings: [binding({ agentId: 'qa-1' })],
    agents: [qaAgent],
    agentRoutingScores: new Map([['qa-1', 3]]),
    occupiedAgentIds: new Set<string>(),
    nowMs,
    cooldownMs: 120_000,
    refusals: new Map<string, string>()
  }
  assert.equal(hasRecentAssignedClaimSuppression(qaReady.metadata, { nowMs, cooldownMs: 120_000, status: 'ready_for_qa' }), false)
  assert.equal(selectRoleReadyWakeCandidate(input)?.agent.id, 'qa-1', `QA must not wait out the reviewer claim: ${JSON.stringify([...input.refusals])}`)

  // Legacy claims carry no status: the claim still only binds while its agent is the lane pin.
  const legacyClaim = { ...reviewerClaim, status: undefined }
  assert.equal(hasRecentAssignedClaimSuppression({ ...qaReady.metadata, assignedClaim: legacyClaim }, { nowMs, cooldownMs: 120_000, status: 'ready_for_qa' }), false)

  // Same stage, same pinned agent: duplicate-claim protection is unchanged.
  const sameStage = { ...qaReady.metadata, assignedAgentId: 'qa-1', assignedClaim: { ...reviewerClaim, agentId: 'qa-1', status: 'ready_for_qa' } }
  assert.equal(hasRecentAssignedClaimSuppression(sameStage, { nowMs, cooldownMs: 120_000, status: 'ready_for_qa' }), true)
})

test('selectRoleReadyWakeCandidate honors operator-designated Fable PR reviewers per aspect in the same workspace (23aa8208)', async () => {
  const { buildOperatorPrReviewAuthorization, stripSelfAssertedPrReviewAuthorization } = await import('../src/core/pr-reviewer-authorization.js')
  const acmeLedger = { id: 'acme-ledger', title: 'Acme Ledger', namespace: 'work', paths: ['/tmp/alg'], status: 'active' as const, leadState: 'locked' as const, createdAt: '2026-06-05T00:00:00.000Z', updatedAt: '2026-06-05T00:00:00.000Z' }
  const makeReviewer = (id: string, aspect: string, extraRoles: string[] = []) => agent({
    id,
    workspaceId: 'acme-ledger',
    family: 'claude',
    model: 'claude-fable-5-1',
    roles: ['reviewer', ...extraRoles] as any,
    metadata: {
      prReviewAuthorization: buildOperatorPrReviewAuthorization({
        workspaceId: 'acme-ledger',
        roles: ['reviewer', ...extraRoles],
        aspects: [aspect]
      })
    }
  })

  const revCorrectness = makeReviewer('fable-a', 'correctness')
  const revIntegration = makeReviewer('fable-b', 'integration')
  const revSecurity = makeReviewer('fable-c', 'security', ['dev', 'qa'])
  const selfDeclared = agent({
    id: 'fable-self',
    workspaceId: 'acme-ledger',
    family: 'claude',
    model: 'claude-fable-5-1',
    roles: ['reviewer'],
    metadata: stripSelfAssertedPrReviewAuthorization({
      prReviewAuthorization: { workspaceId: 'acme-ledger', aspects: ['*'], designatedBy: 'operator', source: 'operator_web' }
    })
  })
  const agents = [revCorrectness, revIntegration, revSecurity, selfDeclared]
  const bindings = agents.map((a, idx) => binding({ id: `b-${a.id}`, agentId: a.id, workspaceId: 'acme-ledger', tmuxPaneIndex: idx + 1 }))
  const scores = new Map(agents.map((a) => [a.id, 6]))

  const prTask = (id: string, aspect: string, extraMeta: Record<string, unknown> = {}) => ({
    ...baseTask,
    id,
    status: 'ready_for_review' as const,
    complexity: 2,
    metadata: {
      workspaceId: 'acme-ledger',
      kind: 'pr_review',
      prReviewAspect: aspect,
      requiredRoles: ['reviewer'],
      ...extraMeta
    }
  })

  // Each designated reviewer matches only their approved PR-review aspect at complexity < 5.
  for (const [aspect, expectedId] of [['correctness', 'fable-a'], ['integration', 'fable-b'], ['security', 'fable-c']] as const) {
    const t = prTask(`pr-${aspect}`, aspect)
    const refusals = new Map<string, string>()
    const selected = selectRoleReadyWakeCandidate({
      task: t as any,
      graph: graph([t]),
      workspace: acmeLedger as any,
      bindings,
      agents,
      agentRoutingScores: scores,
      occupiedAgentIds: new Set(),
      refusals
    })
    assert.equal(selected?.agent.id, expectedId, `${aspect} should select ${expectedId}`)
    assert.match(selected?.exceptionalUseAuthorizationReason ?? '', /operator-authorized PR reviewer/)
    assert.equal(refusals.get('fable-self'), 'exceptional_use_model_cost_fence')
  }

  // Wrong aspect, other workspace, dev stage, and QA stage stay fenced.
  const wrongAspectRefusals = new Map<string, string>()
  assert.equal(selectRoleReadyWakeCandidate({
    task: prTask('pr-docs', 'docs') as any,
    graph: graph([prTask('pr-docs', 'docs')]),
    workspace: acmeLedger as any,
    bindings,
    agents: [revCorrectness],
    agentRoutingScores: scores,
    occupiedAgentIds: new Set(),
    refusals: wrongAspectRefusals
  }), null)
  assert.equal(wrongAspectRefusals.get('fable-a'), 'exceptional_use_model_cost_fence')

  const otherWsTask = prTask('pr-other-ws', 'correctness', { workspaceId: 'other-ws' })
  assert.equal(selectRoleReadyWakeCandidate({
    task: otherWsTask as any,
    graph: graph([otherWsTask]),
    workspace: { ...acmeLedger, id: 'other-ws' } as any,
    bindings,
    agents: [revCorrectness],
    agentRoutingScores: scores,
    occupiedAgentIds: new Set()
  }), null)

  for (const [status, requiredRoles] of [['ready', ['dev']], ['ready_for_qa', ['qa']]] as const) {
    const nonReview = {
      ...baseTask,
      id: `non-review-${status}`,
      status,
      complexity: 2,
      metadata: { workspaceId: 'acme-ledger', kind: 'pr_review', prReviewAspect: 'security', requiredRoles: [...requiredRoles] }
    }
    const r = new Map<string, string>()
    assert.equal(selectRoleReadyWakeCandidate({
      task: nonReview as any,
      graph: graph([nonReview]),
      workspace: acmeLedger as any,
      bindings,
      agents: [revSecurity],
      agentRoutingScores: scores,
      occupiedAgentIds: new Set(),
      refusals: r
    }), null)
    assert.equal(r.get('fable-c'), 'exceptional_use_model_cost_fence')
  }

  // SoD and quota remain enforced even for an authorized PR reviewer.
  const sodBlocked = prTask('pr-sod', 'correctness', { lastImplementerAgentId: 'fable-a' })
  const sodRefusals = new Map<string, string>()
  assert.equal(selectRoleReadyWakeCandidate({
    task: sodBlocked as any,
    graph: graph([sodBlocked]),
    workspace: acmeLedger as any,
    bindings,
    agents: [revCorrectness],
    agentRoutingScores: scores,
    occupiedAgentIds: new Set(),
    refusals: sodRefusals
  }), null)
  assert.equal(sodRefusals.get('fable-a'), 'separation_of_duties')

  // Verify the real startPrReviewAsync(reviewerCount: 3) title-derived ready children (no synthetic prReviewAspect).
  const { createTestMemoryDb } = await import('./support/memory-db.js')
  const { MemoryService } = await import('../src/core/service.js')
  const db = await createTestMemoryDb()
  const service = new MemoryService(db)
  try {
    await service.upsertWorkspaceAsync({ id: 'acme-ledger', title: 'Acme Ledger', paths: ['/tmp/alg'] })
    const leadActor = await service.registerAgentInstance({ workspaceId: 'acme-ledger', family: 'codex', roles: ['lead'], metadata: { displayName: 'lead' } })
    const pr = await service.startPrReviewAsync({
      workspaceId: 'acme-ledger',
      prUrl: 'https://git.example.invalid/acme-ledger/pull/42',
      actorAgentId: leadActor.id,
      reviewerCount: 3
    })
    assert.equal(pr.reviewTasks.length, 3)
    for (const [idx, expectedId] of [[0, 'fable-a'], [1, 'fable-b'], [2, 'fable-c']] as const) {
      const child = pr.reviewTasks[idx]
      assert.equal(child.status, 'ready')
      const selected = selectRoleReadyWakeCandidate({
        task: child as any,
        graph: graph(pr.reviewTasks as any),
        workspace: acmeLedger as any,
        bindings,
        agents,
        agentRoutingScores: scores,
        occupiedAgentIds: new Set()
      })
      assert.equal(selected?.agent.id, expectedId, `${child.title} should route to ${expectedId}`)
    }

    // Workspace policy matches strictly by exact agent.id, never mutable displayName/logicalName.
    const namedSpoof = agent({ id: 'fable-spoof', workspaceId: 'acme-ledger', family: 'claude', model: 'claude-fable-5-1', roles: ['reviewer'], displayName: 'real-reviewer-name', logicalName: 'real-reviewer-name' })
    const strictWs = { ...acmeLedger, metadata: { exceptionalUsePrReviewers: { 'real-reviewer-name': ['correctness'], 'other-agent-id': ['correctness'] } } }
    assert.equal(selectRoleReadyWakeCandidate({
      task: pr.reviewTasks[0] as any,
      graph: graph([pr.reviewTasks[0] as any]),
      workspace: strictWs as any,
      bindings: [binding({ agentId: 'fable-spoof', workspaceId: 'acme-ledger' })],
      agents: [namedSpoof],
      agentRoutingScores: new Map([['fable-spoof', 6]]),
      occupiedAgentIds: new Set()
    }), null)
  } finally {
    await db.close()
  }
})
