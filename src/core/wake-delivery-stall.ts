// A stalled wake delivery episode, read from the durable directed-wake redelivery marker that
// `recordDirectedWakeRedeliveryMarkerAsync` writes on every non-self-clearing refusal of a wake for
// assigned work. The marker is task metadata, so the episode survives a runtime restart. A
// check-in consumes it, and a claim, reassignment or cancellation moves the task out of the state
// this reader accepts, which is how an episode resolves without a separate store (task 70d90967).
//
// Pure: callers pass the task, its current stage entry time and the clock.

import { describeWakeRefusal } from './wake-refusal.js'

// The scheduler retries an assigned-not-claimed wake on a 120 s cooldown that doubles with each
// no-op. Three refused attempts spanning at least ten minutes is past that cadence, so a one-off
// refusal or a refusal that the next retry clears stays quiet.
export const WAKE_STALL_MIN_ATTEMPTS = 3
export const WAKE_STALL_MIN_AGE_MS = 10 * 60_000

// The pane is in use by its own agent or by a human. Waiting is the right answer, so these are
// never reported as a stall, however long they last.
const TRANSIENT_DEFERRALS: ReadonlySet<string> = new Set([
  'target_busy_agent_work_visible',
  'target_busy_before_insert',
  'target_busy_before_submit',
  'target_claude_composer_occupied',
  'user_input_present'
])

// Deliberate holds and suppressions with their own gate or their own Cockpit signal. Repeating them
// as a stalled wake would duplicate the signal or report an intended hold as a failure.
const INTENTIONAL_OR_SIGNALLED_ELSEWHERE: ReadonlySet<string> = new Set([
  'workspace_paused_or_draining',
  'release_planning_only',
  'release_selective_not_opted',
  'release_task_held',
  'agent_paused',
  'provider_capacity_blocked',
  'scheduler_disabled',
  'no_terminal_control',
  'non_terminal_agent',
  'opencode_native_tui_attention_only'
])
const INTENTIONAL_PREFIXES = ['agent_family_paused:', 'agent_family_disabled:']

// The runtime itself works these off: a pending lifecycle directive is delivered first, and an
// unreadable composer or an unconfirmed earlier paste is retried at the normal cadence. They belong
// in the lead/runtime queue, not in front of the operator.
const AUTOMATIC_RECOVERY: ReadonlySet<string> = new Set([
  'target_composer_not_receptive',
  'claude_wake_insertion_pending'
])
const AUTOMATIC_RECOVERY_PREFIXES = ['pending_context_directive_takes_precedence']

export type WakeDeliveryRecovery = 'automatic' | 'operator'

export interface WakeDeliveryStall {
  taskId: string
  agentId: string
  // tmux target the runtime last tried, when it had one.
  pane?: string
  reasonCode: string
  attempts: number
  episodeStartedAt: string
  lastAttemptAt: string
  recovery: WakeDeliveryRecovery
  nextStep: string
}

export function classifyWakeRefusalRecovery(reasonCode: string): WakeDeliveryRecovery | null {
  if (TRANSIENT_DEFERRALS.has(reasonCode)) return null
  if (INTENTIONAL_OR_SIGNALLED_ELSEWHERE.has(reasonCode)) return null
  if (INTENTIONAL_PREFIXES.some((prefix) => reasonCode.startsWith(prefix))) return null
  if (AUTOMATIC_RECOVERY.has(reasonCode)) return 'automatic'
  if (AUTOMATIC_RECOVERY_PREFIXES.some((prefix) => reasonCode.startsWith(prefix))) return 'automatic'
  return 'operator'
}

export function readWakeDeliveryStall(
  task: { id: string; metadata?: Record<string, unknown> | null },
  input: { stageEnteredAt?: string; nowMs: number }
): WakeDeliveryStall | null {
  const metadata = task.metadata || {}
  const marker = readRecord(metadata.directedWakeRedelivery)
  if (!marker || readString(marker.state) !== 'pending') return null

  const agentId = readString(marker.agentId)
  // A reassignment ends the episode for the old agent; the new pin starts its own.
  if (!agentId || agentId !== readString(metadata.assignedAgentId)) return null

  const reasonCode = readString(marker.reason)
  const lastAttemptAt = readTimestamp(marker.createdAt)
  if (!reasonCode || !lastAttemptAt) return null

  // The marker is not cleared when a task changes stage. One written before the task entered its
  // current stage belongs to work that has since advanced.
  const stageEnteredMs = input.stageEnteredAt ? Date.parse(input.stageEnteredAt) : Number.NaN
  if (Number.isFinite(stageEnteredMs) && Date.parse(lastAttemptAt) < stageEnteredMs) return null

  const recovery = classifyWakeRefusalRecovery(reasonCode)
  if (!recovery) return null

  // `attempts` counts stall-eligible refusals only (busy, draft and hold refusals never add to it),
  // and `episodeStartedAt` is the first of them.
  const attempts = typeof marker.attempts === 'number'
    ? Math.floor(marker.attempts)
    : legacyAttempts(metadata, agentId)
  if (attempts < WAKE_STALL_MIN_ATTEMPTS) return null
  const episodeStartedAt = readTimestamp(marker.episodeStartedAt) || lastAttemptAt
  if (input.nowMs - Date.parse(episodeStartedAt) < WAKE_STALL_MIN_AGE_MS) return null

  return {
    taskId: task.id,
    agentId,
    pane: readString(marker.target),
    reasonCode,
    attempts,
    episodeStartedAt,
    lastAttemptAt,
    recovery,
    nextStep: describeWakeRefusal(reasonCode).nextStep
  }
}

// Markers written before episodes were counted carry no attempts. The backoff counter written in
// the same update is the closest durable count; it omits busy deferrals, which never stall anyway.
function legacyAttempts(metadata: Record<string, unknown>, agentId: string): number {
  const backoff = readRecord(metadata.wakeBackoff)
  if (!backoff || readString(backoff.agentId) !== agentId) return 1
  return typeof backoff.consecutiveNoOpCount === 'number' && backoff.consecutiveNoOpCount >= 1
    ? Math.floor(backoff.consecutiveNoOpCount)
    : 1
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readTimestamp(value: unknown): string | undefined {
  const text = readString(value)
  return text && Number.isFinite(Date.parse(text)) ? text : undefined
}
