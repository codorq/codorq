import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isLeadIdentity,
  restoreLeadRoles,
  detectLeadRoleContinuityGap,
  selectAutomatedWakePrompt,
  LEAD_AUTOMATED_WAKE_PROMPT
} from '../src/core/lead-continuity.js'

const WORKER_PROMPT = 'codorq-wake: worker — run workspace_my_work, then resume assigned work'

test('isLeadIdentity is true via workspace pointer even when roles are worker-only', () => {
  assert.equal(isLeadIdentity({ roles: ['dev'], isLeadFlag: false, isWorkspaceLead: true }), true)
})
test('isLeadIdentity is true via locked is_lead flag even when roles omit lead', () => {
  assert.equal(isLeadIdentity({ roles: ['dev', 'reviewer'], isLeadFlag: true, isWorkspaceLead: false }), true)
})

test('isLeadIdentity is true when roles include lead', () => {
  assert.equal(isLeadIdentity({ roles: ['lead', 'dev'] }), true)
})

test('isLeadIdentity is false for a plain worker', () => {
  assert.equal(isLeadIdentity({ roles: ['dev', 'reviewer', 'qa'], isLeadFlag: false, isWorkspaceLead: false }), false)
})

test('restoreLeadRoles repairs a downgraded operator-assigned lead via the workspace pointer', () => {
  const result = restoreLeadRoles(['dev'], { isWorkspaceLead: true, isLeadFlag: false })
  assert.deepEqual(result.roles, ['lead', 'dev'])
  assert.equal(result.repaired, true)
  assert.equal(result.reason, 'workspace_lead_pointer_role_downgrade')
})

test('restoreLeadRoles repairs via a locked is_lead flag when the workspace pointer is unknown', () => {
  const result = restoreLeadRoles(['dev', 'reviewer'], { isWorkspaceLead: false, isLeadFlag: true })
  assert.deepEqual(result.roles, ['lead', 'dev', 'reviewer'])
  assert.equal(result.repaired, true)
  assert.equal(result.reason, 'locked_is_lead_flag_role_downgrade')
})

test('restoreLeadRoles is a no-op when lead is already present', () => {
  const result = restoreLeadRoles(['lead', 'dev'], { isWorkspaceLead: true })
  assert.deepEqual(result.roles, ['lead', 'dev'])
  assert.equal(result.repaired, false)
  assert.equal(result.reason, null)
})

test('restoreLeadRoles never injects lead for a genuine worker', () => {
  const result = restoreLeadRoles(['dev'], { isWorkspaceLead: false, isLeadFlag: false })
  assert.deepEqual(result.roles, ['dev'])
  assert.equal(result.repaired, false)
})

test('restoreLeadRoles tolerates null/garbage role input', () => {
  const result = restoreLeadRoles(null, { isWorkspaceLead: true })
  assert.deepEqual(result.roles, ['lead'])
  assert.equal(result.repaired, true)
})

test('selectAutomatedWakePrompt gives a downgraded lead a documented codorq-wake: marker', () => {
  const prompt = selectAutomatedWakePrompt({ roles: ['dev'], isWorkspaceLead: true }, WORKER_PROMPT)
  assert.equal(prompt, LEAD_AUTOMATED_WAKE_PROMPT)
  assert.equal(prompt, 'codorq-wake: lead')
  assert.match(prompt, /^codorq-wake:/, 'prompt starts with documented prefix for agent interpretation')
  assert.doesNotMatch(prompt, /resume assigned work/)
})

test('selectAutomatedWakePrompt gives a worker the worker prompt unchanged', () => {
  const prompt = selectAutomatedWakePrompt({ roles: ['dev', 'qa'], isWorkspaceLead: false, isLeadFlag: false }, WORKER_PROMPT)
  assert.equal(prompt, WORKER_PROMPT)
})

import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { partialServiceOptions } from './support/service-options.js'
import { createPaneCaptureStub } from './support/pane-capture-stub.js'
import { providerProcessFixture } from './support/provider-process-fixture.js'

test('integration: registerAgentInstance restores lead role for downgraded operator-assigned lead', async () => {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, partialServiceOptions({ namespace: 'work' }))
  try {
    const wsId = 'ws-lead-restore'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS lead restore', paths: ['/'] })

    // Register initially as lead
    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'test-session-id'
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: agent.id
    })

    // Confirm it is locked lead
    const wsBefore = await service.getWorkspaceByIdAsync(wsId)
    assert.equal(wsBefore?.leadAgentId, agent.id)
    assert.equal(wsBefore?.leadState, 'locked')

    // Now re-register with ONLY dev role
    const reclaimed = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['dev'],
      sessionId: 'test-session-id'
    })

    // The guard should have restored 'lead'!
    assert.ok(reclaimed.roles.includes('lead'), 'roles should include restored lead')
    assert.ok(reclaimed.roles.includes('dev'), 'roles should still contain dev')
  } finally {
    await db.close()
  }
})

test('integration: sendWakeToBindingAsync selects lead wake prompt for lead agent', async () => {
  const calls: string[][] = []
  const db = await createTestMemoryDb()
  const provider = providerProcessFixture()
  const claudePane = createPaneCaptureStub({ claudeTargets: true }) // the lead runs Claude Code
  const service = new MemoryService(db, partialServiceOptions({
    namespace: 'work',
    processLister: provider.processLister,
    processStartTimeReader: provider.processStartTimeReader,
    tmuxRunner: (args) => {
      const evidence = provider.evidence(args)
      if (evidence) return evidence
      calls.push([...args])
      if (args[0] === 'display-message' && args.includes('#{pane_current_command}')) {
        return { status: 0, stdout: 'claude\n', stderr: '' }
      }
      return claudePane(args) ?? { status: 0, stdout: '', stderr: '' }
    }
  }))
  try {
    const wsId = 'ws-wake-prompt'
    await service.upsertWorkspaceAsync({ id: wsId, title: 'WS wake prompt', paths: ['/'] })

    const agent = await service.registerAgentInstance({
      workspaceId: wsId,
      family: 'claude',
      roles: ['lead'],
      claimLeadIfMissing: true,
      sessionId: 'sess-lead-wake'
    })
    provider.declare({ id: '%900002', session: 'tns-codorq', window: 1, index: 2, family: 'claude' })
    await service.startRuntimeSessionAsync({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: 'sess-lead-wake',
      tmuxSessionName: 'tns-codorq',
      primaryWindowIndex: 1,
      primaryPaneId: '%900002'
    })
    await service.setWorkspaceLeadAsync({
      workspaceId: wsId,
      agentId: agent.id,
      actorAgentId: agent.id
    })
    const binding = await service.createTerminalBinding({
      workspaceId: wsId,
      agentId: agent.id,
      sessionId: agent.sessionId,
      tmuxSessionName: 'tns-codorq',
      tmuxWindowIndex: 1,
      tmuxPaneIndex: 2
    })

    const target = `${binding.tmuxSessionName}:${binding.tmuxWindowIndex}.${binding.tmuxPaneIndex}`

    // Trigger a wake
    await (service as any).sendWakeToBindingAsync({
      workspaceId: wsId,
      agent,
      binding,
      target,
      taskId: 'some-task',
      title: 'Wake check',
      reason: 'test'
    })

    // The sent keys should match the documented lead wake marker with codorq-wake: prefix
    // so agents without conversation history can interpret it.
    const sentText = calls.flat().filter((arg) => typeof arg === 'string').join('\n')
    assert.match(sentText, /codorq-wake: lead/)
    assert.match(sentText, /codorq-wake:/, 'includes documented prefix')
    assert.doesNotMatch(sentText, /LEAD.*fleet/i)
  } finally {
    await db.close()
  }
})

// Task 4e2e4c1e. A /clear can leave a workspace silently leaderless: an agent holding
// ["lead","dev"] has a successor that comes back ["dev"], because reclaimed roles are filtered with allowLead:false and
// restoreLeadRoles can only repair while the workspace pointer still designates the agent. Once
// the lock is released there is nothing authoritative left to restore from, so the loss must at
// least become observable — the successor cannot detect it from inside, since reading its own
// roles returns the already-degraded value.
test('4e2e4c1e: a released lock plus a lead-holding predecessor is reported as a dropped lead role', () => {
  const gap = detectLeadRoleContinuityGap({
    priorAgentId: 'claude-orb2-49',
    priorRoles: ['lead', 'dev'],
    resolvedRoles: ['dev'],
    isWorkspaceLead: false
  })
  assert.equal(gap.droppedLead, true)
  assert.equal(gap.priorAgentId, 'claude-orb2-49')
  assert.deepEqual(gap.priorRoles, ['lead', 'dev'])
  assert.deepEqual(gap.resolvedRoles, ['dev'])
  assert.equal(gap.reason, 'lead_role_lost_with_released_lock')
})

test('4e2e4c1e: no gap is reported when the lock still points here, because restoreLeadRoles repairs that case', () => {
  const gap = detectLeadRoleContinuityGap({
    priorAgentId: 'claude-orb2-49',
    priorRoles: ['lead', 'dev'],
    resolvedRoles: ['lead', 'dev'],
    isWorkspaceLead: true
  })
  assert.equal(gap.droppedLead, false)
  assert.equal(gap.reason, null)
})

test('4e2e4c1e: an ordinary non-lead pane clearing reports no gap, so the signal cannot cry wolf', () => {
  const worker = detectLeadRoleContinuityGap({
    priorAgentId: 'claude-orb2-60',
    priorRoles: ['dev', 'reviewer'],
    resolvedRoles: ['dev', 'reviewer'],
    isWorkspaceLead: false
  })
  assert.equal(worker.droppedLead, false)
  assert.equal(worker.reason, null)

  // A first registration with no predecessor at all must also stay quiet.
  const fresh = detectLeadRoleContinuityGap({ resolvedRoles: ['dev'] })
  assert.equal(fresh.droppedLead, false)
  assert.equal(fresh.priorAgentId, null)
  assert.deepEqual(fresh.priorRoles, [])
})

test('4e2e4c1e: the detector never repairs — it reports the loss and leaves the roles alone', () => {
  const resolved = ['dev']
  const gap = detectLeadRoleContinuityGap({
    priorAgentId: 'claude-orb2-49',
    priorRoles: ['lead', 'dev'],
    resolvedRoles: resolved,
    isWorkspaceLead: false
  })
  // Restoring lead from a predecessor's own row is what finding a090ca0e forbids, because it
  // silently moved the workspace lead lock. The detector must stay a detector.
  assert.deepEqual(gap.resolvedRoles, ['dev'])
  assert.ok(!gap.resolvedRoles.includes('lead'))
  assert.deepEqual(resolved, ['dev'], 'input array is not mutated')
})
