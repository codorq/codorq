import { readStringValue } from './metadata-utils.js'

/**
 * Opt-in Jira In Progress synchronization.
 *
 * When the operator enables `jiraInProgressSyncEnabled` (default false), a task transition into
 * `in_progress` for a task carrying a Jira reference writes a structured, durable synchronization
 * requirement onto the task row (`metadata.jiraSync`). The acting agent executes the Jira side
 * with its own Jira MCP/tool and records the outcome here. The runtime never calls Jira itself
 * and stores no Jira credentials: a missing tool or a failed Jira call must never roll back or
 * block the valid Codorq transition, so every function in this module is pure and non-throwing.
 */

export const JIRA_SYNC_OUTCOME_STATUSES = [
  'success',
  'already_active',
  'unavailable',
  'failed'
] as const

export type JiraSyncOutcomeStatus = (typeof JIRA_SYNC_OUTCOME_STATUSES)[number]

export interface JiraSyncOutcome {
  status: JiraSyncOutcomeStatus
  at: string
  byAgentId?: string
  detail?: string
}

export interface JiraSyncRequirement {
  required: true
  ticket: string
  requestedAt: string
  requestedByAgentId?: string
  instruction: string
  outcome?: JiraSyncOutcome
}

const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d+$/

export function isJiraSyncOutcomeStatus(value: unknown): value is JiraSyncOutcomeStatus {
  return typeof value === 'string' && (JIRA_SYNC_OUTCOME_STATUSES as readonly string[]).includes(value)
}

/** True when the raw reference is a Jira issue key (PROJ-123) or a Jira browse URL. */
export function isJiraIssueReference(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const value = raw.trim()
  if (!value) return false
  if (JIRA_ISSUE_KEY_PATTERN.test(value)) return true
  return value.includes('/browse/')
}

/**
 * Reads the task's Jira reference. `jiraTicket` is explicit and wins; otherwise `primaryRef` or
 * the first `relatedRefs` entry that looks like a Jira issue is used. Non-Jira references
 * (GitHub/Linear/...) are ignored so the opt-in never fires for other trackers.
 */
export function extractJiraTicketReference(
  metadata: Record<string, unknown> | undefined
): string | null {
  if (!metadata) return null
  const jiraTicket = readStringValue(metadata.jiraTicket)
  if (jiraTicket) return jiraTicket
  const primaryRef = metadata.primaryRef
  if (isJiraIssueReference(primaryRef)) return primaryRef.trim()
  const relatedRefs = metadata.relatedRefs
  if (Array.isArray(relatedRefs)) {
    for (const entry of relatedRefs) {
      if (isJiraIssueReference(entry)) return entry.trim()
    }
  }
  return null
}

export function buildJiraInProgressSyncInstruction(ticket: string): string {
  return [
    `Jira In Progress synchronization is required for ${ticket}.`,
    'Use an available Jira MCP/tool to verify the linked Jira issue; if it is not already in an active In Progress state, transition it to In Progress.',
    'Then record the outcome on this task via task_update metadata.jiraSync.outcome with status success | already_active | unavailable | failed (plus at, byAgentId, detail).',
    'A missing Jira tool or a failed Jira call must never block or roll back this Codorq in_progress transition; record the failure as evidence instead.'
  ].join(' ')
}

export function buildJiraInProgressSyncRequirement(input: {
  ticket: string
  now: string
  actorAgentId?: string
}): JiraSyncRequirement {
  return {
    required: true,
    ticket: input.ticket,
    requestedAt: input.now,
    ...(input.actorAgentId ? { requestedByAgentId: input.actorAgentId } : {}),
    instruction: buildJiraInProgressSyncInstruction(input.ticket)
  }
}

/**
 * Merges the structured requirement onto task metadata when a Jira reference exists. Returns the
 * metadata unchanged when there is no reference, so disabled-by-reference and enabled-without-
 * reference transitions behave exactly as before.
 */
export function withJiraInProgressSyncRequirement(
  metadata: Record<string, unknown> | undefined,
  input: { now: string; actorAgentId?: string }
): Record<string, unknown> | undefined {
  const ticket = extractJiraTicketReference(metadata)
  if (!ticket) return metadata
  return {
    ...(metadata || {}),
    jiraSync: buildJiraInProgressSyncRequirement({
      ticket,
      now: input.now,
      actorAgentId: input.actorAgentId
    })
  }
}

/**
 * Normalizes an agent-supplied `metadata.jiraSync.outcome` write. Unknown or malformed input is
 * rejected (returns null) so the durable evidence only ever carries one of the four canonical
 * outcomes.
 */
export function normalizeJiraSyncOutcome(
  raw: unknown,
  input: { now: string; actorAgentId?: string }
): JiraSyncOutcome | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (!isJiraSyncOutcomeStatus(record.status)) return null
  const at = readStringValue(record.at) || input.now
  const byAgentId = readStringValue(record.byAgentId) || input.actorAgentId
  const detail = readStringValue(record.detail)
  return {
    status: record.status,
    at,
    ...(byAgentId ? { byAgentId } : {}),
    ...(detail ? { detail } : {})
  }
}

/**
 * Applies an agent-supplied `metadata.jiraSync.outcome` write after the ordinary metadata merge.
 * A malformed or unknown status is dropped rather than stored, so the durable evidence can only
 * ever carry one of the four canonical outcomes; the rest of the requirement is left untouched.
 */
export function withNormalizedJiraSyncOutcome(
  metadata: Record<string, unknown> | undefined,
  input: { now: string; actorAgentId?: string }
): Record<string, unknown> | undefined {
  if (!metadata) return metadata
  const jiraSync = metadata.jiraSync
  if (!jiraSync || typeof jiraSync !== 'object' || Array.isArray(jiraSync)) return metadata
  const record = jiraSync as Record<string, unknown>
  if (record.outcome === undefined) return metadata

  const outcome = normalizeJiraSyncOutcome(record.outcome, input)
  const nextJiraSync = { ...record }
  if (outcome) nextJiraSync.outcome = outcome
  else delete nextJiraSync.outcome
  return { ...metadata, jiraSync: nextJiraSync }
}
