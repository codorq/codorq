import type { AgentFamily } from '../shared-agent-families.js'

export type SessionWatchdogStatus = 'ok' | 'idle' | 'stalled'

export interface SessionWatchdogTaskInput {
  id: string
  title: string
  status: string
  inProgressSince?: string
  lastActivityAt?: string
  firstWorkEvidenceAt?: string
}

export interface SessionWatchdogBindingInput {
  status: 'live' | 'stale' | 'replaced' | 'transport_dead'
  lastHeartbeatAt?: string
}

export interface SessionWatchdogInput {
  agentId: string
  family: AgentFamily | string
  activityState?: string
  activityReason?: string
  binding?: SessionWatchdogBindingInput | null
  task?: SessionWatchdogTaskInput | null
  previousAlertAt?: string
  nowMs?: number
  stallMs?: number
  alertCooldownMs?: number
}

export interface SessionWatchdogResult {
  agentId: string
  status: SessionWatchdogStatus
  reason: string
  recommendation: string
  shouldAlert: boolean
  rateLimited: boolean
  actionExecuted: false
  taskId?: string
  taskTitle?: string
  stalledForMs?: number
}

const DEFAULT_STALL_MS = 10 * 60 * 1000
const DEFAULT_ALERT_COOLDOWN_MS = 10 * 60 * 1000

export function evaluateSessionWatchdog(input: SessionWatchdogInput): SessionWatchdogResult {
  const nowMs = input.nowMs ?? Date.now()
  const stallMs = input.stallMs ?? DEFAULT_STALL_MS
  const alertCooldownMs = input.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS
  const activeWorkSince =
    readTimestamp(input.task?.lastActivityAt) ??
    readTimestamp(input.task?.firstWorkEvidenceAt) ??
    readTimestamp(input.task?.inProgressSince)
  const stalledForMs = activeWorkSince === undefined ? undefined : nowMs - activeWorkSince
  const taskIsActive = input.task
    ? input.task.status === 'in_progress' || input.task.status === 'review_in_progress' || input.task.status === 'qa_in_progress'
    : false
  const thinking = `${input.activityState || ''} ${input.activityReason || ''}`.toLowerCase().includes('thinking')
  const recentlyUseful = input.task?.lastActivityAt ? nowMs - readTimestamp(input.task.lastActivityAt)! < stallMs : false

  if (!taskIsActive) {
    return baseResult(input, 'idle', 'agent has no active task assignment', 'No watchdog recovery is needed.')
  }

  if (recentlyUseful) {
    return baseResult(input, 'ok', 'recent task_activity_ping evidence exists', 'No watchdog recovery is needed.')
  }

  if (!input.binding) {
    return alertResult(input, {
      nowMs,
      alertCooldownMs,
      reason: 'active task has no terminal binding',
      recommendation: familyNoBindingRecommendation(input.family),
      stalledForMs
    })
  }

  if (input.binding.status === 'transport_dead') {
    return alertResult(input, {
      nowMs,
      alertCooldownMs,
      reason: 'terminal transport is dead while task is active',
      recommendation: familyTransportDeadRecommendation(input.family),
      stalledForMs
    })
  }

  if (stalledForMs !== undefined && stalledForMs >= stallMs) {
    return alertResult(input, {
      nowMs,
      alertCooldownMs,
      reason: thinking
        ? 'agent appears to be thinking without recent task_activity_ping evidence'
        : 'active task has no recent useful activity evidence',
      recommendation: familyRecommendation(input.family, thinking),
      stalledForMs
    })
  }

  return baseResult(input, 'ok', 'activity is within watchdog window', 'No watchdog recovery is needed.')
}

function baseResult(
  input: SessionWatchdogInput,
  status: SessionWatchdogStatus,
  reason: string,
  recommendation: string
): SessionWatchdogResult {
  return {
    agentId: input.agentId,
    status,
    reason,
    recommendation,
    shouldAlert: false,
    rateLimited: false,
    actionExecuted: false,
    taskId: input.task?.id,
    taskTitle: input.task?.title
  }
}

function alertResult(
  input: SessionWatchdogInput,
  opts: {
    nowMs: number
    alertCooldownMs: number
    reason: string
    recommendation: string
    stalledForMs?: number
  }
): SessionWatchdogResult {
  const previousAlertMs = readTimestamp(input.previousAlertAt)
  const rateLimited = previousAlertMs !== undefined && opts.nowMs - previousAlertMs < opts.alertCooldownMs
  return {
    agentId: input.agentId,
    status: 'stalled',
    reason: opts.reason,
    recommendation: opts.recommendation,
    shouldAlert: !rateLimited,
    rateLimited,
    actionExecuted: false,
    taskId: input.task?.id,
    taskTitle: input.task?.title,
    stalledForMs: opts.stalledForMs
  }
}

function familyRecommendation(family: string, thinking: boolean): string {
  if (family === 'antigravity') {
    return thinking
      ? 'Manual recovery only: press Esc/Ctrl-C in the Antigravity terminal, then run /compress when control returns.'
      : 'Manual recovery only: inspect the Antigravity terminal; if it is stuck, press Esc/Ctrl-C, then run /compress when control returns.'
  }
  if (family === 'claude') {
    return 'Manual recovery only: inspect the Claude terminal and compact or restart according to operator policy.'
  }
  if (family === 'codex') {
    return 'Manual recovery only: inspect the Codex terminal and continue, compact, or restart according to operator policy.'
  }
  return 'Manual recovery only: inspect the terminal-backed session before taking any family-specific recovery step.'
}

function familyNoBindingRecommendation(family: string): string {
  if (family === 'antigravity') {
    return 'Manual recovery only: locate the Antigravity session binding, then reattach/restore terminal visibility before continuing.'
  }
  if (family === 'claude') {
    return 'Manual recovery only: locate the Claude binding, reattach the terminal session, and continue manually.'
  }
  if (family === 'codex') {
    return 'Manual recovery only: locate the Codex binding and reattach or restart terminal session manually before continuing.'
  }
  return 'Manual recovery only: locate and reattach the terminal binding before continuing.'
}

function familyTransportDeadRecommendation(family: string): string {
  if (family === 'antigravity') {
    return 'Manual recovery only: restart or reattach the Antigravity terminal session before continuing.'
  }
  if (family === 'claude') {
    return 'Manual recovery only: restart or reattach the Claude terminal session before continuing.'
  }
  if (family === 'codex') {
    return 'Manual recovery only: restart or reattach the Codex terminal session before continuing.'
  }
  return 'Manual recovery only: restart or reattach the terminal-backed session before continuing.'
}

function readTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}
