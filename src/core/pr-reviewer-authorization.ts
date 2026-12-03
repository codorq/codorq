import type { AgentInstanceRecord } from './agents-service.js'
import { readStringValue } from './metadata-utils.js'
import { roleSatisfies, type AgentRole } from '../agents.js'
import type { TaskRecord } from './task-record-types.js'
import type { WorkspaceRecord } from './workspaces.js'

// Read the protected field from the row being written so an ordinary writer cannot restore or
// erase a grant from an earlier snapshot. A positional SQLite input is bound twice.
export function preservePrReviewMetadataSql(
  engine: 'sqlite' | 'postgres',
  field: 'prReviewAuthorization' | 'exceptionalUsePrReviewers',
  next: string,
  current = 'metadata_json'
): string {
  if (engine === 'sqlite') {
    return `CASE WHEN json_type(${current}, '$.${field}') IS NULL
      THEN json_remove(COALESCE(${next}, '{}'), '$.${field}')
      ELSE json_set(COALESCE(${next}, '{}'), '$.${field}', ${current} -> '$.${field}') END`
  }
  return `((COALESCE(${next}::jsonb, '{}'::jsonb) - '${field}') ||
    CASE WHEN ${current}::jsonb ? '${field}'
      THEN jsonb_build_object('${field}', ${current}::jsonb -> '${field}')
      ELSE '{}'::jsonb END)::text`
}

export interface ExceptionalUsePrReviewerAuthorization {
  workspaceId: string
  aspects: string[]
  designatedBy: 'operator'
  designatedAt?: string
  source: 'operator_web' | 'workspace_policy'
}

export interface PrReviewAuthorizationMatch {
  authorization: ExceptionalUsePrReviewerAuthorization
  matchedAspect: string
  reason: string
}

const PR_REVIEW_TITLE_PREFIX_ASPECT_MAP: ReadonlyArray<[RegExp, string[]]> = [
  [/^\[review\s+a\]/i, ['a', 'review_a', 'correctness']],
  [/^\[review\s+b\]/i, ['b', 'review_b', 'integration']],
  [/^\[review\s+c\]/i, ['c', 'review_c', 'security']]
]

export function normalizePrReviewAspects(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const normalized = item.trim().toLowerCase()
    if (normalized) seen.add(normalized)
  }
  return [...seen]
}

/**
 * Removes self-asserted operator PR-review authorization from untrusted MCP
 * agent registration/update metadata so an agent cannot bypass the cost fence.
 */
export function stripSelfAssertedPrReviewAuthorization(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!metadata || !Object.prototype.hasOwnProperty.call(metadata, 'prReviewAuthorization')) {
    return metadata
  }
  const { prReviewAuthorization: _removed, ...rest } = metadata
  return rest
}

/**
 * Enforces operator-only provenance for `metadata.prReviewAuthorization` on agent updates:
 * - Non-operator writes attempting to set/clear `prReviewAuthorization` are rejected.
 * - Dropping the `reviewer` role revokes any existing authorization.
 * - Ordinary updates return true so SQL preserves the grant from the current row.
 */
export function mergePrReviewAuthorizationOnAgentUpdate(
  nextMetadata: Record<string, unknown>,
  requestedMetadata: Record<string, unknown> | undefined,
  requestedRoles: readonly AgentRole[] | undefined,
  allowWrite: boolean
): boolean {
  const hasRequestedKey = Boolean(
    requestedMetadata && Object.prototype.hasOwnProperty.call(requestedMetadata, 'prReviewAuthorization')
  )
  if (!allowWrite && hasRequestedKey) {
    throw new Error('prReviewAuthorization requires verified operator authority')
  }
  if (requestedRoles && !roleSatisfies('reviewer', requestedRoles)) {
    if (requestedMetadata?.prReviewAuthorization != null) {
      throw new Error('Agent must hold the reviewer role before granting PR-review aspect authorization.')
    }
    delete nextMetadata.prReviewAuthorization
    return false
  }
  if (allowWrite && hasRequestedKey) {
    if (requestedMetadata?.prReviewAuthorization == null) {
      delete nextMetadata.prReviewAuthorization
    } else {
      nextMetadata.prReviewAuthorization = requestedMetadata.prReviewAuthorization
    }
    return false
  }
  return true
}

/**
 * Builds durable operator-controlled PR-reviewer authorization metadata for an agent
 * when designated through an operator web endpoint.
 */
export function buildOperatorPrReviewAuthorization(input: {
  workspaceId: string
  roles: readonly string[]
  aspects: unknown
  now?: string
}): ExceptionalUsePrReviewerAuthorization | null {
  if (!roleSatisfies('reviewer', input.roles as readonly AgentRole[])) return null
  const aspects = normalizePrReviewAspects(input.aspects)
  if (aspects.length === 0) return null
  return {
    workspaceId: input.workspaceId,
    aspects,
    designatedBy: 'operator',
    designatedAt: input.now ?? new Date().toISOString(),
    source: 'operator_web'
  }
}

function readAgentMetadataPrReviewAuthorization(
  agent: Pick<AgentInstanceRecord, 'workspaceId' | 'metadata'>
): ExceptionalUsePrReviewerAuthorization | null {
  const raw = agent.metadata?.prReviewAuthorization
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.designatedBy !== 'operator') return null
  if (record.source !== 'operator_web' && record.source !== 'workspace_policy') return null
  const workspaceId = readStringValue(record.workspaceId)
  if (!workspaceId || workspaceId !== agent.workspaceId) return null
  const aspects = normalizePrReviewAspects(record.aspects)
  if (aspects.length === 0) return null
  const designatedAt = readStringValue(record.designatedAt)
  return {
    workspaceId,
    aspects,
    designatedBy: 'operator',
    ...(designatedAt ? { designatedAt } : {}),
    source: record.source
  }
}

function readWorkspacePolicyPrReviewAuthorization(
  agent: Pick<AgentInstanceRecord, 'id' | 'workspaceId'>,
  workspace: { id?: string; metadata?: Record<string, unknown> } | null | undefined
): ExceptionalUsePrReviewerAuthorization | null {
  if (!workspace || !workspace.id || workspace.id !== agent.workspaceId) return null
  const raw = workspace.metadata?.exceptionalUsePrReviewers
  if (!raw || typeof raw !== 'object') return null

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      const entryAgentId = readStringValue(record.agentId)
      if (!entryAgentId || entryAgentId !== agent.id) continue
      const aspects = normalizePrReviewAspects(record.aspects)
      if (aspects.length === 0) continue
      return {
        workspaceId: workspace.id,
        aspects,
        designatedBy: 'operator',
        source: 'workspace_policy'
      }
    }
    return null
  }

  const map = raw as Record<string, unknown>
  const entry = map[agent.id]
  if (entry) {
    const aspects = Array.isArray(entry)
      ? normalizePrReviewAspects(entry)
      : typeof entry === 'object' && !Array.isArray(entry)
        ? normalizePrReviewAspects((entry as Record<string, unknown>).aspects)
        : []
    if (aspects.length > 0) {
      return {
        workspaceId: workspace.id,
        aspects,
        designatedBy: 'operator',
        source: 'workspace_policy'
      }
    }
  }
  return null
}

/**
 * Resolves verifiable operator-controlled PR-reviewer authorization for an agent
 * in its own workspace. Returns null for self-declared roles or missing provenance.
 */
export function resolveOperatorPrReviewerAuthorization(
  agent: Pick<AgentInstanceRecord, 'id' | 'workspaceId' | 'roles' | 'metadata' | 'displayName' | 'logicalName'>,
  workspace: { id?: string; metadata?: Record<string, unknown> } | null | undefined
): ExceptionalUsePrReviewerAuthorization | null {
  if (!roleSatisfies('reviewer', agent.roles)) return null
  return readAgentMetadataPrReviewAuthorization(agent) ?? readWorkspacePolicyPrReviewAuthorization(agent, workspace)
}

/**
 * Extracts PR-review eligibility and aspect tokens from a task. Only tasks with
 * `metadata.kind === 'pr_review'` in a reviewer stage qualify.
 */
export function extractPrReviewTaskAspects(
  task: Pick<TaskRecord, 'status' | 'metadata'> & { title?: string }
): { isPrReview: boolean; aspects: string[] } {
  const metadata = task.metadata || {}
  if (readStringValue(metadata.kind) !== 'pr_review') {
    return { isPrReview: false, aspects: [] }
  }
  const requiredRoles = Array.isArray(metadata.requiredRoles)
    ? metadata.requiredRoles.filter((role): role is string => typeof role === 'string')
    : []
  const isReviewStage = task.status === 'ready_for_review' ||
    (task.status === 'ready' && requiredRoles.includes('reviewer') && requiredRoles.every((role) => role === 'reviewer'))
  if (!isReviewStage) {
    return { isPrReview: false, aspects: [] }
  }

  const explicit =
    readStringValue(metadata.prReviewAspect) ||
    readStringValue(metadata.reviewAspect) ||
    readStringValue(metadata.aspect)
  if (explicit) {
    return { isPrReview: true, aspects: [explicit.trim().toLowerCase()] }
  }

  if (task.title) {
    for (const [pattern, inferred] of PR_REVIEW_TITLE_PREFIX_ASPECT_MAP) {
      if (pattern.test(task.title)) {
        return { isPrReview: true, aspects: inferred }
      }
    }
  }
  return { isPrReview: true, aspects: [] }
}

/**
 * Checks whether an exceptional-use agent has verifiable operator authorization
 * to automatically review this PR-review task aspect in the same workspace.
 */
export function authorizeExceptionalUsePrReviewer(
  task: Pick<TaskRecord, 'status' | 'metadata'> & { title?: string },
  agent: Pick<AgentInstanceRecord, 'id' | 'workspaceId' | 'roles' | 'metadata' | 'displayName' | 'logicalName'>,
  workspace: { id?: string; leadAgentId?: string | null; metadata?: Record<string, unknown> } | null | undefined
): PrReviewAuthorizationMatch | null {
  const taskWorkspaceId = readStringValue(task.metadata?.workspaceId)
  if (taskWorkspaceId && taskWorkspaceId !== agent.workspaceId) return null
  if (workspace?.id && workspace.id !== agent.workspaceId) return null

  const { isPrReview, aspects: taskAspects } = extractPrReviewTaskAspects(task)
  if (!isPrReview) return null

  const auth = resolveOperatorPrReviewerAuthorization(agent, workspace)
  if (!auth || auth.workspaceId !== agent.workspaceId) return null

  const matchedAspect = auth.aspects.includes('*')
    ? (taskAspects[0] ?? '*')
    : taskAspects.find((aspect) => auth.aspects.includes(aspect))
  if (!matchedAspect) return null

  return {
    authorization: auth,
    matchedAspect,
    reason: `operator-authorized PR reviewer (${auth.source}) for aspect "${matchedAspect}" in ${auth.workspaceId}`
  }
}
