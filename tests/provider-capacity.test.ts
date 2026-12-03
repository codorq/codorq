import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTOMATED_WAKE_PROMPT, MemoryService, VERBOSE_AUTOMATED_WAKE_PROMPT } from '../src/core/service.js'
import { computeAttention } from '../src/core/attention.js'
import {
  buildProviderCapacitySuppression,
  detectProviderCapacityResponse,
  PROVIDER_CAPACITY_FIXTURES,
  readProviderCapacitySuppression
} from '../src/core/provider-capacity.js'
import { createTestMemoryDb } from './support/memory-db.js'

test('provider fixtures detect only provider-specific capacity terminal outcomes', () => {
  const antigravity = detectProviderCapacityResponse({ family: 'antigravity', text: PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota })
  assert.equal(antigravity?.kind, 'individual_quota')
  assert.equal(antigravity?.scope, 'agent')
  assert.equal(antigravity?.retryAfterMs, 2 * 60 * 60 * 1000)

  const antigravityReached = detectProviderCapacityResponse({
    family: 'antigravity',
    text: PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached
  })
  assert.equal(antigravityReached?.kind, 'individual_quota')
  assert.equal(antigravityReached?.scope, 'agent')
  // 162h23m21s = (162 * 3600 + 23 * 60 + 21) * 1000 = 584601000 ms
  assert.equal(antigravityReached?.retryAfterMs, 584_601_000)

  const compound1 = detectProviderCapacityResponse({
    family: 'antigravity',
    text: 'Individual quota reached. Resets in 1h30m.'
  })
  assert.equal(compound1?.retryAfterMs, 90 * 60 * 1000)

  const compound2 = detectProviderCapacityResponse({
    family: 'antigravity',
    text: 'Individual usage limit reached. Resets in 45s.'
  })
  assert.equal(compound2?.retryAfterMs, 45 * 1000)

  const compound3 = detectProviderCapacityResponse({
    family: 'antigravity',
    text: 'Individual quota reached. Resets in 2d4h.'
  })
  assert.equal(compound3?.retryAfterMs, (2 * 24 + 4) * 60 * 60 * 1000)

  const spelledSeconds = detectProviderCapacityResponse({
    family: 'antigravity',
    text: 'Individual quota limit. Resets in 45 seconds.'
  })
  assert.equal(spelledSeconds?.retryAfterMs, 45 * 1000)

  const claude = detectProviderCapacityResponse({ family: 'claude', text: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit })
  assert.equal(claude?.kind, 'organization_spend_limit')
  assert.equal(claude?.scope, 'family')
  assert.equal(claude?.retryAfterMs, undefined)

  const absoluteReset = detectProviderCapacityResponse({
    family: 'antigravity',
    text: 'Individual quota limit reached; reset at 2026-09-01T12:00:00Z.'
  })
  assert.equal(absoluteReset?.retryAt, '2026-09-01T12:00:00.000Z')
  const absoluteSuppression = buildProviderCapacitySuppression({
    agent: { id: 'agy-absolute', family: 'antigravity' },
    detection: absoluteReset!,
    detectedAtMs: Date.parse('2026-09-01T10:00:00.000Z')
  })
  assert.equal(absoluteSuppression.nextRetryAt, '2026-09-01T12:00:00.000Z')

  assert.equal(detectProviderCapacityResponse({ family: 'antigravity', text: 'HTTP 429 rate limit while loading a task.' }), null)
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: 'The task failed because a request timed out.' }), null)
  assert.equal(detectProviderCapacityResponse({ family: 'codex', text: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit }), null)
  assert.equal(detectProviderCapacityResponse({ family: 'codex', text: PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached }), null)
})

test('capacity reports persist one agent/family suppression, block automatic dispatch, and clear explicitly', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  const workspaceId = 'ws-provider-capacity'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Provider capacity', paths: ['/tmp/provider-capacity'] })
  const claude = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'claude-one' })
  const claudePeer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'claude-two' })
  const detectedAtMs = Date.parse('2026-09-01T10:00:00.000Z')

  const report = await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: claude.id,
    output: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit,
    detectedAtMs,
    source: 'bound_pane_capture'
  })
  assert.equal(report.detected, true)
  assert.equal(report.suppression?.scope, 'family')
  assert.equal(report.suppression?.clearRequired, true)

  const workspace = await service.getWorkspaceByIdAsync(workspaceId)
  assert.ok(workspace)
  assert.ok(readProviderCapacitySuppression(claudePeer, workspace))
  const dispatch = await service.getDispatchableAgentsAsync(workspaceId)
  assert.equal(dispatch.diagnostics.filter((entry) => entry.reason === 'provider_capacity_blocked').length, 2)

  const attention = await computeAttention({ service }, { workspaceId })
  assert.equal(attention.signals.filter((signal) => signal.category === 'provider_capacity').length, 1)
  assert.equal(attention.counts.byCategory.provider_capacity, 1)
  assert.equal(attention.signals.find((signal) => signal.category === 'provider_capacity')?.requiresOperator, true)

  const operatorPrompt = await service.sendCheckInPromptAsync({
    workspaceId,
    agentIds: [claude.id],
    prompt: 'Switch providers after confirming the capacity state.'
  })
  assert.notEqual(operatorPrompt.refused[0]?.reason, 'provider_capacity_blocked')

  const cleared = await service.clearProviderCapacitySuppressionAsync({ workspaceId, agentId: claude.id })
  assert.equal(cleared.cleared, true)
  const afterClear = await service.getWorkspaceByIdAsync(workspaceId)
  assert.equal(readProviderCapacitySuppression(claudePeer, afterClear), null)
})

test('an autonomous wake observes provider output in its bound pane before reinjecting', async () => {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        const target = args[args.indexOf('-t') + 1] || ''
        return { status: 0, stdout: target.includes('antigravity') ? 'antigravity\n' : 'claude\n', stderr: '' }
      }
      if (args[0] === 'capture-pane') {
        const target = args[2] || ''
        const stdout = target.includes('antigravity')
          ? PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota
          : PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit
        return { status: 0, stdout, stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const workspaceId = 'ws-provider-capacity-observed-wake'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Observed provider output', paths: ['/tmp/provider-capacity-observed-wake'] })
    const antigravity = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'agy-observed' })
    const claude = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'tns-claude-observed' })
    const antBinding = await service.createTerminalBinding({
      workspaceId,
      agentId: antigravity.id,
      sessionId: antigravity.sessionId || undefined,
      tmuxSessionName: 'tns-antigravity-observed',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const claudeBinding = await service.createTerminalBinding({
      workspaceId,
      agentId: claude.id,
      sessionId: claude.sessionId || undefined,
      tmuxSessionName: 'tns-claude-observed',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 2
    })

    const wake = (agent: typeof antigravity, binding: typeof antBinding, target: string) =>
      (service as any).sendWakeToBindingAsync({
        workspaceId,
        agent,
        binding,
        target,
        taskId: `scheduler-${agent.id}`,
        title: 'Observed provider capacity wake',
        reason: 'idle_tick'
      })

    const antWake = await wake(antigravity, antBinding, 'tns-antigravity-observed:0.1')
    const claudeWake = await wake(claude, claudeBinding, 'tns-claude-observed:0.2')
    assert.deepEqual(antWake, { ok: false, reason: 'provider_capacity_blocked' })
    assert.deepEqual(claudeWake, { ok: false, reason: 'provider_capacity_blocked' })
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)

    const workspace = await service.getWorkspaceByIdAsync(workspaceId)
    assert.ok(workspace?.metadata?.capacitySuppressions)
    assert.ok(readProviderCapacitySuppression(antigravity, workspace))
    assert.ok(readProviderCapacitySuppression(claude, workspace))
    const attention = await computeAttention({ service }, { workspaceId })
    assert.equal(attention.signals.filter((signal) => signal.category === 'provider_capacity').length, 2)

    calls.length = 0
    const repeatedAntWake = await wake(antigravity, antBinding, 'tns-antigravity-observed:0.1')
    assert.deepEqual(repeatedAntWake, { ok: false, reason: 'provider_capacity_blocked' })
    assert.equal(calls.filter((call) => call[0] === 'paste-buffer').length, 0)
  } finally {
    await db.close()
  }
})

test('known retry windows expire without leaving stale capacity state', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  const workspaceId = 'ws-provider-capacity-expiry'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Capacity expiry', paths: ['/tmp/provider-capacity-expiry'] })
  const agent = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'agy-one' })
  await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: agent.id,
    output: PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota,
    detectedAtMs: Date.now() - 3 * 60 * 60 * 1000,
    source: 'bound_pane_capture'
  })
  const dispatch = await service.getDispatchableAgentsAsync(workspaceId)
  assert.equal(dispatch.diagnostics.some((entry) => entry.reason === 'provider_capacity_blocked'), false)
  const workspace = await service.getWorkspaceByIdAsync(workspaceId)
  assert.equal(workspace?.metadata?.capacitySuppressions, undefined)
})

import * as workspaces from '../src/core/workspaces.js'
import {
  selectProviderCapacityObservationText,
  containsAgentAuthoredOutput,
  countProviderWakeMarkers
} from '../src/core/provider-capacity.js'

const WAKE_MARKER = VERBOSE_AUTOMATED_WAKE_PROMPT

test('the capacity detector only sees output after the last wake marker and ignores displayed copies of the message', () => {
  const stale = `${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}\n${WAKE_MARKER}\nResumed; working on the task.\ntypecheck passed`
  assert.equal(detectProviderCapacityResponse({ family: 'antigravity', text: selectProviderCapacityObservationText(stale) }), null)

  const transcript = [
    WAKE_MARKER,
    '$ sed -n 30,40p src/core/provider-capacity.ts',
    '  claudeOrganizationSpendLimit:',
    `    "${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}",`,
    '} as const',
    `src/core/provider-capacity.ts:35:    '${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}',`,
    `+    "${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}"`,
    `> ${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}`,
    `# '${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached}'`,
    `// "${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached}"`,
    `'${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached}'`,
    `"${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached}"`,
    `'individual usage reached'`,
    `"individual usage reached. Resets in 1h."`,
    `'individual usage limit reached'`
  ].join('\n')
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: selectProviderCapacityObservationText(transcript) }), null)
  assert.equal(detectProviderCapacityResponse({ family: 'antigravity', text: selectProviderCapacityObservationText(transcript) }), null)

  const agentAuthored = [
    WAKE_MARKER,
    '⏺ Antigravity said:',
    PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached
  ].join('\n')
  assert.equal(detectProviderCapacityResponse({ family: 'antigravity', text: selectProviderCapacityObservationText(agentAuthored) }), null)

  const genuine = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}`
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: selectProviderCapacityObservationText(genuine) })?.scope, 'family')

  const genuineAntigravity = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuotaReached}`
  const detected = detectProviderCapacityResponse({ family: 'antigravity', text: selectProviderCapacityObservationText(genuineAntigravity) })
  assert.equal(detected?.scope, 'agent')
  assert.equal(detected?.kind, 'individual_quota')
  assert.equal(detected?.retryAfterMs, 584_601_000)
})

test('only a new transcript wake marker can distinguish a repeated provider refusal from an unchanged pane', () => {
  const original = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}`
  assert.equal(countProviderWakeMarkers(original), 1)
  assert.equal(countProviderWakeMarkers(`${original}\n› ${WAKE_MARKER}\n$ sed -n 's/${WAKE_MARKER}/x/p' file`), 1)
  assert.equal(countProviderWakeMarkers(`${original}\n${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}`), 2)
})

test('an expired suppression is not re-armed by an unchanged idle pane, but a fresh response after a new wake is', async () => {
  const pane = { text: `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}` }
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work', schedulerDisabled: true, redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: { enabled: false } as any,
    tmuxRunner: (args) => {
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (args[0] === 'display-message' && args.includes('#{pane_pid}')) return { status: 0, stdout: '4242\n', stderr: '' }
      if (args[0] === 'list-panes' && args.includes('-a')) {
        return {
          status: 0,
          stdout: '%provider\ttns-antigravity-stale\t0\t1\tAntigravity\t/tmp/provider-capacity-stale-pane\tantigravity\t4242\t0\n',
          stderr: ''
        }
      }
      if (args[0] === 'paste-buffer') {
        pane.text = `${pane.text}\n› ${AUTOMATED_WAKE_PROMPT}`
        return { status: 0, stdout: '', stderr: '' }
      }
      if (args[0] === 'send-keys' && (args.includes('C-m') || args.includes('Enter'))) {
        pane.text = `${AUTOMATED_WAKE_PROMPT}\nResumed; working on the task.\n› \n`
        return { status: 0, stdout: '', stderr: '' }
      }
      if (args[0] === 'capture-pane') return { status: 0, stdout: pane.text, stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    },
    processLister: () => [{ pid: 4242, ppid: 1, command: 'antigravity' }]
  })
  try {
    const workspaceId = 'ws-provider-capacity-stale-pane'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Stale pane', paths: ['/tmp/provider-capacity-stale-pane'] })
    const agent = await service.registerAgentInstance({ workspaceId, family: 'antigravity', roles: ['dev'], sessionId: 'agy-stale' })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Executable provider capacity wake probe',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: agent.id, requiredRoles: ['dev'],
        executionReady: true, acceptanceCriteria: ['Respect provider suppression freshness'], testPlan: ['Inspect capacity and delivery results'] }
    })
    const binding = await service.createTerminalBinding({
      workspaceId, agentId: agent.id, sessionId: agent.sessionId || undefined,
      tmuxSessionName: 'tns-antigravity-stale', tmuxWindowIndex: 0, tmuxPaneIndex: 1
    })
    const target = 'tns-antigravity-stale:0.1'
    const wake = () => (service as any).sendWakeToBindingAsync({
      workspaceId, agent, binding, target, taskId: task.id, title: 'Stale pane wake', reason: 'idle_tick'
    })

    assert.deepEqual(await wake(), { ok: false, reason: 'provider_capacity_blocked' })
    const key = `agent:${agent.id}`
    const armed = await service.getWorkspaceByIdAsync(workspaceId)
    const record = (armed?.metadata?.capacitySuppressions as any)[key]
    assert.ok(record?.nextRetryAt)

    // The two hours pass while the same message stays on the otherwise idle screen.
    const expiredAt = new Date(Date.now() - 60_000).toISOString()
    await workspaces.updateWorkspaceMetadataAsync((service as any).workspacesDeps(), workspaceId, {
      ...(armed!.metadata || {}),
      capacitySuppressions: { [key]: { ...record, nextRetryAt: expiredAt } }
    })
    calls.length = 0
    const afterExpiry = await wake()
    assert.notEqual(afterExpiry.reason, 'provider_capacity_blocked', `unchanged pane must not re-arm: ${JSON.stringify(afterExpiry)}`)
    const notRearmed = (await service.getWorkspaceByIdAsync(workspaceId))?.metadata?.capacitySuppressions as any
    assert.ok(!notRearmed?.[key] || notRearmed[key].nextRetryAt === expiredAt, 'nextRetryAt must not move forward from old output')

    // The provider answers that wake with the same message again: new output below a new marker.
    ;(service as any).pendingWakeTargets.delete(target)
    ;(service as any).pendingWakeContexts.delete(binding.id)
    ;(service as any).pendingAcks.delete(binding.id)
    ;(service as any).lastEquivalentWakeAt.clear()
    pane.text = `${pane.text}\n${AUTOMATED_WAKE_PROMPT}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}`
    assert.deepEqual(await wake(), { ok: false, reason: 'provider_capacity_blocked' })
    const rearmed = (await service.getWorkspaceByIdAsync(workspaceId))?.metadata?.capacitySuppressions as any
    assert.ok(Date.parse(rearmed[key].nextRetryAt) > Date.now(), 'a genuine new response re-arms the suppression')
  } finally {
    await db.close()
  }
})

test('a failed delivery does not make unchanged provider output look new after suppression expiry', async () => {
  const stalePane = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.antigravityIndividualQuota}`
  const pendingPrompt = [
    stalePane,
    '',
    `› ${AUTOMATED_WAKE_PROMPT}`,
    '',
    '  gpt-5 high · /tmp/worktree',
    ''
  ].join('\n')
  let promptInjected = false
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work', schedulerDisabled: true,
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any,
    wakeInputRecheckDelayMs: 0,
    tmuxRunner: (args) => {
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'antigravity\n', stderr: '' }
      if (args[0] === 'paste-buffer') promptInjected = true
      if (args[0] === 'capture-pane') {
        return { status: 0, stdout: promptInjected ? pendingPrompt : stalePane, stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const workspaceId = 'ws-provider-capacity-failed-delivery'
    await service.upsertWorkspaceAsync({
      id: workspaceId,
      title: 'Failed delivery',
      paths: ['/tmp/provider-capacity-failed-delivery']
    })
    const agent = await service.registerAgentInstance({
      workspaceId,
      family: 'antigravity',
      roles: ['dev'],
      sessionId: 'agy-failed-delivery'
    })
    const task = service.createTask({
      listId: `work::workspace-${workspaceId}`,
      title: 'Executable provider capacity wake probe',
      status: 'ready',
      actorAgent: 'human',
      metadata: { workspaceId, assignedAgentId: agent.id, requiredRoles: ['dev'],
        executionReady: true, acceptanceCriteria: ['Respect provider suppression freshness'], testPlan: ['Inspect capacity and delivery results'] }
    })
    const binding = await service.createTerminalBinding({
      workspaceId,
      agentId: agent.id,
      sessionId: agent.sessionId || undefined,
      tmuxSessionName: 'tns-antigravity-failed-delivery',
      tmuxWindowIndex: 0,
      tmuxPaneIndex: 1
    })
    const target = 'tns-antigravity-failed-delivery:0.1'
    const wake = () => (service as any).sendWakeToBindingAsync({
      workspaceId,
      agent,
      binding,
      target,
      taskId: task.id,
      title: 'Failed delivery wake',
      reason: 'idle_tick'
    })

    assert.deepEqual(await wake(), { ok: false, reason: 'provider_capacity_blocked' })
    const key = `agent:${agent.id}`
    const armed = await service.getWorkspaceByIdAsync(workspaceId)
    const record = (armed?.metadata?.capacitySuppressions as any)[key]
    await workspaces.updateWorkspaceMetadataAsync((service as any).workspacesDeps(), workspaceId, {
      ...(armed!.metadata || {}),
      capacitySuppressions: {
        [key]: { ...record, nextRetryAt: new Date(Date.now() - 60_000).toISOString() }
      }
    })

    assert.deepEqual(await wake(), { ok: false, reason: 'prompt_unsubmitted' })

    // Model the operator clearing the unsubmitted prompt. No automated wake marker or provider
    // response was added, so the old capacity message remains the only provider output on screen.
    promptInjected = false
    ;(service as any).pendingWakeTargets.delete(target)
    ;(service as any).pendingWakeContexts.delete(binding.id)
    ;(service as any).pendingAcks.delete(binding.id)
    ;(service as any).lastEquivalentWakeAt.clear()

    assert.deepEqual(
      await wake(),
      { ok: false, reason: 'prompt_unsubmitted' },
      'the retry must reach delivery instead of re-arming suppression from unchanged old output'
    )
  } finally {
    await db.close()
  }
})

test('a Claude pane that merely displays the spend-limit text does not pause the Claude family', async () => {
  const transcript = [
    WAKE_MARKER,
    '$ sed -n 30,40p src/core/provider-capacity.ts',
    '  claudeOrganizationSpendLimit:',
    `    "${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}",`,
    '} as const'
  ].join('\n')
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work', redactSensitive: false, policy: 'default', sensitivity: 'private', semantic: { enabled: false } as any,
    tmuxRunner: (args) => {
      if (args[0] === 'capture-pane') return { status: 0, stdout: transcript, stderr: '' }
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) return { status: 0, stdout: 'claude\n', stderr: '' }
      return { status: 0, stdout: '', stderr: '' }
    }
  })
  try {
    const workspaceId = 'ws-provider-capacity-displayed'
    await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Displayed text', paths: ['/tmp/provider-capacity-displayed'] })
    const reviewer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['reviewer'], sessionId: 'claude-reviewer' })
    const peer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'claude-peer' })
    const binding = await service.createTerminalBinding({
      workspaceId, agentId: reviewer.id, sessionId: reviewer.sessionId || undefined,
      tmuxSessionName: 'tns-claude-displayed', tmuxWindowIndex: 0, tmuxPaneIndex: 1
    })
    const result = await (service as any).sendWakeToBindingAsync({
      workspaceId, agent: reviewer, binding, target: 'tns-claude-displayed:0.1', taskId: `scheduler-${reviewer.id}`, title: 'Displayed text wake', reason: 'idle_tick'
    })
    assert.notEqual(result.reason, 'provider_capacity_blocked', JSON.stringify(result))
    const workspace = await service.getWorkspaceByIdAsync(workspaceId)
    assert.equal(workspace?.metadata?.capacitySuppressions, undefined)
    assert.equal(readProviderCapacitySuppression(peer, workspace), null)
  } finally {
    await db.close()
  }
})

// Synthetic agent reply cut the way the pre-provenance writer stored a suppression reason: the first
// 500 characters only. The cut text does NOT itself match the spend-limit pattern - the phrase that
// triggered detection sits past the cut on an unmarked continuation line, so the stored evidence never
// evidenced anything.
const AGENT_PROSE_STORED_REASON =
  "⏺ Quick status: the claude-family dispatch hold I mentioned earlier is showing again (provider_capacity_blocked, spend limit) and I will raise it with you. In the meantime two tasks are actionable: the parser fix task (dev, ready) and the cache review task (reviewer, ready_for_review, critical path). The idle agents suit both better than I do, so I am routing them instead of claiming. Called codorq 2 times ⏺ Both were already taken by the agents I would have picked (gamma → parser fix, beta → ca"

const AGENT_PROSE_TRANSCRIPT = [
  WAKE_MARKER,
  AGENT_PROSE_STORED_REASON,
  "che review), so the queue snapshot I read was simply out of date. For context, that earlier hold came from the notice about reaching your organization's monthly spend limit; it has been lifted since, so dispatch can resume.",
  '⏺ Nothing further needed; the family is not actually suppressed any more.'
].join('\n')

test('agent-authored prose about a cleared spend limit is not provider-capacity evidence', () => {
  const observed = selectProviderCapacityObservationText(AGENT_PROSE_TRANSCRIPT)
  assert.equal(
    detectProviderCapacityResponse({ family: 'claude', text: observed }),
    null,
    'agent prose about an already cleared limit must not re-suppress the whole Claude family'
  )
})

test('a reason cut from agent prose does not satisfy the detector that supposedly produced it', () => {
  // Independent of the fix: proof that the old evidence field was arbitrary transcript rather than
  // the observation that justified the suppression.
  assert.equal(AGENT_PROSE_STORED_REASON.length, 500)
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: AGENT_PROSE_STORED_REASON }), null)
})

test('a genuine provider refusal still suppresses the family, and records provenance instead of transcript', () => {
  const genuine = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}`
  const detection = detectProviderCapacityResponse({
    family: 'claude',
    text: selectProviderCapacityObservationText(genuine)
  })
  assert.ok(detection, 'a real provider spend-limit response must still be detected')
  assert.equal(detection.scope, 'family')
  assert.equal(detection.sourceClass, 'provider_error_line')
  assert.match(detection.evidenceHash, /^[0-9a-f]{40}$/)
  // AC5: the reason is a bounded classification, not captured pane text.
  assert.ok(!detection.reason.includes('spend limit.'), 'the provider sentence must not be stored verbatim')
  assert.ok(detection.reason.length < 120, `reason should be a short classification, got ${detection.reason.length}`)
  assert.equal(detection.fingerprint, 'claude:organization_spend_limit:family')
})

test('a suppression written without provenance is not honoured', () => {
  // The shape the pre-provenance detector persisted.
  const legacy = {
    active: true,
    provider: 'claude',
    kind: 'organization_spend_limit',
    scope: 'family',
    family: 'claude',
    reason: AGENT_PROSE_STORED_REASON,
    detectedAt: '2026-01-15T10:00:00.000Z',
    clearRequired: true,
    fingerprint: 'claude:organization_spend_limit:whatever'
  }
  const agent = { id: 'claude-orb2-80', family: 'claude' }
  assert.equal(
    readProviderCapacitySuppression(agent, { metadata: { capacitySuppressions: { 'family:claude': legacy } } }),
    null,
    'a record with no sourceClass has unknowable provenance and must not block a family'
  )
  // A record that does carry provenance is still honoured.
  assert.ok(readProviderCapacitySuppression(agent, {
    metadata: { capacitySuppressions: { 'family:claude': { ...legacy, sourceClass: 'provider_error_line', evidenceHash: 'a'.repeat(40) } } }
  }))
})

test('agent output anywhere in the window disqualifies the whole window, not just its own line', () => {
  // The failure mode the per-line display filter cannot catch: the phrase is on an unmarked
  // continuation line, so filtering line by line would keep it.
  const split = [
    WAKE_MARKER,
    '⏺ Recapping what happened earlier:',
    "the provider said we had reached your organization's monthly spend limit.",
    'That was yesterday and it is cleared now.'
  ].join('\n')
  assert.equal(selectProviderCapacityObservationText(split), '')
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: selectProviderCapacityObservationText(split) }), null)
  assert.equal(containsAgentAuthoredOutput(split), true)
  // reportProviderCapacityAsync is reachable with un-narrowed text, so the detector must refuse
  // agent-authored output itself and not rely on the selector having run first.
  assert.equal(detectProviderCapacityResponse({ family: 'claude', text: split }), null)
  // Without any agent marker the same sentence is still trusted, so the guard is not a blanket mute.
  const bare = `${WAKE_MARKER}\n${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}`
  assert.equal(containsAgentAuthoredOutput(bare), false)
})

test('the same evidence cannot re-arm a suppression the operator already cleared', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  const workspaceId = 'ws-capacity-replay'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Capacity replay', paths: ['/tmp/capacity-replay'] })
  const claude = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'replay-one' })

  const first = await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: claude.id,
    output: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit,
    source: 'bound_pane_capture'
  })
  assert.equal(first.detected, true)

  const cleared = await service.clearProviderCapacitySuppressionAsync({ workspaceId, agentId: claude.id })
  assert.equal(cleared.cleared, true)

  // The identical pane text scrolling past again - a resume, a replay, a re-poll - must not undo
  // the clearance, otherwise a cleared family stays suppressed.
  const replay = await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: claude.id,
    output: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit,
    source: 'bound_pane_capture'
  })
  assert.equal(replay.detected, false, 'replayed evidence re-armed a cleared suppression')
  const afterReplay = await service.getWorkspaceByIdAsync(workspaceId)
  assert.equal(readProviderCapacitySuppression(claude, afterReplay), null)

  // A genuinely new provider response - different surrounding output, so different evidence - is
  // still believed, so the clearance is not a permanent mute.
  const fresh = await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: claude.id,
    output: `Request failed after retry.\n${PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit}`,
    source: 'bound_pane_capture'
  })
  assert.equal(fresh.detected, true, 'a new provider refusal must still suppress after an earlier clearance')
})

test('a self-reported capacity string cannot create a suppression, however convincing the text is', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    namespace: 'work',
    redactSensitive: false,
    policy: 'default',
    sensitivity: 'private',
    semantic: { enabled: false } as any
  })
  const workspaceId = 'ws-capacity-selfreport'
  await service.upsertWorkspaceAsync({ id: workspaceId, title: 'Capacity self-report', paths: ['/tmp/capacity-selfreport'] })
  const claude = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'self-one' })
  const peer = await service.registerAgentInstance({ workspaceId, family: 'claude', roles: ['dev'], sessionId: 'self-two' })

  // The exact bypass finding 85fd32ed described: unmarked prose through the MCP ingress. It carries
  // no assistant marker, so the text heuristics do not fire, and it matches the spend-limit
  // pattern. Only the source boundary stops it.
  const forged = [
    "The provider previously said you've reached your organization's monthly spend limit, but it was cleared.",
    PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit
  ]
  for (const output of forged) {
    assert.equal(containsAgentAuthoredOutput(output), false, 'fixture must not rely on marker heuristics')
    const report = await service.reportProviderCapacityAsync({
      workspaceId,
      agentId: claude.id,
      output,
      source: 'agent_self_report'
    })
    assert.equal(report.detected, false)
    assert.equal(report.refusedReason, 'untrusted_source')
    assert.equal(report.suppression, undefined)
  }

  // Nothing durable was written, and no sibling was paused.
  const workspace = await service.getWorkspaceByIdAsync(workspaceId)
  assert.equal(workspace?.metadata?.capacitySuppressions, undefined)
  assert.equal(readProviderCapacitySuppression(peer, workspace), null)
  const dispatch = await service.getDispatchableAgentsAsync(workspaceId)
  assert.equal(dispatch.diagnostics.some((entry) => entry.reason === 'provider_capacity_blocked'), false)

  // The same text through the trusted runtime path still suppresses, so the boundary is the source
  // and not the wording.
  const trusted = await service.reportProviderCapacityAsync({
    workspaceId,
    agentId: claude.id,
    output: PROVIDER_CAPACITY_FIXTURES.claudeOrganizationSpendLimit,
    source: 'bound_pane_capture'
  })
  assert.equal(trusted.detected, true)
  assert.equal(trusted.suppression?.scope, 'family')
})
