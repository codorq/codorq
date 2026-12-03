import { readTaskStageEntryAt } from './task-execution-tracking.js'
import { readTaskActivityAt } from './task-activity-clock.js'
import { sodExceptionFor } from './sod-exception.js'
import { agentEndState } from './agent-end-state.js'
import { deriveContextLifecycleChecks, resolveContextPolicy } from './context-policy.js'
import type { MemoryService } from './service.js'
import type { TaskRecord } from './task-record-types.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { QaResultRecord, ReviewFindingRecord } from './findings.js'
import type { WorkspaceRecord } from './workspaces.js'
import { TaskStatus } from '../tasks/status.js'
import { TaskKind } from '../shared-task-kinds.js'
import { formatProviderCapacityStatus, readProviderCapacitySuppressions } from './provider-capacity.js'
import { readSourceSodActors } from './task-stage-routing.js'
import { readSodSourceFallbackSelection, sodSourceFallbackSelectionFor } from './sod-source-fallback.js'
import { readWakeDeliveryStall } from './wake-delivery-stall.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import { readWorkspaceFamilyPause } from './scheduler-assignment.js'

export type AttentionCategory =
  | 'human_requested'
  | 'failed_qa'
  | 'blocked_task'
  | 'agent_waiting_for_human'
  | 'agent_blocked'
  | 'transport_dead'
  | 'stale_agent'
  | 'review_requested'
  | 'ready_for_qa'
  | 'ready_for_dev'
  | 'unread_mention'
  | 'provider_capacity'
  | 'wake_delivery_stalled'

export type AttentionSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface AttentionSignal {
  id: string
  category: AttentionCategory
  severity: AttentionSeverity
  workspaceId: string
  workspaceTitle?: string
  subject: { kind: 'task' | 'agent' | 'channel' | 'review' | 'qa'; id: string; label: string }
  taskId?: string
  agentEndState?: 'lost' | 'unknown'
  reason: string
  detectedAt: string
  age?: { staleSinceMs: number }
  primaryAction?: { label: string; route: string }
  // Provider-capacity suppressions only. Says which provider refused, at which scope, and whether
  // the suppression ends on a clock or needs an explicit operator clearance - the distinction
  // between "wait" and "act" that prose in `reason` cannot carry reliably. `subjectPresent` is false
  // when the suppression outlived every agent it applied to, which is still a real suppression.
  capacity?: {
    provider: string
    kind: string
    scope: 'agent' | 'family'
    family: string
    agentId?: string
    nextRetryAt?: string
    clearRequired: boolean
    subjectPresent: boolean
  }
  // Stalled wake delivery only (task 70d90967): the facts of one unresolved episode, read from the
  // durable redelivery marker. Never carries prompt text.
  wakeDelivery?: {
    agentId: string
    agentLabel: string
    pane?: string
    reasonCode: string
    attempts: number
    episodeStartedAt: string
    lastAttemptAt: string
    recovery: 'automatic' | 'operator'
  }
  approval?: { id: string }
  // The exact operator decision/action being requested, distinct from
  // `subject.label` (the blocked task's own title). Only set for signals that
  // genuinely ask the operator to decide something; a card must not use the
  // task title as if it were the requested action (task 0b7ff5cc).
  requestedAction?: string
  // Structured references to any deliverable the requesting task actually
  // produced. Deliberately not derived by guessing from `reason` prose --
  // an empty array is the honest "no artifact produced" signal, not a
  // missing field to paper over (task 0b7ff5cc AC2/AC3).
  artifactRefs?: Array<{ label: string; path: string }>
  // Durable, per-signal actor classification: true only when the next required
  // actor is the human operator (waitingForHumanReason, requiredActor ===
  // 'operator', ownerAgent === 'human', or a pending approval row). Required
  // on every signal so the frontend never has to re-derive this from category
  // name or prose matching (task 3a10f8b6).
  requiresOperator: boolean
  // True when the item needs a ROUTING DECISION from the lead: its next stage has no live agent
  // that both holds the required role and is eligible under separation of duties. State alone
  // cannot answer this, which is why it is computed here and not inferred from the category
  // (lead ruling on task b5986bb1). Work that is finished, correct and parked because nobody
  // eligible is alive is the highest-value thing a lead can be shown, and it is invisible under
  // any state-only rule.
  leadActionable: boolean
  // Server-owned operator-gate classification (task 50646319). Present on every signal that
  // asks a human for something or that used to: 'decision' is a genuine, current, unresolved
  // operator decision with a known action; 'clarification' is human-owned work whose decision is
  // not stated, shown separately and never as urgent; 'informational' is lead/runtime-owned
  // remediation (a dead transport, a clock-bound guard refusal, a container close) that must not
  // read as an operator action. `evidence` names the read-time facts behind the class.
  operatorGate?: OperatorGate
}

export type OperatorGateState = 'decision' | 'clarification' | 'informational'

export interface OperatorGate {
  state: OperatorGateState
  owner: 'operator' | 'lead_runtime'
  action?: string
  consequence: string
  urgency: { since: string; ageMs: number }
  evidence: string[]
}

export interface AttentionResult {
  generatedAt: string
  signals: AttentionSignal[]
  counts: {
    bySeverity: { critical: number; high: number; medium: number; low: number }
    byCategory: Record<AttentionCategory, number>
    // Actor-aware totals derived from signal.requiresOperator, not raw signal
    // count or category name, so a header count never claims operator
    // attention for items the operator has nothing to do with (task 3a10f8b6 AC6).
    operatorActionRequired: number
    // Human-owned items whose decision is not stated; counted apart from genuine decisions.
    operatorClarification: number
    leadRuntimeQueue: number
    // Work deliberately kept out of the active queues (meta/OTS/demo tags,
    // parked items, blocked rows past the rail cap), reported so the header
    // never silently under-counts.
    hidden: {
      metaTagged: number
      parked: number
      blockedOverflow: number
    }
  }
}

export interface AttentionQuery {
  workspaceId?: string
  namespace?: string
  minSeverity?: AttentionSeverity
}

const SEVERITY_ORDER: Record<AttentionSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
}

const CATEGORY_SEVERITY: Record<AttentionCategory, AttentionSeverity> = {
  human_requested: 'critical',
  failed_qa: 'high',
  transport_dead: 'high',
  blocked_task: 'high',
  agent_waiting_for_human: 'critical',
  agent_blocked: 'high',
  stale_agent: 'medium',
  review_requested: 'medium',
  unread_mention: 'medium',
  ready_for_qa: 'low',
  ready_for_dev: 'low',
  provider_capacity: 'high',
  wake_delivery_stalled: 'high'
}

const BLOCKED_TASK_SIGNAL_LIMIT = 5

export interface AttentionDeps {
  service: MemoryService
}

export async function computeAttention(
  deps: AttentionDeps,
  query: AttentionQuery
): Promise<AttentionResult> {
  const { service } = deps
  const generatedAt = new Date().toISOString()
  const generatedAtMs = Date.parse(generatedAt)
  const signals: AttentionSignal[] = []
  
  const namespace = query.namespace || 'work'
  let hiddenMetaTagged = 0
  let hiddenParked = 0
  let hiddenBlockedOverflow = 0

  // 1. Resolve Workspaces
  let workspaces: WorkspaceRecord[] = []
  if (query.workspaceId) {
    const ws = await service.getWorkspaceByIdAsync(query.workspaceId)
    if (ws) workspaces = [ws]
  } else {
    workspaces = await service.listWorkspacesAsync({ includeArchived: false })
    workspaces = workspaces.filter(ws => ws.namespace === namespace)
  }

  for (const ws of workspaces) {
    const listId = `${namespace}::workspace-${ws.id}`
    
    // FETCH DATA
    const [
      activeTasks,
      blockedTasksRaw,
      readyForReviewTasksRaw,
      readyForQaTasksRaw,
      readyTasksRaw,
      qaFailedTasksRaw,
      changesRequiredTasksRaw,
      testedTasksRaw,
      agents,
      latestQaResults,
      pendingApprovals,
      recoveryTasks
    ] = await Promise.all([
      service.listTasksByStatusAsync(listId, 'in_progress', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'blocked', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'ready_for_review', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'ready_for_qa', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'ready', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'qa_failed', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'changes_required', { limit: 100 }),
      service.listTasksByStatusAsync(listId, 'tested', { limit: 100 }),
      service.listRegisteredAgentsAsync(ws.id, { includeEnded: true }),
      service.listLatestQaResultsForTasksAsync(ws.id),
      service.listPendingApprovalsAsync(ws.id),
      service.listAgentRecoveryTasksAsync(listId)
    ])

    // Meta/OTS/demo-tagged and parked work never enters the active queues;
    // it is counted so the header can say what was hidden.
    const keepVisible = (items: TaskRecord[]): TaskRecord[] => items.filter((task) => {
      if (hasExcludedTag(task)) {
        hiddenMetaTagged++
        return false
      }
      if (isParkedTask(task)) {
        hiddenParked++
        return false
      }
      return true
    })
    const blockedTasks = { items: keepVisible((blockedTasksRaw as any).items) }
    const readyForReviewTasks = { items: keepVisible((readyForReviewTasksRaw as any).items) }
    const readyForQaTasks = { items: keepVisible((readyForQaTasksRaw as any).items) }
    const readyTasks = { items: keepVisible((readyTasksRaw as any).items) }
    const qaFailedTasks = keepVisible((qaFailedTasksRaw as any).items)
    const qaFailedTaskIds = new Set(qaFailedTasks.map((task) => task.id))
    // Read only for stalled wake delivery. Filtered without counting, so the hidden totals keep
    // describing the queues they always described.
    const wakeOnlyVisible = (items: TaskRecord[]): TaskRecord[] => items.filter((task) => !hasExcludedTag(task) && !isParkedTask(task))
    const changesRequiredTasks = wakeOnlyVisible((changesRequiredTasksRaw as any).items)
    const testedTasks = wakeOnlyVisible((testedTasksRaw as any).items)

    // Persistent operator decisions come from the open cycle, never a transient terminal prompt.
    const cycles = await service.listContextLifecycleCyclesAsync(ws.id)
    const bindings = await service.listTerminalBindings(ws.id)
    for (const check of deriveContextLifecycleChecks({ cycles, bindings, agents, policy: resolveContextPolicy(ws.metadata), nowMs: generatedAtMs })) {
      const cycle = cycles.find(c => check.id.endsWith(`:${c.id}`))
      if (!cycle || cycle.status !== 'awaiting_operator') continue
      signals.push({
        id: check.id, category: 'human_requested', severity: check.severity,
        workspaceId: ws.id, workspaceTitle: ws.title,
        subject: { kind: 'agent', id: cycle.agentId, label: agents.find(a => a.id === cycle.agentId)?.displayName || cycle.agentId },
        reason: check.detail, requestedAction: check.title, detectedAt: cycle.issuedAt,
        requiresOperator: true, leadActionable: false,
        primaryAction: { label: 'Manage pending reset', route: `/admin?workspaceId=${encodeURIComponent(ws.id)}` },
        operatorGate: { state: 'decision', owner: 'operator', action: check.title,
          consequence: 'Manual reset remains pending; ordinary agent work continues.',
          urgency: { since: cycle.issuedAt, ageMs: Math.max(0, generatedAtMs - Date.parse(cycle.issuedAt)) },
          evidence: [`cycle:${cycle.id}`, 'checkpoint acknowledgement is not reset completion'] }
      })
    }

    // CATEGORY 1: human_requested, CATEGORY 1b: blocked_task
    const pendingApprovalIds = new Set(pendingApprovals.map((a) => a.id))
    let blockedTaskSignalCount = 0
    for (const task of (blockedTasks as any).items) {
      const operatorReason = readOperatorBlockedReason(task, pendingApprovalIds)
      if (operatorReason) {
        const gate = classifyTaskOperatorGate(task, operatorReason, generatedAtMs)
        signals.push({
          id: `human_requested:task:${task.id}`,
          category: 'human_requested',
          severity: CATEGORY_SEVERITY['human_requested'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'task', id: task.id, label: task.title },
          taskId: task.id,
          reason: operatorReason.reason,
          requestedAction: operatorReason.isStructuredDecision ? operatorReason.reason : 'Details required',
          artifactRefs: readTaskArtifactRefs(task),
          detectedAt: task.updatedAt,
          age: { staleSinceMs: gate.urgency.ageMs },
          primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
          requiresOperator: true,
          leadActionable: false,
          operatorGate: gate
        })
        continue
      }

      if (blockedTaskSignalCount >= BLOCKED_TASK_SIGNAL_LIMIT) {
        hiddenBlockedOverflow++
        continue
      }
      blockedTaskSignalCount++
      const blockedReason = readGenericBlockedReason(task)
      signals.push({
        id: `blocked_task:task:${task.id}`,
        category: 'blocked_task',
        severity: CATEGORY_SEVERITY['blocked_task'],
        workspaceId: ws.id,
        workspaceTitle: ws.title,
        subject: { kind: 'task', id: task.id, label: task.title },
        taskId: task.id,
        reason: blockedReason ? `Blocked: ${blockedReason}` : 'Blocked task needs follow-up.',
        detectedAt: task.updatedAt,
        primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
        // Not operator-actionable: an ordinary blocked task is agent/lead
        // routable (dependency, decomposition, reassignment) unless
        // readOperatorBlockedReason found a durable operator signal above.
        requiresOperator: false,
        leadActionable: false
      })
    }

    // CATEGORY 2: failed_qa. A failed QA result is a current alert only while
    // the task is still in qa_failed; once it is reworked, reviewed, done or
    // cancelled the QA row stays in history but is no longer attention.
    for (const [taskId, qa] of latestQaResults.entries()) {
      if (qa.outcome === 'fail' && qaFailedTaskIds.has(taskId)) {
        signals.push({
          id: `failed_qa:qa:${qa.id}`,
          category: 'failed_qa',
          severity: CATEGORY_SEVERITY['failed_qa'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'qa', id: qa.id, label: 'QA failed' },
          taskId,
          reason: `QA check failed: ${qa.notes || 'No notes'}`,
          detectedAt: qa.createdAt,
          primaryAction: { label: 'View QA Result', route: `/?tab=tasks&taskId=${taskId}` },
          requiresOperator: false,
          leadActionable: computeLeadActionable('failed_qa', undefined, agents)
        })
      }
    }

    // CATEGORY 3: agent_waiting_for_human, derived from the approvals table
    // directly rather than the agent-row metadata.activityState mirror. That
    // flag is rebuilt via read-modify-write on the agent's whole metadata blob
    // (updateAgentInstanceAsync), so any concurrent writer that reads the agent
    // before this flag lands and writes after it silently clobbers it. The
    // approvals table row is written directly and is the durable source of
    // truth already queried by listPendingApprovals, so it cannot be clobbered
    // by an unrelated agent-metadata update.
    for (const approval of pendingApprovals) {
      const agent = agents.find(a => a.id === approval.agentId)
      const taskId = readNonEmptyString(approval.metadata?.taskId) || undefined
      signals.push({
        id: `agent_waiting_for_human:approval:${approval.id}`,
        category: 'agent_waiting_for_human',
        severity: CATEGORY_SEVERITY['agent_waiting_for_human'],
        workspaceId: ws.id,
        workspaceTitle: ws.title,
        subject: { kind: 'agent', id: approval.agentId, label: agent?.displayName || approval.agentId },
        taskId,
        reason: `Pending approval: ${approval.description}`,
        detectedAt: approval.createdAt,
        primaryAction: { label: 'Inspect Agent', route: `/?tab=agents&agentId=${approval.agentId}` },
        approval: { id: approval.id },
        requiresOperator: true,
        leadActionable: false,
        operatorGate: {
          state: 'decision',
          owner: 'operator',
          action: `Decide approval for ${agent?.displayName || approval.agentId}`,
          consequence: 'The agent stays waiting for human input until this approval is decided.',
          urgency: { since: approval.createdAt, ageMs: ageMsSince(approval.createdAt, generatedAtMs) },
          evidence: [`approval ${approval.id} is pending at read time`]
        }
      })
    }

    // CATEGORY 4 & 5: transport_dead / stale_agent
    const nowMs = Date.now()
    const capacitySignals = readProviderCapacitySuppressions(ws).filter((suppression) =>
      !suppression.nextRetryAt || !Number.isFinite(Date.parse(suppression.nextRetryAt)) || Date.parse(suppression.nextRetryAt) > nowMs
    )
    for (const suppression of capacitySignals) {
      const subjectAgent = suppression.scope === 'agent'
        ? agents.find((agent) => agent.id === suppression.agentId)
        : agents.find((agent) => agent.family === suppression.family)
      // A suppression outlives the agents it suppressed: a family-wide one can be recorded and then
      // every agent of that family exits or lapses, and dropping the signal here made a real,
      // uncleared suppression disappear from Attention exactly when it was most complete. The record
      // is the source of truth, so it is reported with or without a live subject, and the clear
      // action is offered only when there is an agent id to send it to.
      const subjectId = suppression.scope === 'agent'
        ? (suppression.agentId || subjectAgent?.id)
        : subjectAgent?.id
      const clearableAgentId = suppression.agentId || subjectAgent?.id
      signals.push({
        id: `provider_capacity:${suppression.scope}:${suppression.scope === 'family' ? suppression.family : (subjectId || suppression.family)}`,
        category: 'provider_capacity',
        severity: CATEGORY_SEVERITY.provider_capacity,
        workspaceId: ws.id,
        workspaceTitle: ws.title,
        subject: {
          kind: 'agent',
          id: subjectId || `${suppression.family}-family`,
          label: suppression.scope === 'family'
            ? `${suppression.family} family`
            : (subjectAgent?.displayName || suppression.agentId || suppression.family)
        },
        reason: formatProviderCapacityStatus(suppression),
        detectedAt: suppression.detectedAt,
        // The operator needs to tell a provider refusal apart from a policy decision, and to know
        // whether this one ends on a clock or needs a hand. Structured rather than parsed back out
        // of `reason`, which is prose.
        capacity: {
          provider: suppression.provider,
          kind: suppression.kind,
          scope: suppression.scope,
          family: suppression.family,
          agentId: clearableAgentId,
          nextRetryAt: suppression.nextRetryAt,
          clearRequired: suppression.clearRequired,
          subjectPresent: Boolean(subjectAgent)
        },
        primaryAction: subjectId
          ? { label: 'Inspect Agent', route: `/?tab=agents&agentId=${subjectId}` }
          : undefined,
        // A suppression that needs an explicit operator clearance is a decision; one that ends on
        // a clock is a guard refusal the lead/runtime handles, so it must not read as urgent.
        requiresOperator: suppression.clearRequired,
        leadActionable: !suppression.clearRequired,
        operatorGate: suppression.clearRequired
          ? {
              state: 'decision',
              owner: 'operator',
              action: `Clear the ${suppression.provider} capacity suppression for ${subjectAgent?.displayName || suppression.family}`,
              consequence: 'No automated wake reaches the affected agent(s) until the suppression is cleared.',
              urgency: { since: suppression.detectedAt, ageMs: ageMsSince(suppression.detectedAt, generatedAtMs) },
              evidence: [`${suppression.kind} suppression requires explicit clearance`]
            }
          : {
              state: 'informational',
              owner: 'lead_runtime',
              consequence: suppression.nextRetryAt
                ? `Wakes resume automatically after ${suppression.nextRetryAt}.`
                : 'Wakes resume automatically when the provider recovers.',
              urgency: { since: suppression.detectedAt, ageMs: ageMsSince(suppression.detectedAt, generatedAtMs) },
              evidence: [`${suppression.kind} suppression is clock-bound; no operator clearance required`]
            }
      })
    }
    for (const agent of agents) {
      const endState = agentEndState(agent)
      if (endState === 'closed') continue
      const taskId = recoveryTasks.get(agent.id) || readAgentTaskId(agent)
      const runtimeSignal = readAgentRuntimeAttention(agent)
      if (runtimeSignal) {
        signals.push({
          id: `${runtimeSignal.category}:agent:${agent.id}`,
          category: runtimeSignal.category,
          severity: CATEGORY_SEVERITY[runtimeSignal.category],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'agent', id: agent.id, label: agent.displayName },
          taskId,
          reason: runtimeSignal.reason,
          detectedAt: runtimeSignal.detectedAt,
          primaryAction: { label: 'Inspect Agent', route: `/?tab=agents&agentId=${agent.id}` },
          // A runtime blocker is agent/lead routable (retry, reassign, unblock);
          // it is not by itself a durable operator signal.
          requiresOperator: false,
          leadActionable: false
        })
      }

      if (endState !== 'open' && (recoveryTasks.has(agent.id) || ws.leadAgentId === agent.id)) {
        signals.push({
          id: `transport_dead:agent:${agent.id}`,
          category: 'transport_dead',
          agentEndState: endState === 'unknown' ? 'unknown' : 'lost',
          severity: CATEGORY_SEVERITY['transport_dead'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'agent', id: agent.id, label: agent.displayName },
          taskId,
          reason: endState === 'unknown'
            ? 'Agent is inactive; end reason unknown. Outstanding work or lead ownership needs recovery.'
            : 'Agent connection ended unexpectedly; outstanding work or lead ownership needs recovery.',
          detectedAt: agent.lastHeartbeatAt || agent.registeredAt,
          primaryAction: { label: 'Inspect Agent', route: `/?tab=agents&agentId=${agent.id}` },
          // Operator decision 2026-10-06 (0.5 UI closeout, question 3): a dead transport is always
          // lead-owned. It never produces a generic "restore transport" operator action.
          requiresOperator: false,
          leadActionable: true,
          operatorGate: {
            state: 'informational',
            owner: 'lead_runtime',
            consequence: 'The agent cannot be woken until the lead recovers or retires it.',
            urgency: {
              since: agent.lastHeartbeatAt || agent.registeredAt,
              ageMs: ageMsSince(agent.lastHeartbeatAt || agent.registeredAt, generatedAtMs)
            },
            evidence: ['agent status is transport_dead at read time; dead transports are lead-owned']
          }
        })
      } else if (agent.status === 'active' && !agent.isLive) {
        const lastActivityAt = agent.lastHeartbeatAt || agent.registeredAt
        const ageMs = nowMs - new Date(lastActivityAt).getTime()
        signals.push({
          id: `stale_agent:agent:${agent.id}`,
          category: 'stale_agent',
          severity: CATEGORY_SEVERITY['stale_agent'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'agent', id: agent.id, label: agent.displayName },
          taskId,
          reason: 'Agent is active but not live (heartbeat TTL exceeded)',
          detectedAt: lastActivityAt,
          age: { staleSinceMs: ageMs },
          primaryAction: { label: 'Inspect Agent', route: `/?tab=agents&agentId=${agent.id}` },
          requiresOperator: false,
          leadActionable: false
        })
      }
    }

    // CATEGORY 6: review_requested (ready_for_review > 10 min)
    const TEN_MIN_MS = 10 * 60 * 1000
    for (const task of (readyForReviewTasks as any).items) {
      const stageEnteredAt = readTaskStageEntryAt(task.metadata, 'ready_for_review') || readTaskActivityAt(task)
      const ageMs = nowMs - new Date(stageEnteredAt).getTime()
      if (ageMs > TEN_MIN_MS) {
        signals.push({
          id: `review_requested:task:${task.id}`,
          category: 'review_requested',
          severity: CATEGORY_SEVERITY['review_requested'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'task', id: task.id, label: task.title },
          taskId: task.id,
          reason: 'Review requested but not claimed for > 10 min',
          detectedAt: stageEnteredAt,
          age: { staleSinceMs: ageMs },
          primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
          requiresOperator: false,
          leadActionable: computeLeadActionable('review_requested', task.metadata, agents)
        })
      }
    }

    // CATEGORY 7: ready_for_qa (ready_for_qa > 10 min)
    for (const task of (readyForQaTasks as any).items) {
      const stageEnteredAt = readTaskStageEntryAt(task.metadata, 'ready_for_qa') || readTaskActivityAt(task)
      const ageMs = nowMs - new Date(stageEnteredAt).getTime()
      if (ageMs > TEN_MIN_MS) {
        signals.push({
          id: `ready_for_qa:task:${task.id}`,
          category: 'ready_for_qa',
          severity: CATEGORY_SEVERITY['ready_for_qa'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'task', id: task.id, label: task.title },
          taskId: task.id,
          reason: 'QA requested but not claimed for > 10 min',
          detectedAt: stageEnteredAt,
          age: { staleSinceMs: ageMs },
          primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
          requiresOperator: false,
          leadActionable: computeLeadActionable('ready_for_qa', task.metadata, agents)
        })
      }
    }

    // CATEGORY 8: ready_for_dev (ready status with assigned but no live session)
    for (const task of (readyTasks as any).items) {
      const assignedAgentId = task.metadata?.assignedAgentId
      if (assignedAgentId) {
        const agent = agents.find(a => a.id === assignedAgentId)
        if (!agent || !agent.isLive) {
          signals.push({
            id: `ready_for_dev:task:${task.id}`,
            category: 'ready_for_dev',
            severity: CATEGORY_SEVERITY['ready_for_dev'],
            workspaceId: ws.id,
            workspaceTitle: ws.title,
            subject: { kind: 'task', id: task.id, label: task.title },
            taskId: task.id,
            reason: `Task assigned to ${assignedAgentId} but agent is not live`,
            detectedAt: task.updatedAt,
            primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
            requiresOperator: false,
            leadActionable: true
          })
        }
      }
    }

    // CATEGORY 8b: wake_delivery_stalled. Assigned work whose wakes keep being refused past the
    // retry cadence (task 70d90967). Read from the durable redelivery marker, so it survives a
    // restart and resolves on check-in, claim, reassignment or cancellation. A held task is quiet.
    const wakeStatusTasks: TaskRecord[] = [
      ...(readyTasks as any).items,
      ...(readyForReviewTasks as any).items,
      ...(readyForQaTasks as any).items,
      ...changesRequiredTasks,
      ...qaFailedTasks,
      ...testedTasks
    ]
    for (const task of wakeStatusTasks) {
      const stall = readWakeDeliveryStall(task, {
        stageEnteredAt: readTaskStageEntryAt(task.metadata, task.status),
        nowMs: generatedAtMs
      })
      if (!stall) continue
      const agent = agents.find((candidate) => candidate.id === stall.agentId)
      // A pause or hold started after the episode stops further wakes, so the last refusal reason
      // can still read as a delivery failure. Holds are checked here, at read time, instead.
      if (resolveWorkspaceHold(ws, agent?.family, generatedAtMs)) continue
      if (agent && (agent.metadata?.paused === true || readWorkspaceFamilyPause(ws, agent.family))) continue
      // The status listing carries metadata but not the release hold column; read it only for the
      // rare task that has a stalled episode.
      if ((await service.getTaskByIdAsync(task.id))?.releaseExecution === 'hold') continue
      const agentLabel = agent?.displayName || stall.agentId
      const paneText = stall.pane ? ` in pane ${stall.pane}` : ''
      const facts = `${stall.attempts} wake attempts to ${agentLabel}${paneText} refused since ${stall.episodeStartedAt}, last ${stall.lastAttemptAt} (${stall.reasonCode})`
      const operator = stall.recovery === 'operator'
      signals.push({
        id: `wake_delivery_stalled:task:${task.id}:agent:${stall.agentId}:${stall.episodeStartedAt}`,
        category: 'wake_delivery_stalled',
        severity: CATEGORY_SEVERITY.wake_delivery_stalled,
        workspaceId: ws.id,
        workspaceTitle: ws.title,
        subject: { kind: 'task', id: task.id, label: task.title },
        taskId: task.id,
        reason: `Assigned work not picked up: ${facts}. ${stall.nextStep}`,
        detectedAt: stall.episodeStartedAt,
        age: { staleSinceMs: ageMsSince(stall.episodeStartedAt, generatedAtMs) },
        primaryAction: { label: 'Open task', route: `/?tab=tasks&taskId=${task.id}` },
        wakeDelivery: {
          agentId: stall.agentId,
          agentLabel,
          pane: stall.pane,
          reasonCode: stall.reasonCode,
          attempts: stall.attempts,
          episodeStartedAt: stall.episodeStartedAt,
          lastAttemptAt: stall.lastAttemptAt,
          recovery: stall.recovery
        },
        requiresOperator: operator,
        leadActionable: !operator,
        operatorGate: operator
          ? {
              state: 'decision',
              owner: 'operator',
              action: `Check ${agentLabel}'s terminal${paneText} so it can pick up this task`,
              consequence: `${stall.nextStep} Until then the task waits; the lead can also reassign it.`,
              urgency: { since: stall.episodeStartedAt, ageMs: ageMsSince(stall.episodeStartedAt, generatedAtMs) },
              evidence: [facts]
            }
          : {
              state: 'informational',
              owner: 'lead_runtime',
              consequence: `The runtime keeps retrying at its normal cadence. ${stall.nextStep}`,
              urgency: { since: stall.episodeStartedAt, ageMs: ageMsSince(stall.episodeStartedAt, generatedAtMs) },
              evidence: [facts]
            }
      })
    }

    // CATEGORY 9: unread_mention (operator topic match in last 30 min)
    const instructionsTopic = `workspace/${ws.id}/instructions`
    const history = await service.listChannelHistoryAsync(instructionsTopic, 50)
    const thirtyMinAgo = new Date(nowMs - 30 * 60 * 1000).toISOString()
    for (const msg of history) {
      // Every claim of a workspace-scoped task posts an automatic ASSIGNMENT to this topic for the
      // assignee; it is routing bookkeeping, not an instruction anyone has left unread.
      if (msg.metadata?.kind === 'assignment') continue
      if (msg.timestamp >= thirtyMinAgo) {
        // v1: count all posts to operator topics as potential unread mentions
        signals.push({
          id: `unread_mention:channel:${msg.timestamp}:${msg.sender}`,
          category: 'unread_mention',
          severity: CATEGORY_SEVERITY['unread_mention'],
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          subject: { kind: 'channel', id: instructionsTopic, label: `Instruction from ${msg.sender}` },
          reason: `Instruction posted: "${msg.message.slice(0, 50)}..."`,
          detectedAt: msg.timestamp,
          primaryAction: { label: 'Open Channel', route: `/?tab=channels&topic=${encodeURIComponent(instructionsTopic)}` },
          requiresOperator: false,
          leadActionable: false
        })
      }
    }
  }

  // Final filtering and ordering
  const minSeverityScore = query.minSeverity && SEVERITY_ORDER[query.minSeverity] !== undefined ? SEVERITY_ORDER[query.minSeverity] : 0
  const filteredSignals = signals.filter(s => SEVERITY_ORDER[s.severity] >= minSeverityScore)
  
  filteredSignals.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]
    if (sevDiff !== 0) return sevDiff
    const timeDiff = b.detectedAt.localeCompare(a.detectedAt)
    if (timeDiff !== 0) return timeDiff
    return a.subject.id.localeCompare(b.subject.id)
  })

  const countsBySeverity = { critical: 0, high: 0, medium: 0, low: 0 }
  const countsByCategory: Record<AttentionCategory, number> = {
    human_requested: 0,
    failed_qa: 0,
    blocked_task: 0,
    agent_waiting_for_human: 0,
    agent_blocked: 0,
    transport_dead: 0,
    stale_agent: 0,
    review_requested: 0,
    ready_for_qa: 0,
    ready_for_dev: 0,
    unread_mention: 0,
    provider_capacity: 0,
    wake_delivery_stalled: 0
  }

  let operatorActionRequired = 0
  let operatorClarification = 0
  let leadRuntimeQueue = 0
  for (const s of filteredSignals) {
    countsBySeverity[s.severity]++
    countsByCategory[s.category]++
    if (s.requiresOperator) {
      if (s.operatorGate?.state === 'clarification') operatorClarification++
      else operatorActionRequired++
    } else if (s.category === 'blocked_task' || s.category === 'agent_blocked' || s.leadActionable) leadRuntimeQueue++
  }

  return {
    generatedAt,
    signals: filteredSignals,
    counts: {
      bySeverity: countsBySeverity,
      byCategory: countsByCategory,
      operatorActionRequired,
      operatorClarification,
      leadRuntimeQueue,
      hidden: {
        metaTagged: hiddenMetaTagged,
        parked: hiddenParked,
        blockedOverflow: hiddenBlockedOverflow
      }
    }
  }
}

// Mirrors the Tasks tab default exclusions (web/src/tasks/taskQuery.ts) so the
// Cockpit queues and the task list agree on what is not delivery work.
export const ATTENTION_EXCLUDED_TAGS: ReadonlySet<string> = new Set(['meta', 'ots-2026', 'article', 'demo'])
const PARKED_TAGS: ReadonlySet<string> = new Set(['parked', 'backlog'])

export function hasExcludedTag(task: Pick<TaskRecord, 'tags'>): boolean {
  return (task.tags ?? []).some((tag) => ATTENTION_EXCLUDED_TAGS.has(tag))
}

export function isParkedTask(task: Pick<TaskRecord, 'tags'>): boolean {
  return (task.tags ?? []).some((tag) => PARKED_TAGS.has(tag))
}

// Durable-only: every branch reads a closed metadata field, ownerAgent, or a
// pending approvals-table row. No prose regex matching against blockedReason/
// waitingFor free text (that was the bug: it could never distinguish a real
// operator block from an ordinary agent-routable one, and silently missed
// operator blocks that did not happen to use the matched wording).

// ---------------------------------------------------------------------------
// Lead-routing eligibility (task b5986bb1, implementing the lead ruling on b27ffa61).
//
// The question "does this need the lead?" cannot be answered from task state. The ruling: an item
// belongs in the lead queue when its next stage has no live agent that is BOTH role-capable and
// eligible under separation of duties, and belongs in progress when one exists. The error modes are
// asymmetric — a false positive costs the lead a glance, a false negative parks a P0 that only the
// lead can move while telling the lead it needs no attention — so the rule is deliberately
// inclusive when evidence is thin.
//
// Scope guard (AC6): these are three small lookups over data computeAttention already holds, not an
// eligibility engine. If this ever needs the scheduler's fit scoring, it belongs elsewhere.
// ---------------------------------------------------------------------------

/** The role that has to pick up a lifecycle signal's next stage, or null when it has no next stage. */
export function nextStageRequiredRole(category: AttentionCategory): string | null {
  if (category === 'review_requested') return 'reviewer'
  if (category === 'ready_for_qa') return 'qa'
  // A failed QA goes back to implementation, so the next actor is a dev.
  if (category === 'failed_qa') return 'dev'
  return null
}

/**
 * Agents barred from a task's next stage by separation of duties, read from durable task metadata.
 *
 * Stage-dependent, because SoD is not symmetric: a reviewer must not review what they implemented,
 * and QA must not verify what it implemented or reviewed — but after a QA failure the implementer is
 * exactly who SHOULD fix it, so the dev stage excludes nobody. Getting that backwards would report
 * a fixable task as unroutable.
 */
export function sodExcludedAgentIds(
  requiredRole: string,
  metadata: Record<string, unknown> | undefined
): string[] {
  const read = (key: string): string | null => {
    const value = metadata?.[key]
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }
  const implementer = read('lastImplementerAgentId')
  const reviewer = read('lastReviewerAgentId')
  const sourceActors = readSourceSodActors(metadata)
  const selectedAgentId = readSodSourceFallbackSelection(metadata)?.selectedAgentId
  const stageStatus = requiredRole === 'reviewer' ? 'ready_for_review' : requiredRole === 'qa' ? 'ready_for_qa' : undefined
  const fallbackSelectedId = selectedAgentId && sodSourceFallbackSelectionFor(metadata, stageStatus, selectedAgentId) ? selectedAgentId : undefined
  const sourceIds = [...sourceActors.implementers, ...sourceActors.reviewers].filter((id) => id !== fallbackSelectedId)
  if (requiredRole === 'reviewer') return [...new Set([implementer, ...sourceIds].filter((id): id is string => !!id && !sodExceptionFor(metadata, stageStatus, id)))]
  if (requiredRole === 'qa') return [...new Set([implementer, reviewer, ...sourceIds].filter((id): id is string => !!id && !sodExceptionFor(metadata, stageStatus, id)))]
  return []
}

/** True when some live agent holds the required role and is not barred from this task. */
export function hasLiveEligibleActor(input: {
  requiredRole: string
  agents: readonly { id: string; roles?: readonly string[]; isLive?: boolean }[]
  excludedAgentIds?: readonly string[]
}): boolean {
  const excluded = new Set(input.excludedAgentIds ?? [])
  return input.agents.some((agent) =>
    agent.isLive === true &&
    !excluded.has(agent.id) &&
    Array.isArray(agent.roles) &&
    agent.roles.includes(input.requiredRole)
  )
}

/** The per-signal lead-routing flag: no eligible live actor for the next stage. */
function computeLeadActionable(
  category: AttentionCategory,
  metadata: Record<string, unknown> | undefined,
  agents: readonly { id: string; roles?: readonly string[]; isLive?: boolean }[]
): boolean {
  const requiredRole = nextStageRequiredRole(category)
  if (!requiredRole) return false
  // A dormant workspace (nobody live at all) has no lead to route to either;
  // its queued handoffs are ordinary progress, not a routing decision.
  if (!agents.some((agent) => agent.isLive === true)) return false
  return !hasLiveEligibleActor({
    requiredRole,
    agents,
    excludedAgentIds: sodExcludedAgentIds(requiredRole, metadata)
  })
}

export interface OperatorBlockedReason {
  // Shown as the card/detail text; may embed free-form blockedReason prose.
  reason: string
  // True only when `reason` is itself the deliberate, structured decision text a lead/agent set
  // specifically to name what the operator must decide (currently: metadata.waitingForHumanReason).
  // False whenever `reason` was assembled by interpolating free-form blockedReason prose into a
  // template string -- that is guessing a decision out of prose, which the card must not present
  // as the requested action (task 0b7ff5cc AC3, finding b1455f38: the live 3821b8bd task has
  // ownerAgent 'human' and a long blockedReason describing the situation, not a decision, and
  // `Awaiting operator: ${blockedReason}` is exactly that prose promoted to a fake decision).
  isStructuredDecision: boolean
}

function ageMsSince(iso: string | undefined, nowMs: number): number {
  const sinceMs = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(sinceMs) ? Math.max(0, nowMs - sinceMs) : 0
}

// The "Needs you" inclusion contract (0.5 UI closeout proposal, section 8). An operator item is a
// decision only when the required actor is verified at read time and the decision is stated by a
// structured field; prose alone yields a clarification, never a guessed urgent decision. Exclusion
// needs evidence too: a human
// request leaves this classification only when its task is no longer blocked, its approval is
// decided, or a structured decision replaces the prose, all of which the caller already applies.
function classifyTaskOperatorGate(task: TaskRecord, operatorReason: OperatorBlockedReason, nowMs: number): OperatorGate {
  const metadata = task.metadata || {}
  const since = task.updatedAt
  const urgency = { since, ageMs: ageMsSince(since, nowMs) }
  if (operatorReason.isStructuredDecision) {
    return {
      state: 'decision',
      owner: 'operator',
      action: operatorReason.reason,
      consequence: 'The task stays blocked until the operator decides.',
      urgency,
      evidence: [
        metadata.waitingForHumanReason ? 'waitingForHumanReason is set' : 'a pending approval is linked',
        `task is blocked since ${since}`
      ]
    }
  }
  // A summary container is not excluded on its flag alone: section 8 permits a lead close only for
  // a summary whose children are all closed and whose operator holds are all met, and neither is
  // verified at this read (finding 6559c34d). It stays a clarification with its remaining clause.
  return {
    state: 'clarification',
    owner: 'operator',
    consequence: 'The task stays blocked until the lead states the decision or the operator inspects it.',
    urgency,
    evidence: [
      task.ownerAgent === 'human' ? 'ownerAgent is human' : 'requiredActor or blockedReason names the operator',
      'no structured decision text; prose is not promoted to a decision',
      ...(metadata.isSummaryTask === true
        ? ['isSummaryTask is true; child completion and remaining operator holds are not verified here']
        : [])
    ]
  }
}

function readOperatorBlockedReason(task: TaskRecord, pendingApprovalIds: ReadonlySet<string>): OperatorBlockedReason | null {
  const metadata = task.metadata || {}
  const waitingForHumanReason = readNonEmptyString(metadata.waitingForHumanReason)
  if (waitingForHumanReason) return { reason: waitingForHumanReason, isStructuredDecision: true }

  const blockedReason = readNonEmptyString(metadata.blockedReason)
  // 'Awaiting operator input' etc. below are synthesized status labels describing WHO must act,
  // not the specific decision they must make -- so isStructuredDecision stays false even though
  // there is no free-form prose being interpolated (finding f7c4b621).
  if (blockedReason === 'awaiting_operator') return { reason: 'Awaiting operator input', isStructuredDecision: false }

  if (readNonEmptyString(metadata.requiredActor) === 'operator') {
    return blockedReason
      ? { reason: `Awaiting operator: ${blockedReason}`, isStructuredDecision: false }
      : { reason: 'Awaiting operator decision', isStructuredDecision: false }
  }

  if (task.ownerAgent === 'human') {
    return blockedReason
      ? { reason: `Awaiting operator: ${blockedReason}`, isStructuredDecision: false }
      : { reason: 'Task is owned by the operator', isStructuredDecision: false }
  }

  const approvalId = readNonEmptyString(metadata.waitingForHumanApprovalId)
  if (approvalId && pendingApprovalIds.has(approvalId)) {
    return { reason: 'Pending operator approval', isStructuredDecision: true }
  }

  return null
}

// Only recognizes the same structured fields the rest of the runtime already writes
// (task-execution evidence branch/commit, or an explicit artifact/deliverable path).
// Deliberately does not scan `reason`/`blockedReason` prose for anything that looks
// like a path -- that would be guessing, which AC3 rules out.
function readTaskArtifactRefs(task: TaskRecord): Array<{ label: string; path: string }> {
  const metadata = task.metadata || {}
  const refs: Array<{ label: string; path: string }> = []

  const evidence = metadata.evidence
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence)) {
    const evidenceRecord = evidence as Record<string, unknown>
    const branch = readNonEmptyString(evidenceRecord.branch)
    const commit = readNonEmptyString(evidenceRecord.commit)
    if (branch || commit) {
      refs.push({ label: 'Branch/commit', path: [branch, commit].filter(Boolean).join(' @ ') })
    }
    const evidencePath = readNonEmptyString(evidenceRecord.path)
    if (evidencePath) refs.push({ label: 'Evidence', path: evidencePath })
  }

  const artifactPath = readNonEmptyString(metadata.artifactPath) || readNonEmptyString(metadata.deliverablePath)
  if (artifactPath) refs.push({ label: 'Artifact', path: artifactPath })

  return refs
}

function readGenericBlockedReason(task: TaskRecord): string | null {
  const metadata = task.metadata || {}
  return readNonEmptyString(metadata.blockedReason) ||
    readNonEmptyString(metadata.waitingFor) ||
    readNonEmptyString(metadata.blockedBy) ||
    null
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readAgentTaskId(agent: AgentInstanceRecord): string | undefined {
  const metadata = agent.metadata || {}
  return readNonEmptyString(metadata.taskId) ||
    readNonEmptyString(metadata.currentTaskId) ||
    readNonEmptyString(metadata.activeTaskId) ||
    undefined
}

function readAgentRuntimeAttention(agent: AgentInstanceRecord): {
  category: 'agent_blocked'
  reason: string
  detectedAt: string
} | null {
  const metadata = agent.metadata || {}
  const state = typeof metadata.activityState === 'string'
    ? metadata.activityState
    : typeof metadata.runtimeState === 'string'
      ? metadata.runtimeState
      : undefined
  // 'waiting_for_human' is deliberately not handled here; that signal is
  // derived from the approvals table (see CATEGORY 3 above) so it survives
  // the metadata read-modify-write race this flag is subject to.
  if (state !== 'blocked') return null

  const reason = typeof metadata.activityReason === 'string'
    ? metadata.activityReason
    : typeof metadata.blockedReason === 'string'
      ? metadata.blockedReason
      : 'Agent reported a runtime blocker'
  const detectedAt = typeof metadata.activityUpdatedAt === 'string'
    ? metadata.activityUpdatedAt
    : agent.lastHeartbeatAt || agent.registeredAt

  return {
    category: 'agent_blocked',
    reason,
    detectedAt
  }
}
