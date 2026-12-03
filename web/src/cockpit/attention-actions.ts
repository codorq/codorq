import type { TaskStatus } from '../shared/status'
import type { AttentionSignal } from './types'
import { attentionSignalTaskId, compactTaskId } from './task-reference'
import { needsOperatorClarification } from './operator-inbox'

type ActionBase = {
  key: string
  label: string
  description?: string
  disabledReason?: string
}

export type AttentionSignalAction =
  | (ActionBase & {
      kind: 'open'
    })
  | (ActionBase & {
      kind: 'task-status'
      targetStatus: TaskStatus
      metadata?: Record<string, unknown>
      successMessage: string
    })
  | (ActionBase & {
      kind: 'channel-post'
      topic: string
      message: string
      successMessage: string
    })
  | (ActionBase & {
      kind: 'acknowledge'
      successMessage: string
    })
  // Clearing a provider suppression re-opens autonomous dispatch for a family or an agent, so it
  // asks first and says exactly what it will re-open.
  | (ActionBase & {
      kind: 'capacity-clear'
      agentId: string
      confirmMessage: string
      successMessage: string
    })

function taskIdFromSignal(signal: AttentionSignal): string | undefined {
  return attentionSignalTaskId(signal)
}

function taskRef(signal: AttentionSignal): string {
  const taskId = taskIdFromSignal(signal)
  return taskId ? `${signal.subject.label} (${compactTaskId(taskId)})` : signal.subject.label
}

function roleNudgeAction(
  signal: AttentionSignal,
  role: 'dev' | 'reviewer' | 'qa',
  label: string,
  reason: string
): AttentionSignalAction {
  const topic = signal.workspaceId ? `workspace/${signal.workspaceId}/role/${role}` : ''
  return {
    key: `nudge-${role}`,
    kind: 'channel-post',
    label,
    topic,
    message: `${reason}: ${taskRef(signal)}. Run workspace_my_work and claim if eligible.`,
    successMessage: `${label} posted.`,
    disabledReason: topic ? undefined : 'Workspace is unavailable for this signal.'
  }
}

function markReadyAction(signal: AttentionSignal): AttentionSignalAction {
  return {
    key: 'mark-ready',
    kind: 'task-status',
    label: 'Mark ready',
    targetStatus: 'ready',
    metadata: {
      blockedReason: null,
      waitingForHumanReason: null,
      operatorUnblockedAt: new Date().toISOString()
    },
    successMessage: 'Task marked ready.',
    disabledReason: taskIdFromSignal(signal) ? undefined : 'Task id is unavailable for this signal.'
  }
}

function capacityClearAction(signal: AttentionSignal): AttentionSignalAction {
  const capacity = signal.capacity
  const scopeLabel = capacity?.scope === 'family' ? `the ${capacity.family} family` : signal.subject.label
  const timed = capacity?.nextRetryAt && Number.isFinite(Date.parse(capacity.nextRetryAt))
    ? `It would otherwise resume on its own after ${capacity.nextRetryAt}.`
    : 'It has no timed reset, so it stays until cleared.'
  // Two honest refusals rather than a button that fails: a suppression can outlive every agent it
  // named, and the clear endpoint is addressed by agent id.
  const disabledReason = !capacity
    ? 'This signal carries no suppression record to clear.'
    : !capacity.agentId
      ? 'No agent of this family is live, so there is no agent to send the clearance to. Clear it from the agent view once one registers.'
      : undefined
  return {
    key: 'capacity-clear',
    kind: 'capacity-clear',
    label: 'Resume dispatch',
    agentId: capacity?.agentId || '',
    confirmMessage: `Clear the provider-capacity suppression for ${scopeLabel}? ${timed} Clearing it re-opens autonomous dispatch; it does not restart work that was already stopped.`,
    successMessage: 'Suppression cleared; dispatch re-opened.',
    disabledReason
  }
}

export function buildAttentionSignalActions(signal: AttentionSignal): AttentionSignalAction[] {
  const actions: AttentionSignalAction[] = [
    {
      key: 'open',
      kind: 'open',
      // This action selects the item inside the Cockpit Inspector; it does not
      // follow primaryAction.route. Keep its label distinct from the Inspector's
      // full-page navigation action so two different behaviors never both read
      // as "Open task".
      label: signal.subject.kind === 'task' ? 'Inspect task' : 'Inspect details'
    }
  ]

  if ((signal.category === 'blocked_task' || (signal.category === 'human_requested' && !needsOperatorClarification(signal))) && signal.subject.kind === 'task') {
    actions.push(markReadyAction(signal))
  }

  if (signal.category === 'review_requested' && signal.subject.kind === 'task') {
    actions.push(roleNudgeAction(signal, 'reviewer', 'Nudge review', 'Review requested'))
  }

  if (signal.category === 'ready_for_qa' && signal.subject.kind === 'task') {
    actions.push(roleNudgeAction(signal, 'qa', 'Nudge QA', 'QA requested'))
  }

  if (signal.category === 'ready_for_dev' && signal.subject.kind === 'task') {
    actions.push(roleNudgeAction(signal, 'dev', 'Nudge dev', 'Development handoff ready'))
  }

  if (signal.category === 'failed_qa') {
    actions.push(roleNudgeAction(signal, 'dev', 'Nudge fix', 'QA failed'))
  }

  if (signal.category === 'provider_capacity') {
    actions.push(capacityClearAction(signal))
  }

  if (signal.category === 'stale_agent' || signal.category === 'unread_mention') {
    actions.push({
      key: 'acknowledge',
      kind: 'acknowledge',
      label: 'Hide for this view',
      description: 'Hides this signal from this view only; it does not mark it handled in the workspace.',
      successMessage: 'Hidden for this view.'
    })
  }

  return actions
}

export function taskStatusActionTaskId(signal: AttentionSignal, action: AttentionSignalAction): string | undefined {
  if (action.kind !== 'task-status') return undefined
  return taskIdFromSignal(signal)
}
