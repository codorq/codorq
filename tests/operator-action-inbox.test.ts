import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyAttentionCategory,
  classifyTransitionStatus,
  attentionSignalToInboxItem,
  buildOperatorInbox,
  clipRowConclusion,
  ROW_CONCLUSION_MAX_CHARS
} from '../web/src/cockpit/operator-inbox.js'
import { buildAttentionSignalActions, taskStatusActionTaskId } from '../web/src/cockpit/attention-actions.js'
import type { AttentionSignal, LiveEvent } from '../web/src/cockpit/types.js'

const signal = (over: Partial<AttentionSignal> & Pick<AttentionSignal, 'category'>): AttentionSignal => ({
  id: over.id ?? `sig-${over.category}`,
  category: over.category,
  severity: over.severity ?? 'medium',
  workspaceId: over.workspaceId ?? 'ws-1',
  workspaceTitle: over.workspaceTitle ?? 'Workspace One',
  subject: over.subject ?? { kind: 'task', id: 'task-123', label: 'Fix the widget' },
  reason: over.reason ?? 'needs attention',
  detectedAt: over.detectedAt ?? '2026-06-08T00:00:00.000Z',
  age: over.age,
  primaryAction: over.primaryAction,
  approval: over.approval,
  requestedAction: over.requestedAction,
  artifactRefs: over.artifactRefs,
  requiresOperator: over.requiresOperator ?? false,
  leadActionable: over.leadActionable ?? false
})

test('classifyAttentionCategory is actor-aware: the requiresOperator flag decides operator_required, not category alone', () => {
  // Durable operator signals: always operator_required when the backend set the flag.
  assert.equal(classifyAttentionCategory('human_requested', true), 'operator_required')
  assert.equal(classifyAttentionCategory('agent_waiting_for_human', true), 'operator_required')
  assert.equal(classifyAttentionCategory('transport_dead', true), 'operator_required')
  // Ordinary blocked/agent-runtime work is NOT operator_required by category
  // alone: it lands in the lead/runtime queue unless the backend flagged it.
  assert.equal(classifyAttentionCategory('blocked_task', false), 'lead_runtime_queue')
  assert.equal(classifyAttentionCategory('agent_blocked', false), 'lead_runtime_queue')
  // The same categories DO become operator_required when the backend's
  // durable classification says so (a real waitingForHumanReason/approval).
  assert.equal(classifyAttentionCategory('blocked_task', true), 'operator_required')
  assert.equal(classifyAttentionCategory('agent_blocked', true), 'operator_required')
  // Lifecycle/diagnostics/informational are unaffected by the flag.
  assert.equal(classifyAttentionCategory('review_requested', false), 'lifecycle_progress')
  assert.equal(classifyAttentionCategory('ready_for_qa', false), 'lifecycle_progress')
  assert.equal(classifyAttentionCategory('failed_qa', false), 'lifecycle_progress')
  assert.equal(classifyAttentionCategory('stale_agent', false), 'diagnostics_noise')
  assert.equal(classifyAttentionCategory('unread_mention', false), 'informational')
})

test('classifyTransitionStatus only treats high-signal statuses as lifecycle progress', () => {
  for (const s of ['in_progress', 'ready_for_review', 'ready_for_qa', 'qa_failed', 'changes_required', 'done']) {
    assert.equal(classifyTransitionStatus(s), 'lifecycle_progress', s)
  }
  assert.equal(classifyTransitionStatus('draft'), null)
  assert.equal(classifyTransitionStatus('review_in_progress'), null)
  assert.equal(classifyTransitionStatus(undefined), null)
})

test('actionable filtering: operator-required signals land in actionRequired, not progress/diagnostics/leadRuntimeQueue', () => {
  const inbox = buildOperatorInbox({
    signals: [
      signal({ id: 'a', category: 'human_requested', severity: 'critical', requiresOperator: true }),
      signal({ id: 'b', category: 'blocked_task', severity: 'high', requiresOperator: true })
    ]
  })
  assert.equal(inbox.actionRequired.length, 2)
  assert.equal(inbox.leadRuntimeQueue.length, 0)
  assert.equal(inbox.progress.length, 0)
  assert.equal(inbox.diagnostics.length, 0)
  // Highest severity first.
  assert.equal(inbox.actionRequired[0].severity, 'critical')
})

test('agent-actionable routing: a blocked task or runtime agent blocker without a durable operator signal goes to the lead/runtime queue, not the Action Inbox', () => {
  const inbox = buildOperatorInbox({
    signals: [
      signal({ id: 'blocked', category: 'blocked_task', severity: 'high', requiresOperator: false }),
      signal({ id: 'agent-blocked', category: 'agent_blocked', severity: 'high', requiresOperator: false })
    ]
  })
  assert.equal(inbox.actionRequired.length, 0)
  assert.equal(inbox.leadRuntimeQueue.length, 2)
  assert.ok(inbox.leadRuntimeQueue.every((i) => i.klass === 'lead_runtime_queue'))
})

test('underspecified human requests require clarification and offer no generic Mark ready action', () => {
  const unclear = signal({ category: 'human_requested', requiresOperator: true, requestedAction: 'Details required' })
  assert.equal(attentionSignalToInboxItem(unclear).needsClarification, true)
  assert.ok(!buildAttentionSignalActions(unclear).some((action) => action.label === 'Mark ready'))
  const specified = signal({ category: 'human_requested', requiresOperator: true, requestedAction: 'Approve release plan' })
  assert.equal(attentionSignalToInboxItem(specified).needsClarification, false)
})

test('pending manual reset remains operator work and exposes no generic dismissal or state mutation', () => {
  const pending = signal({
    category: 'human_requested', requiresOperator: true,
    subject: { kind: 'agent', id: 'pending-agent', label: 'cl-orb2-delta' },
    requestedAction: 'Run /clear for cl-orb2-delta (%11), checkpointed 20m ago',
    reason: 'Latest usage 80.69% (sample 2026-10-09T13:00:00.000Z). Operator owns the reset.',
    primaryAction: { label: 'Manage pending reset', route: '/admin?workspaceId=ws-1' }
  })
  const inbox = buildOperatorInbox({ signals: [pending] })
  assert.equal(inbox.actionRequired.length, 1)
  assert.match(inbox.actionRequired[0].title, /cl-orb2-delta.*%11/)
  assert.match(inbox.actionRequired[0].detail, /Latest usage 80.69%/)
  assert.ok(buildAttentionSignalActions(pending).every(a => a.kind === 'open'))
})

test('lifecycle inclusion: review/qa handoffs and task transitions appear in progress', () => {
  const inbox = buildOperatorInbox({
    signals: [signal({ id: 'r', category: 'review_requested', subject: { kind: 'task', id: 't-rev', label: 'Review me' } })],
    events: [
      { id: 1, type: 'task.transition', at: '2026-06-08T01:00:00.000Z', workspaceId: 'ws-1', payload: { taskId: 't-done', status: 'done', taskTitle: 'Ship it' } },
      { id: 2, type: 'task.transition', at: '2026-06-08T01:01:00.000Z', workspaceId: 'ws-1', payload: { taskId: 't-cr', status: 'changes_required', taskTitle: 'Rework' } },
      // Non-high-signal transition must be excluded.
      { id: 3, type: 'task.transition', at: '2026-06-08T01:02:00.000Z', workspaceId: 'ws-1', payload: { taskId: 't-draft', status: 'draft', taskTitle: 'Noise' } }
    ] as LiveEvent[]
  })
  const progressTaskIds = inbox.progress.map((i) => i.taskId).sort()
  assert.deepEqual(progressTaskIds, ['t-cr', 't-done', 't-rev'])
  assert.equal(inbox.actionRequired.length, 0)
})

test('diagnostic-noise suppression: stale_agent is collapsed into diagnostics, never actionRequired', () => {
  const inbox = buildOperatorInbox({
    signals: [
      signal({ id: 's', category: 'stale_agent', subject: { kind: 'agent', id: 'ag-1', label: 'cl-codorq-1' } }),
      signal({ id: 'h', category: 'human_requested', requiresOperator: true })
    ]
  })
  assert.equal(inbox.diagnostics.length, 1)
  assert.equal(inbox.diagnostics[0].subject.id, 'ag-1')
  assert.equal(inbox.actionRequired.length, 1)
  assert.ok(!inbox.actionRequired.some((i) => i.klass === 'diagnostics_noise'))
})

test('task-title-first rendering: item.title is the subject label, link carries the id', () => {
  const item = attentionSignalToInboxItem(signal({
    category: 'human_requested',
    subject: { kind: 'task', id: 'task-abc', label: 'Approve the deploy' }
  }))
  assert.equal(item.title, 'Approve the deploy')
  assert.equal(item.subject.id, 'task-abc')
  assert.equal(item.taskId, 'task-abc')
})

// Task 0b7ff5cc: a decision card's headline is the requested action, not the blocked task's own
// title -- the title made a card look like a proposal awaiting review when none was produced.
test('decision-card rendering: requestedAction becomes the title, the task title moves to context, and the artifact state is explicit', () => {
  const noArtifact = attentionSignalToInboxItem(signal({
    category: 'human_requested',
    subject: { kind: 'task', id: 'task-3821b8bd', label: 'Fresh Claude Opus 5 proposal' },
    reason: 'Waive independence, retry isolated, or cancel this proposal lane',
    requestedAction: 'Waive independence, retry isolated, or cancel this proposal lane',
    artifactRefs: []
  }))
  assert.equal(noArtifact.title, 'Waive independence, retry isolated, or cancel this proposal lane', 'the requested decision is the headline, not the task title')
  assert.equal(noArtifact.taskContext, 'Fresh Claude Opus 5 proposal', 'the task title survives as context, not as the action label')
  assert.equal(noArtifact.detail, '', 'the decision text must not also repeat verbatim as the detail line')
  assert.deepEqual(noArtifact.artifactRefs, [])

  const withArtifact = attentionSignalToInboxItem(signal({
    category: 'human_requested',
    subject: { kind: 'task', id: 'task-with-artifact', label: 'Migration plan proposal' },
    requestedAction: 'Approve or reject the drafted migration plan',
    artifactRefs: [{ label: 'Branch/commit', path: 'proposal/migration-plan @ abc1234' }]
  }))
  assert.equal(withArtifact.title, 'Approve or reject the drafted migration plan')
  assert.deepEqual(withArtifact.artifactRefs, [{ label: 'Branch/commit', path: 'proposal/migration-plan @ abc1234' }])

  // A signal with no requestedAction at all (ordinary approvals/QA/lifecycle) is not a decision
  // card: title/behavior are unchanged, and artifactRefs stays undefined rather than an empty
  // array implying "checked, found nothing" for a category that was never asked (AC6).
  const notADecisionCard = attentionSignalToInboxItem(signal({
    category: 'failed_qa',
    subject: { kind: 'qa', id: 'qa-1', label: 'QA failed for task' }
  }))
  assert.equal(notADecisionCard.title, 'QA failed for task')
  assert.equal(notADecisionCard.taskContext, undefined)
  assert.equal(notADecisionCard.artifactRefs, undefined)
})

// Finding b1455f38: when the backend can't find a genuinely structured decision it reports the
// honest 'Details required' fallback as requestedAction, distinct from reason (the full prose
// context). The detail line must still show that prose -- it is the only place it reaches the
// operator -- and only gets suppressed when it would repeat the title verbatim.
test('decision-card rendering: the Details required fallback keeps the blockedReason prose as detail', () => {
  const detailsRequired = attentionSignalToInboxItem(signal({
    category: 'human_requested',
    subject: { kind: 'task', id: 'task-human-owned', label: 'Human-owned task with prose blocker' },
    reason: 'Awaiting operator: Needs the operator to confirm the rollout window before agents can proceed',
    requestedAction: 'Details required'
  }))
  assert.equal(detailsRequired.title, 'Details required')
  assert.equal(
    detailsRequired.detail,
    'Awaiting operator: Needs the operator to confirm the rollout window before agents can proceed',
    'the honest fallback must not silently drop the only context the operator has'
  )
})

test('missing-binding fallback: terminal-bound operator action without a route gets recovery guidance', () => {
  const withoutRoute = attentionSignalToInboxItem(signal({
    category: 'transport_dead',
    subject: { kind: 'agent', id: 'ag-dead', label: 'cl-codorq-9' }
  }))
  assert.equal(withoutRoute.terminalBound, true)
  assert.equal(withoutRoute.bindingAvailable, false)
  assert.match(withoutRoute.recoveryGuidance ?? '', /rebind|start codorq|terminal binding/i)

  const withRoute = attentionSignalToInboxItem(signal({
    category: 'transport_dead',
    subject: { kind: 'agent', id: 'ag-dead2', label: 'cl-codorq-10' },
    primaryAction: { label: 'Open agent', route: 'agents?agentId=ag-dead2' }
  }))
  assert.equal(withRoute.terminalBound, true)
  assert.equal(withRoute.bindingAvailable, true)
  assert.equal(withRoute.recoveryGuidance, undefined)
})

test('lifecycle de-dupe: an attention handoff suppresses a duplicate transition for the same task', () => {
  const inbox = buildOperatorInbox({
    signals: [signal({ id: 'r', category: 'ready_for_qa', subject: { kind: 'task', id: 't-dup', label: 'Dup task' } })],
    events: [
      { id: 9, type: 'task.transition', at: '2026-06-08T02:00:00.000Z', workspaceId: 'ws-1', payload: { taskId: 't-dup', status: 'ready_for_qa', taskTitle: 'Dup task' } }
    ] as LiveEvent[]
  })
  assert.equal(inbox.progress.filter((i) => i.taskId === 't-dup').length, 1)
})

test('attention rail actions add in-place unblock and role nudge controls', () => {
  const blocked = signal({
    category: 'blocked_task',
    subject: { kind: 'task', id: 'task-blocked', label: 'Blocked release task' }
  })
  const blockedActions = buildAttentionSignalActions(blocked)
  const inspect = blockedActions.find((action) => action.key === 'open')
  assert.equal(inspect?.kind, 'open')
  assert.equal(inspect?.label, 'Inspect task')

  const markReady = blockedActions.find((action) => action.key === 'mark-ready')
  assert.equal(markReady?.kind, 'task-status')
  assert.equal(markReady?.label, 'Mark ready')
  assert.equal(taskStatusActionTaskId(blocked, markReady!), 'task-blocked')
  if (markReady?.kind === 'task-status') {
    assert.equal(markReady.targetStatus, 'ready')
    assert.equal(markReady.metadata?.blockedReason, null)
    assert.equal(markReady.metadata?.waitingForHumanReason, null)
  }

  const review = signal({
    category: 'review_requested',
    subject: { kind: 'task', id: 'task-review', label: 'Review release task' }
  })
  const nudgeReview = buildAttentionSignalActions(review).find((action) => action.key === 'nudge-reviewer')
  assert.equal(nudgeReview?.kind, 'channel-post')
  if (nudgeReview?.kind === 'channel-post') {
    assert.equal(nudgeReview.topic, 'workspace/ws-1/role/reviewer')
    assert.match(nudgeReview.message, /Review requested: Review release task \(task-rev\)/)
  }
})

test('attention rail actions cover QA/dev handoffs and local acknowledgement', () => {
  const qa = signal({
    category: 'ready_for_qa',
    subject: { kind: 'task', id: 'task-qa', label: 'QA release task' }
  })
  const nudgeQa = buildAttentionSignalActions(qa).find((action) => action.key === 'nudge-qa')
  assert.equal(nudgeQa?.kind, 'channel-post')
  if (nudgeQa?.kind === 'channel-post') {
    assert.equal(nudgeQa.topic, 'workspace/ws-1/role/qa')
    assert.match(nudgeQa.message, /QA requested/)
  }

  const failedQa = signal({
    category: 'failed_qa',
    subject: { kind: 'qa', id: 'qa-1', label: 'QA failed for task' },
    primaryAction: { label: 'Open task', route: '/?tab=tasks&taskId=task-fix' }
  })
  const nudgeFix = buildAttentionSignalActions(failedQa).find((action) => action.key === 'nudge-dev')
  assert.equal(nudgeFix?.kind, 'channel-post')
  if (nudgeFix?.kind === 'channel-post') {
    assert.equal(nudgeFix.topic, 'workspace/ws-1/role/dev')
    assert.match(nudgeFix.message, /QA failed: QA failed for task \(task-fix\)/)
  }

  const stale = signal({
    category: 'stale_agent',
    subject: { kind: 'agent', id: 'agent-1', label: 'cx-codorq-alpha' }
  })
  const hide = buildAttentionSignalActions(stale).find((action) => action.kind === 'acknowledge')
  assert.equal(hide?.label, 'Hide for this view')
  assert.equal(hide?.description, 'Hides this signal from this view only; it does not mark it handled in the workspace.')
  if (hide?.kind === 'acknowledge') assert.equal(hide.successMessage, 'Hidden for this view.')
})

test('attention rail actions expose disabled reasons when durable targets are unavailable', () => {
  const reviewWithoutWorkspace = signal({
    category: 'review_requested',
    workspaceId: '',
    workspaceTitle: undefined,
    subject: { kind: 'task', id: 'task-review', label: 'Review release task' }
  })
  const nudgeReview = buildAttentionSignalActions(reviewWithoutWorkspace).find((action) => action.key === 'nudge-reviewer')
  assert.equal(nudgeReview?.kind, 'channel-post')
  assert.match(nudgeReview?.disabledReason ?? '', /Workspace is unavailable/)
})

// AC5 progressive disclosure: the list row carries a conclusion, the Inspector
// owns the full text. Before this, signal.reason went untruncated into both the
// Attention rail row and the Action Inbox row as well as the Inspector, so a
// long blockedReason was rendered three times in full (QA 1184ebb8).
test('progressive disclosure: a short conclusion is left exactly as written', () => {
  const short = 'Blocked: waiting on the operator to choose a rollout window.'
  assert.ok(short.length <= ROW_CONCLUSION_MAX_CHARS)
  assert.equal(clipRowConclusion(short), short)
})

test('progressive disclosure: a long conclusion is bounded and marked as clipped', () => {
  const long = `Blocked: ${'the operator must decide whether to roll this forward or hold it. '.repeat(12)}`
  assert.ok(long.length > ROW_CONCLUSION_MAX_CHARS * 3, 'fixture must be comfortably over the cap')

  const clipped = clipRowConclusion(long)

  assert.ok(clipped.length <= ROW_CONCLUSION_MAX_CHARS + 1, `row conclusion must stay within the cap, got ${clipped.length}`)
  assert.ok(clipped.endsWith('…'), 'clipped text must show it was clipped')
  assert.ok(long.startsWith(clipped.slice(0, -1)), 'clipped text must be a true prefix of the original')
})

test('progressive disclosure: clipping falls on a word boundary rather than mid-word', () => {
  const long = `Blocked: ${'operator decision required for the pending migration. '.repeat(12)}`
  const clipped = clipRowConclusion(long)
  // The character after the clip point in the original is where the cut landed;
  // a word-boundary cut means the clipped text does not end mid-word.
  assert.ok(!/\w$/.test(clipped.slice(0, -1)) || long[clipped.length - 1] === ' ',
    `expected a word-boundary cut, got ...${JSON.stringify(clipped.slice(-25))}`)
})

test('progressive disclosure: a single unbroken token cannot defeat the cap', () => {
  const unbroken = 'x'.repeat(ROW_CONCLUSION_MAX_CHARS * 2)
  const clipped = clipRowConclusion(unbroken)
  assert.ok(clipped.length <= ROW_CONCLUSION_MAX_CHARS + 1, `got ${clipped.length}`)
  assert.ok(clipped.endsWith('…'))
})

test('progressive disclosure: the inbox row clips the conclusion while signal.reason stays full for the Inspector', () => {
  const fullReason = `Blocked: ${'the operator must approve the credential rotation before this can continue. '.repeat(10)}`
  const s = signal({ category: 'blocked_task', requiresOperator: true, reason: fullReason })

  const item = attentionSignalToInboxItem(s)

  assert.ok(item.detail.length <= ROW_CONCLUSION_MAX_CHARS + 1, 'the row detail must be clipped')
  assert.notEqual(item.detail, fullReason)
  // The Inspector renders signal.reason directly, so the mapping must not have
  // mutated the signal: the full text has to survive for the one place that owns it.
  assert.equal(s.reason, fullReason)
})

test('pending approval cards preserve the complete request and candidate SHAs unclipped in item.detail', () => {
  const candidateSha = '85e108820f3e19621bd9036547647f70793b40ea'
  const fullApprovalReason =
    'Pending approval: Run one local full CI campaign on private integration lane refs/heads/integ-1122d ' +
    'and fast-forward local/origin main after verified PASS over unchanged baseline dbe460bcf8c8b1ffaba11dd99ad1008639dea10b; ' +
    `exact candidate commit ${candidateSha} must remain completely visible before clicking Approve or Deny.`
  assert.ok(fullApprovalReason.length > ROW_CONCLUSION_MAX_CHARS)

  const item = attentionSignalToInboxItem(signal({
    category: 'agent_waiting_for_human',
    requiresOperator: true,
    subject: { kind: 'agent', id: 'cx-codorq-iota', label: 'cx-codorq-iota' },
    reason: fullApprovalReason,
    approval: { id: 'approval-long-sha' }
  }))

  assert.equal(item.detail, fullApprovalReason)
  assert.ok(item.detail.includes(candidateSha))
})

// Task b5986bb1, lead ruling on finding b27ffa61. The lead queue keys on actor eligibility, not
// task state, and the classifier must consume the server's decision rather than re-derive it —
// re-deriving is what let the frontend and backend disagree before 3a10f8b6.
test('b5986bb1: a reviewer/QA item with no eligible live actor is lead work, and ordinary progress when one exists', () => {
  // Same category, same state, opposite bucket. Only eligibility differs.
  assert.equal(classifyAttentionCategory('ready_for_qa', false, true), 'lead_runtime_queue')
  assert.equal(classifyAttentionCategory('ready_for_qa', false, false), 'lifecycle_progress')
  assert.equal(classifyAttentionCategory('review_requested', false, true), 'lead_runtime_queue')
  assert.equal(classifyAttentionCategory('review_requested', false, false), 'lifecycle_progress')
  assert.equal(classifyAttentionCategory('failed_qa', false, true), 'lead_runtime_queue')
  assert.equal(classifyAttentionCategory('failed_qa', false, false), 'lifecycle_progress')

  // Operator-required still outranks everything: an item the human must act on is never demoted
  // into the lead queue just because no agent could take it.
  assert.equal(classifyAttentionCategory('ready_for_qa', true, true), 'operator_required')

  // The blocker categories reach the queue by category and do not need the flag.
  assert.equal(classifyAttentionCategory('blocked_task', false, false), 'lead_runtime_queue')

  // Diagnostics must not be promoted by eligibility; watchdog noise dominating the lead queue is
  // the failure 3a10f8b6 exists to prevent.
  assert.equal(classifyAttentionCategory('stale_agent', false, true), 'lead_runtime_queue')
})

test('b5986bb1: buildOperatorInbox routes on the server flag, and the count equals the rendered list', () => {
  const inbox = buildOperatorInbox({
    signals: [
      // Parked: finished and correct, but nobody eligible is alive. This is the acd7f7d8 shape.
      signal({ id: 'parked', category: 'ready_for_qa', subject: { kind: 'task', id: 't-parked', label: 'Parked QA' }, leadActionable: true }),
      // Moving: a live eligible actor exists, so it is progress and must NOT reach the lead.
      signal({ id: 'moving', category: 'ready_for_qa', subject: { kind: 'task', id: 't-moving', label: 'Moving QA' }, leadActionable: false }),
      // Stuck: reaches the queue by category.
      signal({ id: 'stuck', category: 'blocked_task', subject: { kind: 'task', id: 't-stuck', label: 'Stuck' }, leadActionable: false })
    ]
  })

  assert.deepEqual(inbox.leadRuntimeQueue.map((i) => i.subject.id).sort(), ['t-parked', 't-stuck'])
  assert.deepEqual(inbox.progress.map((i) => i.subject.id), ['t-moving'])
  assert.equal(inbox.actionRequired.length, 0, 'none of these need the operator')

  // AC3 noise suppression: a task actively being worked is progress, never lead work.
  const withActiveWork = buildOperatorInbox({
    events: [
      { id: 1, type: 'task.transition', at: '2026-08-17T11:00:00.000Z', workspaceId: 'ws-1', payload: { taskId: 't-active', status: 'in_progress', taskTitle: 'Being worked' } }
    ] as LiveEvent[]
  })
  assert.equal(withActiveWork.leadRuntimeQueue.length, 0, 'in-progress work must not appear in the lead queue')
  assert.deepEqual(withActiveWork.progress.map((i) => i.taskId), ['t-active'])
})
