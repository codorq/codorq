import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { MemoryService } from '../src/core/service.js'
import { createTestMemoryDb } from './support/memory-db.js'
import { testFixturePath } from './support/fixture-paths.js'
import type { SemanticRuntimeConfig } from '../src/semantic/provider.js'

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

async function setup(suffix: string) {
  const db = await createTestMemoryDb()
  const service = new MemoryService(db, {
    dataDir: testFixturePath('open-finding-routing', randomUUID()),
    redactSensitive: false,
    namespace: 'work',
    policy: 'default',
    sensitivity: 'private',
    semantic: semanticDisabled,
    wakeLeadDebounceMs: 5
  })
  const workspaceId = `ws-open-finding-${suffix}`
  const listId = `work::workspace-${workspaceId}`
  service.upsertWorkspace({ id: workspaceId, title: 'Open Finding Routing', paths: [`/tmp/${workspaceId}`] })
  const dev = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['dev'] })
  const replacement = await service.registerAgentInstance({ workspaceId, family: 'codex', roles: ['dev'], metadata: { nonTerminal: true } })
  const reviewer = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['reviewer'] })
  const lead = await service.registerAgentInstance({ workspaceId, family: 'human', roles: ['lead'], isLead: true })
  return { db, service, workspaceId, listId, dev, replacement, reviewer, lead }
}

function createReviewingTask(service: MemoryService, listId: string, workspaceId: string, devId: string, reviewerId: string, extraMetadata?: Record<string, unknown>) {
  const task = service.createTask({
    listId,
    title: 'Open finding implementation task',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId,
      assignedAgentId: devId,
      requiredRoles: ['dev'],
      acceptanceCriteria: ['AC'],
      testPlan: ['TP'],
      ...(extraMetadata || {})
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: devId })
  service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: devId })
  return service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerId })
}

test('open review finding routes rework to the original implementer and records wake evidence', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('implementer')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'bug',
      title: 'Missing guard',
      detail: 'The implementation needs a guard before QA.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const routed = await service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'changes_required')
    assert.equal(routed?.metadata?.assignedAgentId, dev.id)
    assert.deepEqual(routed?.metadata?.requiredRoles, ['dev'])
    assert.equal((routed?.metadata?.openFindingRouting as any)?.outcome, 'assigned_to_fix_agent')

    const schedulerRows = service.listChannelHistory(`workspace/${workspaceId}/scheduler`, 20)
    assert.ok(schedulerRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Scheduler wake attention') &&
      row.message.includes('Open finding implementation task') &&
      row.message.includes('open_review_finding_routed') &&
      row.message.includes(dev.id)
    ), 'routed finding should create durable wake evidence for the implementer')
  } finally {
    await db.close()
  }
})

test('open review finding assigns a replacement when the original implementer is unavailable', async () => {
  const { db, service, workspaceId, listId, dev, replacement, reviewer } = await setup('replacement')
  try {
    await service.startRuntimeSessionAsync({
      workspaceId,
      agentId: replacement.id,
      sessionId: 'replacement-live'
    })
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const staleDisplayName = 'ag-codorq-alpha'
    const staleMetadata = {
      ...(task.metadata || {}),
      assignedAgentId: dev.id,
      assignedDisplayName: staleDisplayName,
      lastImplementerAgentId: dev.id,
      lastImplementerDisplayName: staleDisplayName,
      routing: {
        ...((task.metadata?.routing as Record<string, unknown> | undefined) || {}),
        assignedAgentId: dev.id,
        assignedDisplayName: staleDisplayName,
        implementationAssignedAgentId: dev.id,
        implementationAssignedDisplayName: staleDisplayName
      }
    }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(staleMetadata), task.id)
    db.raw().prepare(`UPDATE agent_instances SET status = 'expired' WHERE id = ?`).run(dev.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Regression still open',
      detail: 'The original implementer is unavailable, so this needs replacement routing.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const routed = await service.getTaskByIdAsync(task.id)
    const routedRouting = routed?.metadata?.routing as Record<string, unknown> | undefined
    const routedFinding = routed?.metadata?.openFindingRouting as Record<string, unknown> | undefined
    const replacementDisplayName = replacement.displayName || replacement.id
    assert.equal(routed?.status, 'changes_required')
    assert.equal(routed?.metadata?.assignedAgentId, replacement.id)
    assert.equal(routed?.metadata?.assignedDisplayName, replacementDisplayName)
    assert.equal(routedRouting?.assignedAgentId, replacement.id)
    assert.equal(routedRouting?.assignedDisplayName, replacementDisplayName)
    assert.equal(routedRouting?.implementationAssignedAgentId, replacement.id)
    assert.equal(routedRouting?.implementationAssignedDisplayName, replacementDisplayName)
    assert.equal(routedFinding?.responsibleAgentId, dev.id)
    assert.equal(routedFinding?.responsibleDisplayName, staleDisplayName)
    assert.equal(routedFinding?.selectedAgentId, replacement.id)
    assert.equal(routedFinding?.selectedDisplayName, replacementDisplayName)
    assert.equal(routedFinding?.selectionReason, 'replacement_fix_agent_selected')

    const replacementWork = await service.workspaceMyWork(workspaceId, replacement.id, 20, { includeRecentResults: false })
    assert.equal(replacementWork.ok, true)
    assert.equal(replacementWork.assignedToMe.some((entry) => entry.id === task.id), true)
  } finally {
    await db.close()
  }
})

test('open review finding on a terminal task is surfaced to lead attention without reopening the task', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('terminal')
  try {
    const task = service.createTask({
      listId,
      title: 'Completed task with late finding',
      status: 'ready',
      actorAgent: 'human',
      metadata: {
        workspaceId,
        assignedAgentId: dev.id,
        requiredRoles: ['dev'],
        acceptanceCriteria: ['AC'],
        testPlan: ['TP']
      }
    })
    db.raw().prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(task.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'medium',
      category: 'bug',
      title: 'Late blocker',
      detail: 'This terminal task still has an open blocker.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const routed = await service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'done')
    assert.equal((routed?.metadata?.openFindingTerminalAlert as any)?.findingTitle, 'Late blocker')
    const leadRows = service.listChannelHistory(`workspace/${workspaceId}/lead`, 20)
    assert.ok(leadRows.some((row) =>
      typeof row.message === 'string' &&
      row.message.includes('Open review finding needs lead action') &&
      row.message.includes('Late blocker') &&
      row.message.includes('terminal task status done')
    ), 'terminal open finding should be surfaced to lead attention')
  } finally {
    await db.close()
  }
})

test('open review finding holds a blocked task instead of forcing changes_required', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('blocked-hold')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'risk',
      title: 'Fix requires operator action',
      detail: 'Remediation needs an operator-only step, so the fix agent cannot proceed.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const routed = await service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'changes_required')
    const routedAt = (routed?.metadata?.openFindingRouting as any)?.at

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({
      id: task.id,
      status: 'blocked',
      actorAgentId: dev.id,
      metadata: { blockedReason: 'Operator must retire the staged pane before the finding can be fixed.' }
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const held = await service.getTaskByIdAsync(task.id)
    assert.equal(held?.status, 'blocked')
    assert.equal(held?.metadata?.blockedReason, 'Operator must retire the staged pane before the finding can be fixed.')
    assert.equal((held?.metadata?.openFindingRouting as any)?.at, routedAt)

    service.updateTask({ id: task.id, status: 'ready', actorAgentId: dev.id })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const resumed = await service.getTaskByIdAsync(task.id)
    assert.equal(resumed?.status, 'changes_required')
  } finally {
    await db.close()
  }
})

function createDesignAuditTask(service: MemoryService, listId: string, workspaceId: string, auditorId: string, reviewerId: string) {
  const task = service.createTask({
    listId,
    title: 'Operator cockpit expert audit',
    status: 'ready',
    actorAgent: 'human',
    metadata: {
      workspaceId,
      assignedAgentId: auditorId,
      requiredRoles: ['dev'],
      designOnly: true,
      implementationForbidden: true,
      deliverable: 'docs/plans/OPERATOR_COCKPIT_UX_AUDIT.md',
      acceptanceCriteria: ['Verified product defects are persisted as structured findings'],
      testPlan: ['TP']
    }
  })
  service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: auditorId })
  service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: auditorId })
  return service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewerId })
}

test('the open findings a design-only audit was commissioned to produce do not reopen it', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('design-audit')
  try {
    const task = createDesignAuditTask(service, listId, workspaceId, dev.id, reviewer.id)
    for (const defect of [
      { title: 'Cockpit binding status contradicts a live agent', severity: 'high' as const },
      { title: 'Memory Overview blanks both panels on one failure', severity: 'medium' as const },
      { title: 'Live tab swallows fetch errors', severity: 'low' as const }
    ]) {
      service.createReviewFinding({
        workspaceId,
        taskId: task.id,
        authorAgentId: dev.id,
        severity: defect.severity,
        category: 'bug',
        title: defect.title,
        detail: 'A product defect the audit is required to record as a structured finding.'
      })
    }

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.status, 'review_in_progress', 'the audit must stay in review, not be reset to changes_required')
    assert.equal(unchanged?.metadata?.assignedAgentId, reviewer.id, 'and must not be reassigned to a fix agent')
    assert.equal(unchanged?.metadata?.openFindingRouting, undefined)

    const stillOpen = await service.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'raw' })
    assert.equal(stillOpen.length, 3, 'the deliverables stay open; acceptance must not be forced to break a loop')
    const leadRows = service.listChannelHistory(`workspace/${workspaceId}/lead`, 20)
    assert.equal(leadRows.some((row) => (row.metadata as any)?.kind === 'open_review_finding_lead_action'), false)
  } finally {
    await db.close()
  }
})

test('a defect in the audit artifact itself still routes the audit back to its author', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('design-audit-defect')
  try {
    const task = createDesignAuditTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'docs',
      title: 'D1 correction contradicts the backend contract',
      detail: 'The audit document states a rule the runtime does not implement.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const routed = await service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'changes_required', 'a finding about the artifact is not one of its outputs')
    assert.equal(routed?.metadata?.assignedAgentId, dev.id)
    assert.equal((routed?.metadata?.openFindingRouting as any)?.outcome, 'assigned_to_fix_agent')
  } finally {
    await db.close()
  }
})

test('explicitly non-blocking residual findings remain visible without task churn', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('nonblocking')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'low',
      category: 'risk',
      title: 'Residual risk: manual cleanup',
      detail: 'Explicit non-blocking residual risk for lead visibility only.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    const unchanged = await service.getTaskByIdAsync(task.id)
    assert.equal(unchanged?.status, 'review_in_progress')
    assert.equal(unchanged?.metadata?.assignedAgentId, reviewer.id)
    const raw = await service.listReviewFindingsAsync(workspaceId, { status: 'open', scope: 'raw' })
    assert.equal(raw.length, 1)
    assert.equal(raw[0].title, 'Residual risk: manual cleanup')
    const leadRows = service.listChannelHistory(`workspace/${workspaceId}/lead`, 20)
    assert.equal(leadRows.some((row) =>
      (row.metadata as any)?.kind === 'open_review_finding_lead_action'
    ), false)
  } finally {
    await db.close()
  }
})

test('resolving the blocking finding restores the status the sweep demoted, with no false in_progress claim', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('restore')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const finding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Blocking defect',
      detail: 'Must be fixed before QA.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const demoted = await service.getTaskByIdAsync(task.id)
    assert.equal(demoted?.status, 'changes_required')
    assert.equal((demoted?.metadata?.openFindingRouting as any)?.previousStatus, 'review_in_progress')

    await service.updateReviewFindingAsync({ id: finding.id, status: 'fixed' })

    const restored = await service.getTaskByIdAsync(task.id)
    // Restores to the claimable review queue, not the raw active status: the
    // demotion overwrote assignedAgentId/requiredRoles with the implementer, so
    // reviving review_in_progress verbatim would hand an active review claim to
    // the implementer rather than a real reviewer (finding 668cea18).
    assert.equal(restored?.status, 'ready_for_review')
    assert.equal((restored?.metadata?.openFindingRestoration as any)?.restoredTo, 'ready_for_review')
    assert.equal((restored?.metadata?.openFindingRestoration as any)?.demotedByFindingId, finding.id)
    assert.equal(restored?.metadata?.openFindingRouting, undefined)
    assert.notEqual(restored?.metadata?.assignedAgentId, dev.id)
    assert.deepEqual(restored?.metadata?.requiredRoles, ['reviewer'])

    // Role-pull visibility: a reviewer must be able to discover the restored task through
    // the normal pull queue, and the implementer must not remain the sole pinned candidate.
    await service.startRuntimeSessionAsync({ workspaceId, agentId: reviewer.id, sessionId: 'reviewer-live' })
    await service.startRuntimeSessionAsync({ workspaceId, agentId: dev.id, sessionId: 'dev-live' })
    const reviewerWork = await service.workspaceMyWork(workspaceId, reviewer.id)
    assert.equal(reviewerWork.ok, true)
    if (reviewerWork.ok) {
      assert.ok(reviewerWork.readyForMyRoles.reviewer?.some((t) => t.id === task.id))
    }
    const devWork = await service.workspaceMyWork(workspaceId, dev.id)
    assert.equal(devWork.ok, true)
    if (devWork.ok) {
      assert.ok(!(devWork.readyForMyRoles.dev || []).some((t) => t.id === task.id))
    }

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterSecondSweep = await service.getTaskByIdAsync(task.id)
    assert.equal(afterSecondSweep?.status, 'ready_for_review')
  } finally {
    await db.close()
  }
})

test('restoration waits for the last blocking finding and never touches a deliberate changes_required', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('restore-guards')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const first = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'First blocking defect',
      detail: 'One of two.'
    })
    const second = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Second blocking defect',
      detail: 'Two of two.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required')

    await service.updateReviewFindingAsync({ id: first.id, status: 'fixed' })
    const stillDemoted = await service.getTaskByIdAsync(task.id)
    assert.equal(stillDemoted?.status, 'changes_required')
    assert.equal(stillDemoted?.metadata?.openFindingRestoration, undefined)

    await service.updateReviewFindingAsync({ id: second.id, status: 'fixed' })
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'ready_for_review')

    const deliberate = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const deliberateFinding = service.createReviewFinding({
      workspaceId,
      taskId: deliberate.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Reviewer routed this one by hand',
      detail: 'The reviewer set changes_required itself, without the sweep.'
    })
    service.updateTask({ id: deliberate.id, status: 'changes_required', actorAgentId: reviewer.id })
    await service.updateReviewFindingAsync({ id: deliberateFinding.id, status: 'fixed' })
    const untouched = await service.getTaskByIdAsync(deliberate.id)
    assert.equal(untouched?.status, 'changes_required')
    assert.equal(untouched?.metadata?.openFindingRestoration, undefined)
  } finally {
    await db.close()
  }
})

test('sealed non-Git resubmission keeps an independent review through a two-finding resolution batch', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('nongit-review-generation')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id, { completionPolicy: 'non_git' })
    const first = service.createReviewFinding({
      workspaceId, taskId: task.id, authorAgentId: reviewer.id,
      severity: 'high', category: 'bug', title: 'First non-Git defect', detail: 'Requires correction.'
    })
    const second = service.createReviewFinding({
      workspaceId, taskId: task.id, authorAgentId: reviewer.id,
      severity: 'high', category: 'bug', title: 'Second non-Git defect', detail: 'Also requires correction.'
    })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required')
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({
      id: task.id, status: 'ready_for_review', actorAgentId: dev.id,
      metadata: { evidence: { manifestSha256: 'a'.repeat(64) } }
    })
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'review_in_progress')
    await service.updateReviewFindingAsync({ id: first.id, status: 'fixed', actorAgentId: reviewer.id })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterSweep = await service.getTaskByIdAsync(task.id)
    assert.equal(afterSweep?.status, 'review_in_progress')
    await service.updateReviewFindingAsync({ id: second.id, status: 'fixed', actorAgentId: reviewer.id })
    const result = await service.getTaskByIdAsync(task.id)
    assert.equal(result?.status, 'review_in_progress')
    assert.equal(result?.metadata?.assignedAgentId, reviewer.id)
  } finally {
    await db.close()
  }
})

// Regression for finding c0b035e8: a full rework cycle (sweep demotes -> implementer
// claims in_progress -> resubmits ready_for_review) must consume the sweep's stale
// marker, so a LATER, unrelated reviewer-set changes_required + finding-resolve on the
// SAME task cannot be mistaken for the old demotion and wrongly restore it.
test('a stale sweep marker surviving a rework cycle does not undo a later deliberate changes_required decision', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('stale-marker')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const firstFinding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'First blocking defect, fixed the honest way',
      detail: 'Implementer reworks and resubmits rather than the finding resolving while still changes_required.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required')

    // Full rework cycle: claim, fix, resubmit. Neither hop resolves the finding yet.
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    service.updateTask({ id: task.id, status: 'ready_for_review', actorAgentId: dev.id })
    const resubmitted = await service.getTaskByIdAsync(task.id)
    assert.equal(resubmitted?.status, 'ready_for_review')
    assert.equal(resubmitted?.metadata?.openFindingRouting, undefined, 'entering ready_for_review must consume the stale sweep marker')

    // The finding resolves late, after the marker is already gone. Restoration must not fire
    // (task is not changes_required) and must leave nothing behind for a later cycle to trip on.
    await service.updateReviewFindingAsync({ id: firstFinding.id, status: 'fixed' })
    const afterLateResolve = await service.getTaskByIdAsync(task.id)
    assert.equal(afterLateResolve?.status, 'ready_for_review')
    assert.equal(afterLateResolve?.metadata?.openFindingRestoration, undefined)

    // A reviewer now claims the resubmission and deliberately sends it back to
    // changes_required for an unrelated reason, and a new finding on it resolves. Before the
    // fix, the old marker would still be attached and would wrongly restore to review_in_progress.
    service.updateTask({ id: task.id, status: 'review_in_progress', actorAgentId: reviewer.id })
    service.updateTask({ id: task.id, status: 'changes_required', actorAgentId: reviewer.id })
    const laterFinding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Unrelated later defect, found on a fresh review pass',
      detail: 'This changes_required has nothing to do with the earlier rework cycle.'
    })
    await service.updateReviewFindingAsync({ id: laterFinding.id, status: 'fixed' })
    const finalState = await service.getTaskByIdAsync(task.id)
    assert.equal(finalState?.status, 'changes_required', 'no stale marker to restore from -- the deliberate changes_required must stand')
    assert.equal(finalState?.metadata?.openFindingRestoration, undefined)
  } finally {
    await db.close()
  }
})

// Task cd613b18. A done task carrying two or more open findings rewrote itself on every sweep:
// the alert marker held ONE findingId, so each finding saw the other's id, concluded it was new
// and overwrote it, forever. Live evidence showed ~185 no-op task events in two minutes, each
// task rewritten exactly as many times per sweep as it had open findings.
function countTaskEvents(db: any, taskId: string): number {
  const row = db.raw()
    .prepare("SELECT COUNT(*) as count FROM task_events WHERE task_id = ? AND event_type = 'task_updated'")
    .get(taskId) as { count: number }
  return row.count
}

test('route, wake bookkeeping and final resolution restore the review queue', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('wake-restoration')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const finding = service.createReviewFinding({ workspaceId, taskId: task.id, authorAgentId: reviewer.id,
      severity: 'high', category: 'bug', title: 'Wake restore', detail: 'Requires a fix.' })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const routed = await service.getTaskByIdAsync(task.id)
    assert.equal(routed?.status, 'changes_required')
    const metadata = { ...routed?.metadata, wakeSubmission: { state: 'inserted', agentId: dev.id } }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(metadata), task.id)
    await service.updateReviewFindingAsync({ id: finding.id, status: 'fixed', actorAgentId: reviewer.id })
    const restored = await service.getTaskByIdAsync(task.id)
    assert.equal(restored?.status, 'ready_for_review')
    assert.equal(restored?.metadata?.assignedAgentId, undefined)
    assert.equal(restored?.metadata?.openFindingRestorationPending, undefined)
  } finally { await db.close() }
})

test('finding sweep includes a blocker added after its workspace scan', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('finding-insert-race')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({ workspaceId, taskId: task.id, authorAgentId: reviewer.id,
      severity: 'high', category: 'bug', title: 'First blocker', detail: 'First issue' })
    const original = (service as any).getDispatchableAgentsAsync.bind(service)
    let injected = false
    ;(service as any).getDispatchableAgentsAsync = async (...args: unknown[]) => {
      const result = await original(...args)
      if (!injected) {
        injected = true
        service.createReviewFinding({ workspaceId, taskId: task.id, authorAgentId: reviewer.id,
          severity: 'high', category: 'bug', title: 'Concurrent blocker', detail: 'Second issue' })
      }
      return result
    }
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const after = await service.getTaskByIdAsync(task.id)
    const routing = after?.metadata?.openFindingRouting as any
    assert.equal(Object.keys(routing.findingVersions).length, 2)
    const stored = db.raw().prepare('SELECT CAST(finding_generation AS TEXT) AS generation FROM tasks WHERE id = ?').get(task.id) as { generation: string }
    assert.equal(routing.findingGeneration, stored.generation)
  } finally { await db.close() }
})

test('terminal sweep does not alert a finding closed after its workspace scan', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-close-race')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 1)
    const finding = service.listReviewFindings(workspaceId, { taskId: task.id, status: 'open' })[0]
    const before = countTaskEvents(db, task.id)
    const original = (service as any).getDispatchableAgentsAsync.bind(service)
    let injected = false
    ;(service as any).getDispatchableAgentsAsync = async (...args: unknown[]) => {
      const result = await original(...args)
      if (!injected) {
        injected = true
        service.updateReviewFinding({ id: finding.id, status: 'fixed', actorAgentId: reviewer.id })
      }
      return result
    }
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), before)
    assert.equal((await service.getTaskByIdAsync(task.id))?.metadata?.openFindingTerminalAlert, undefined)
  } finally { await db.close() }
})

async function doneTaskWithOpenFindings(service: MemoryService, db: any, listId: string, workspaceId: string, reviewerId: string, count: number) {
  const task = service.createTask({
    listId,
    title: 'Closed task that still carries open findings',
    status: 'ready',
    actorAgent: 'human',
    metadata: { workspaceId, requiredRoles: ['dev'], acceptanceCriteria: ['AC'], testPlan: ['TP'] }
  })
  for (let i = 0; i < count; i++) {
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewerId,
      severity: 'medium',
      category: 'bug',
      title: `Open finding ${i + 1}`,
      detail: 'Still open after the task closed.'
    })
  }
  db.raw().prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id)
  ;(service as any).invalidateCaches(workspaceId)
  return task
}

test('a second sweep over an unchanged done task with several open findings writes nothing', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-churn')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 3)

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterFirst = countTaskEvents(db, task.id)

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterSecond = countTaskEvents(db, task.id)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterThird = countTaskEvents(db, task.id)

    assert.equal(afterSecond, afterFirst, 'an unchanged second sweep must write nothing (AC1, AC4)')
    assert.equal(afterThird, afterFirst, 'and it must stay silent, not alternate between findings')

    const alert = (await service.getTaskByIdAsync(task.id))?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.equal((alert?.findingIds as string[])?.length, 3, 'all three findings are remembered, not just the last one')
  } finally {
    await db.close()
  }
})

test('a genuinely new finding on an already-alerted done task still writes exactly once', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-new')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 2)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const settled = countTaskEvents(db, task.id)

    // The positive control: silence must come from "nothing changed", not from the path being off.
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'A third finding raised after the task closed',
      detail: 'This one is genuinely new and must reach the lead.'
    })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterNew = countTaskEvents(db, task.id)
    assert.equal(afterNew, settled + 1, 'a real new finding must persist exactly one event (AC3)')

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), afterNew, 'and the sweep goes quiet again afterwards')
  } finally {
    await db.close()
  }
})

test('a legacy single-findingId marker is understood without re-alerting', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-legacy')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 1)
    const findings = service.listReviewFindings(workspaceId, { taskId: task.id, status: 'open' })
    const stored = await service.getTaskByIdAsync(task.id)
    // The shape older code wrote: one id, no set.
    const legacy = {
      ...(stored?.metadata || {}),
      openFindingTerminalAlert: { at: new Date().toISOString(), findingId: findings[0].id, taskStatus: 'done' }
    }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(legacy), task.id)
    ;(service as any).invalidateCaches(workspaceId)
    const before = countTaskEvents(db, task.id)

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)

    assert.equal(countTaskEvents(db, task.id), before, 'an upgrade must not re-alert a finding the old marker already recorded')
  } finally {
    await db.close()
  }
})

test('reopening a resolved finding on a terminal task produces exactly one new lead alert and preserves firstAlertedAt', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-reopen')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 2)
    const findings = service.listReviewFindings(workspaceId, { taskId: task.id, status: 'open' })
    const [f1, f2] = findings

    // First sweep alerts both findings
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const eventsAfterFirstSweep = countTaskEvents(db, task.id)
    assert.equal(eventsAfterFirstSweep, 2, 'both open findings trigger an initial lead alert')

    const taskAfterAlert = await service.getTaskByIdAsync(task.id)
    const alert1 = taskAfterAlert?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.deepEqual(alert1?.findingIds, [f1.id, f2.id].sort())
    const initialFirstAlertedAt = alert1?.firstAlertedAt as string
    assert.ok(initialFirstAlertedAt, 'firstAlertedAt must be recorded')

    // Second sweep writes nothing (unchanged open no-repeat control)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), eventsAfterFirstSweep, 'unchanged still-open findings must not re-alert (AC3)')

    // Resolve f1: must prune f1 from alert marker while preserving firstAlertedAt (AC2, AC4)
    service.updateReviewFinding({
      id: f1.id,
      status: 'fixed',
      actorAgentId: reviewer.id
    })
    const taskAfterFix = await service.getTaskByIdAsync(task.id)
    const alert2 = taskAfterFix?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.deepEqual(alert2?.findingIds, [f2.id], 'pruning removes the resolved finding id (AC1, AC2)')
    assert.equal(alert2?.firstAlertedAt, initialFirstAlertedAt, 'firstAlertedAt survives pruning (AC4)')

    // Sweep while f1 is fixed and f2 is unchanged: writes nothing
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), eventsAfterFirstSweep, 'sweep with only unchanged findings stays silent')

    // Reopen f1: now f1 is open again
    service.updateReviewFinding({
      id: f1.id,
      status: 'open',
      actorAgentId: reviewer.id
    })

    // Next sweep: reopening f1 must produce exactly ONE new lead alert (AC2, AC5)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), eventsAfterFirstSweep + 1, 'reopening the same finding produces exactly one new lead alert (AC2)')

    const taskAfterReopen = await service.getTaskByIdAsync(task.id)
    const alert3 = taskAfterReopen?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.deepEqual(alert3?.findingIds, [f1.id, f2.id].sort(), 'marker represents currently open alerted findings (AC1)')
    assert.equal(alert3?.firstAlertedAt, initialFirstAlertedAt, 'firstAlertedAt still survives after reopening (AC4)')

    // Subsequent sweep: f1 and f2 are still open, zero additional writes (AC3)
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), eventsAfterFirstSweep + 1, 'subsequent sweep remains cause-coalesced (AC3)')
  } finally {
    await db.close()
  }
})

test('pruning and reopening a finding on a legacy scalar marker preserves original timestamp and re-alerts once', async () => {
  const { db, service, workspaceId, listId, reviewer } = await setup('terminal-legacy-reopen')
  try {
    const task = await doneTaskWithOpenFindings(service, db, listId, workspaceId, reviewer.id, 1)
    const findings = service.listReviewFindings(workspaceId, { taskId: task.id, status: 'open' })
    const legacyTimestamp = '2026-09-20T12:00:00.000Z'
    const legacy = {
      ...(task.metadata || {}),
      openFindingTerminalAlert: {
        at: legacyTimestamp,
        findingId: findings[0].id,
        taskStatus: 'done'
      }
    }
    db.raw().prepare('UPDATE tasks SET metadata_json = ? WHERE id = ?').run(JSON.stringify(legacy), task.id)
    ;(service as any).invalidateCaches(workspaceId)
    const before = countTaskEvents(db, task.id)

    // First sweep: legacy finding already alerted, so zero writes
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), before, 'legacy finding is not re-alerted on initial sweep')

    // Resolve finding: pruning removes findingId and preserves firstAlertedAt = legacyTimestamp
    service.updateReviewFinding({
      id: findings[0].id,
      status: 'accepted',
      actorAgentId: reviewer.id
    })
    const taskAfterResolve = await service.getTaskByIdAsync(task.id)
    const alertPruned = taskAfterResolve?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.deepEqual(alertPruned?.findingIds, [], 'findingIds pruned to empty')
    assert.equal(alertPruned?.findingId, undefined, 'legacy scalar findingId is removed')
    assert.equal(alertPruned?.firstAlertedAt, legacyTimestamp, 'legacy at timestamp preserved as firstAlertedAt')

    // Reopen finding
    service.updateReviewFinding({
      id: findings[0].id,
      status: 'open',
      actorAgentId: reviewer.id
    })

    // Sweep: produces exactly one new alert
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), before + 1, 'reopened legacy finding generates exactly one alert')

    const taskAfterRealert = await service.getTaskByIdAsync(task.id)
    const alertReopened = taskAfterRealert?.metadata?.openFindingTerminalAlert as Record<string, unknown>
    assert.equal(alertReopened?.firstAlertedAt, legacyTimestamp, 'legacy original timestamp preserved after re-alert')
    assert.deepEqual(alertReopened?.findingIds, [findings[0].id])

    // Subsequent sweep: silent
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal(countTaskEvents(db, task.id), before + 1, 'no repeat alert')
  } finally {
    await db.close()
  }
})

// Task 5fa5ce8e: while the routed implementer was fixing a finding, every sweep moved its claimed
// in_progress task back to changes_required until the finding was marked fixed, forcing a re-claim
// each time. The routing must happen once and then leave a live, eligible claimant alone.
test('repeated sweeps do not demote an in_progress fix that is already claimed for the same finding', async () => {
  const { db, service, workspaceId, listId, dev, reviewer } = await setup('active-claim')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    const finding = service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Blocking defect under active fix',
      detail: 'Must be fixed before QA.'
    })

    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    assert.equal((await service.getTaskByIdAsync(task.id))?.status, 'changes_required', 'the finding routes the task once')

    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })
    const eventsAfterClaim = countTaskEvents(db, task.id)
    for (let sweep = 0; sweep < 3; sweep++) {
      await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    }
    const during = await service.getTaskByIdAsync(task.id)
    assert.equal(during?.status, 'in_progress', 'the active claim survives repeated sweeps')
    assert.equal(during?.metadata?.assignedAgentId, dev.id)
    assert.equal(countTaskEvents(db, task.id), eventsAfterClaim, 'unchanged sweeps write no routing events')

    await service.updateReviewFindingAsync({ id: finding.id, status: 'fixed' })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const afterFix = await service.getTaskByIdAsync(task.id)
    assert.equal(afterFix?.status, 'in_progress', 'resolving the finding leaves the claimed fix in progress')
    assert.equal(afterFix?.metadata?.assignedAgentId, dev.id)
  } finally {
    await db.close()
  }
})

test('a claim held by an agent that is no longer an eligible fix agent is routed again', async () => {
  const { db, service, workspaceId, listId, dev, replacement, reviewer } = await setup('stale-claim')
  try {
    const task = createReviewingTask(service, listId, workspaceId, dev.id, reviewer.id)
    service.createReviewFinding({
      workspaceId,
      taskId: task.id,
      authorAgentId: reviewer.id,
      severity: 'high',
      category: 'bug',
      title: 'Blocking defect with an ineligible claimant',
      detail: 'Must be fixed before QA.'
    })
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    service.updateTask({ id: task.id, status: 'in_progress', actorAgentId: dev.id })

    // Paused, the claimant keeps the in_progress assignment but is no longer an eligible fix agent.
    service.updateAgentInstance({ agentId: dev.id, metadata: { paused: true } })
    const held = await service.getTaskByIdAsync(task.id)
    assert.equal(held?.status, 'in_progress')
    assert.equal(held?.metadata?.assignedAgentId, dev.id, 'the paused claimant still holds the task before the sweep')
    await (service as any).routeActionableOpenFindingsForWorkspaceAsync(workspaceId, listId)
    const rerouted = await service.getTaskByIdAsync(task.id)
    assert.equal(rerouted?.status, 'changes_required', 'an ineligible claim does not hold the task')
    assert.equal(rerouted?.metadata?.assignedAgentId, replacement.id)
  } finally {
    await db.close()
  }
})
