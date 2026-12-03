import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import type { LiveEventType } from './event-bus.js'
import { parseJsonObject, readStringValue } from './metadata-utils.js'
import { preservePrReviewMetadataSql } from './pr-reviewer-authorization.js'
import { listWorkspaceOperatorHolds, listWorkspaceOperatorHoldsAsync, type OperatorHoldRecord } from './operator-holds.js'

export interface WorkspaceRecord {
  id: string
  title: string
  namespace: string
  paths: string[]
  primaryPath?: string
  status: 'active' | 'idle' | 'archived' | 'paused' | 'draining'
  leadAgentId?: string
  leadState: 'missing' | 'provisional' | 'locked' | 'stale_locked'
  leadGateOpenedAt?: string
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
  /** Unended runtime and workspace operator holds that can apply here; absent when there are none. */
  operatorHolds?: OperatorHoldRecord[]
}

export interface WorkspaceRow {
  id: string
  title: string
  namespace: string
  primaryPath: string | null
  status: 'active' | 'idle' | 'archived' | 'paused' | 'draining'
  leadAgentId: string | null
  leadState: 'missing' | 'provisional' | 'locked' | 'stale_locked'
  leadGateOpenedAt?: string
  createdAt: string
  updatedAt: string
  metadataJson: string | null
}

export interface WorkspacesDeps {
  adapter: StorageAdapter
  namespace: string
  runtimeLogger?: {
    warn(component: string, event: string, metadata?: Record<string, unknown>): void
  }
  withNamespace(metadata: Record<string, unknown> | undefined, namespace: string): Record<string, unknown>
  invalidateCaches(workspaceId?: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    metadata?: Record<string, unknown>
  }): void
}

export const WorkspaceInputSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  namespace: z.string().min(1).optional(),
  paths: z.array(z.string().min(1)).min(1),
  primaryPath: z.string().optional(),
  metadata: z.record(z.unknown()).optional()
})

export function upsertWorkspace(deps: WorkspacesDeps, input: unknown): WorkspaceRecord {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('upsertWorkspace called synchronously on non-sqlite engine. Use upsertWorkspaceAsync instead.')
  }
  const parsed = WorkspaceInputSchema.parse(input)
  const now = new Date().toISOString()
  const namespace = parsed.namespace || deps.namespace
  const { exceptionalUsePrReviewers: _policy, ...metadata } = deps.withNamespace(parsed.metadata, namespace)
  const primaryPath = parsed.primaryPath || parsed.paths[0] || null
  adapter.requireSqlite().prepare(`
    INSERT INTO workspaces (
      id, title, namespace, primary_path, status, lead_agent_id, lead_state, created_at, updated_at, metadata_json
    ) VALUES (?, ?, ?, ?, 'active', NULL, 'missing', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      namespace = excluded.namespace,
      primary_path = excluded.primary_path,
      updated_at = excluded.updated_at,
      metadata_json = ${preservePrReviewMetadataSql('sqlite', 'exceptionalUsePrReviewers', 'excluded.metadata_json', 'workspaces.metadata_json')}
  `).run(parsed.id, parsed.title, namespace, primaryPath, now, now, metadata ? JSON.stringify(metadata) : null)

  adapter.requireSqlite().prepare('DELETE FROM workspace_paths WHERE workspace_id = ?').run(parsed.id)
  const insertPath = adapter.requireSqlite().prepare(`
    INSERT INTO workspace_paths (workspace_id, path, ord)
    VALUES (?, ?, ?)
  `)
  parsed.paths.forEach((path, index) => insertPath.run(parsed.id, path, index))

  const workspace = getWorkspaceById(deps, parsed.id)
  if (!workspace) throw new Error(`Unable to load workspace: ${parsed.id}`)
  deps.invalidateCaches(workspace.id)
  deps.publishLiveEvent('workspace.updated', workspace.id, {
    workspaceId: workspace.id,
    title: workspace.title,
    status: workspace.status
  })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: parsed.id, metadata: { title: parsed.title, paths: parsed.paths.length } })
  return workspace
}

export async function upsertWorkspaceAsync(deps: WorkspacesDeps, input: unknown): Promise<WorkspaceRecord> {
  const adapter = deps.adapter
  if (adapter.engine === 'sqlite') {
    return upsertWorkspace(deps, input)
  }
  const parsed = WorkspaceInputSchema.parse(input)
  const now = new Date().toISOString()
  const namespace = parsed.namespace || deps.namespace
  const { exceptionalUsePrReviewers: _policy, ...metadata } = deps.withNamespace(parsed.metadata, namespace)
  const primaryPath = parsed.primaryPath || parsed.paths[0] || null
  const pool = adapter.requirePostgres()
  await pool.query(
    `
    INSERT INTO workspaces (
      id, title, namespace, primary_path, status, lead_agent_id, lead_state, created_at, updated_at, metadata_json
    ) VALUES ($1, $2, $3, $4, 'active', NULL, 'missing', $5, $6, $7)
    ON CONFLICT(id) DO UPDATE SET
      title = EXCLUDED.title,
      namespace = EXCLUDED.namespace,
      primary_path = EXCLUDED.primary_path,
      updated_at = EXCLUDED.updated_at,
      metadata_json = ${preservePrReviewMetadataSql('postgres', 'exceptionalUsePrReviewers', 'EXCLUDED.metadata_json', 'workspaces.metadata_json')}
    `,
    [parsed.id, parsed.title, namespace, primaryPath, now, now, metadata ? JSON.stringify(metadata) : null]
  )
  await pool.query('DELETE FROM workspace_paths WHERE workspace_id = $1', [parsed.id])
  for (let i = 0; i < parsed.paths.length; i++) {
    await pool.query(
      'INSERT INTO workspace_paths (workspace_id, path, ord) VALUES ($1, $2, $3)',
      [parsed.id, parsed.paths[i], i]
    )
  }

  const workspace = await getWorkspaceByIdAsync(deps, parsed.id)
  if (!workspace) throw new Error(`Unable to load workspace: ${parsed.id}`)
  deps.invalidateCaches(workspace.id)
  deps.publishLiveEvent('workspace.updated', workspace.id, {
    workspaceId: workspace.id,
    title: workspace.title,
    status: workspace.status
  })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: parsed.id, metadata: { title: parsed.title, paths: parsed.paths.length } })
  return workspace
}

function stripAgentPrReviewGrantFromMetadataJson(raw: string | null): { nextJson: string | null; changed: boolean } {
  const current = parseJsonObject(raw) || {}
  if (!Object.prototype.hasOwnProperty.call(current, 'prReviewAuthorization')) {
    return { nextJson: raw, changed: false }
  }
  const next = { ...current }
  delete next.prReviewAuthorization
  return { nextJson: Object.keys(next).length > 0 ? JSON.stringify(next) : null, changed: true }
}

function stripWorkspacePrReviewPolicyFromMetadataJson(raw: string | null, agentId: string): { nextJson: string | null; changed: boolean } {
  const current = parseJsonObject(raw) || {}
  const policyRaw = current.exceptionalUsePrReviewers
  if (!policyRaw || typeof policyRaw !== 'object') {
    return { nextJson: raw, changed: false }
  }
  const next = { ...current }
  if (Array.isArray(policyRaw)) {
    const policy = policyRaw.filter(entry => !entry || typeof entry !== 'object' || readStringValue(entry.agentId) !== agentId)
    if (policy.length === policyRaw.length) return { nextJson: raw, changed: false }
    if (policy.length > 0) next.exceptionalUsePrReviewers = policy
    else delete next.exceptionalUsePrReviewers
  } else {
    const policy = { ...(policyRaw as Record<string, unknown>) }
    if (!Object.prototype.hasOwnProperty.call(policy, agentId)) return { nextJson: raw, changed: false }
    delete policy[agentId]
    if (Object.keys(policy).length > 0) next.exceptionalUsePrReviewers = policy
    else delete next.exceptionalUsePrReviewers
  }
  return { nextJson: Object.keys(next).length > 0 ? JSON.stringify(next) : null, changed: true }
}

/**
 * Atomically revokes both the agent-level `prReviewAuthorization` grant and any exact-ID
 * `workspace.metadata.exceptionalUsePrReviewers[agentId]` fallback in a single transaction
 * without touching `workspace_paths` or unrelated workspace metadata keys.
 */
export async function revokePrReviewerAuthorizationAsync(
  deps: WorkspacesDeps,
  input: { agentId: string; workspaceId: string }
): Promise<void> {
  const adapter = deps.adapter
  const now = new Date().toISOString()
  if (adapter.engine === 'sqlite') {
    const sqlite = adapter.requireSqlite()
    sqlite.transaction(() => {
      const agentRow = sqlite.prepare('SELECT metadata_json as metadataJson FROM agent_instances WHERE id = ? AND workspace_id = ?').get(input.agentId, input.workspaceId) as { metadataJson: string | null } | undefined
      if (!agentRow) throw new Error(`Agent instance not found in workspace: ${input.agentId}`)
      const agentResult = stripAgentPrReviewGrantFromMetadataJson(agentRow.metadataJson)
      if (agentResult.changed) {
        sqlite.prepare('UPDATE agent_instances SET metadata_json = ?, updated_at = ? WHERE id = ?').run(agentResult.nextJson, now, input.agentId)
      }
      const wsRow = sqlite.prepare('SELECT metadata_json as metadataJson FROM workspaces WHERE id = ?').get(input.workspaceId) as { metadataJson: string | null } | undefined
      if (wsRow) {
        const wsResult = stripWorkspacePrReviewPolicyFromMetadataJson(wsRow.metadataJson, input.agentId)
        if (wsResult.changed) {
          sqlite.prepare('UPDATE workspaces SET metadata_json = ?, updated_at = ? WHERE id = ?').run(wsResult.nextJson, now, input.workspaceId)
        }
      }
    }).immediate()
  } else {
    const client = await adapter.requirePostgres().connect()
    try {
      await client.query('BEGIN')
      // Other identity writers lock workspace before agent. Revoke uses the same order.
      const wsRes = await client.query<{ metadataJson: string | null }>(
        'SELECT metadata_json AS "metadataJson" FROM workspaces WHERE id = $1 FOR UPDATE',
        [input.workspaceId]
      )
      const agentRes = await client.query<{ metadataJson: string | null }>(
        'SELECT metadata_json AS "metadataJson" FROM agent_instances WHERE id = $1 AND workspace_id = $2 FOR UPDATE',
        [input.agentId, input.workspaceId]
      )
      const agentRow = agentRes.rows[0]
      if (!agentRow) throw new Error(`Agent instance not found in workspace: ${input.agentId}`)
      const agentResult = stripAgentPrReviewGrantFromMetadataJson(agentRow.metadataJson)
      if (agentResult.changed) {
        await client.query('UPDATE agent_instances SET metadata_json = $1, updated_at = $2 WHERE id = $3', [agentResult.nextJson, now, input.agentId])
      }
      if (wsRes.rows[0]) {
        const wsResult = stripWorkspacePrReviewPolicyFromMetadataJson(wsRes.rows[0].metadataJson, input.agentId)
        if (wsResult.changed) {
          await client.query('UPDATE workspaces SET metadata_json = $1, updated_at = $2 WHERE id = $3', [wsResult.nextJson, now, input.workspaceId])
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  }
  deps.invalidateCaches(input.workspaceId)
  deps.logEvent({ action: 'write', entity: 'agent', entityId: input.agentId, metadata: { op: 'revoke_pr_reviewer_authorization', workspaceId: input.workspaceId } })
}

// Bounds for the lead-recovery cadence (task 7e58dfc4). Whole minutes: below one minute the check
// would run on every scheduler tick and defeat its own purpose, and an hour is already longer than
// the lead-wake backoff cap it exists to rescue work from.
export const LEAD_RECOVERY_INTERVAL_MIN_DEFAULT = 5
export const LEAD_RECOVERY_INTERVAL_MIN_MIN = 1
export const LEAD_RECOVERY_INTERVAL_MIN_MAX = 60

export interface WorkspaceSchedulerSettings {
  leadWakeIntervalSec?: number
  workerWakeIntervalSec?: number
  leadRecoveryIntervalMin?: number
  leadRecoveryEnabled?: boolean
  routineLeadWakeEnabled?: boolean
  routineWorkerWakeEnabled?: boolean
}

// Absent means enabled. The toggles suppress routine wake delivery only; a direct assignment is
// delivered either way, so turning them off quiets periodic check-ins without making the workspace
// unreachable for urgent work.
export function routineLeadWakeEnabled(workspace: { metadata?: Record<string, unknown> | null }): boolean {
  return workspace.metadata?.routineLeadWakeEnabled !== false
}

export function routineWorkerWakeEnabled(workspace: { metadata?: Record<string, unknown> | null }): boolean {
  return workspace.metadata?.routineWorkerWakeEnabled !== false
}

// Invalid input is rejected rather than clamped: a typo in the Admin form should be visible, not
// silently turned into a cadence nobody chose.
export function normalizeLeadRecoveryIntervalMin(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`leadRecoveryIntervalMin must be a whole number of minutes between ${LEAD_RECOVERY_INTERVAL_MIN_MIN} and ${LEAD_RECOVERY_INTERVAL_MIN_MAX}`)
  }
  if (value < LEAD_RECOVERY_INTERVAL_MIN_MIN || value > LEAD_RECOVERY_INTERVAL_MIN_MAX) {
    throw new Error(`leadRecoveryIntervalMin must be between ${LEAD_RECOVERY_INTERVAL_MIN_MIN} and ${LEAD_RECOVERY_INTERVAL_MIN_MAX} minutes`)
  }
  return value
}

// The cadence a workspace actually runs at, and whether the check runs at all. Absent settings mean
// the documented default: enabled, every 5 minutes.
export function resolveLeadRecoverySettings(
  metadata: Record<string, unknown> | undefined
): { enabled: boolean; intervalMs: number; intervalMin: number } {
  const raw = metadata?.leadRecoveryIntervalMin
  const intervalMin = typeof raw === 'number' && Number.isInteger(raw) &&
    raw >= LEAD_RECOVERY_INTERVAL_MIN_MIN && raw <= LEAD_RECOVERY_INTERVAL_MIN_MAX
    ? raw
    : LEAD_RECOVERY_INTERVAL_MIN_DEFAULT
  return {
    enabled: metadata?.leadRecoveryEnabled !== false,
    intervalMs: intervalMin * 60_000,
    intervalMin
  }
}

export async function updateWorkspaceSettingsAsync(
  deps: WorkspacesDeps,
  workspaceId: string,
  settings: WorkspaceSchedulerSettings
): Promise<WorkspaceRecord> {
  const metadata = {
    leadWakeIntervalSec: settings.leadWakeIntervalSec,
    workerWakeIntervalSec: settings.workerWakeIntervalSec,
    // Undefined means "not part of this update" for the recovery keys, so an Admin form that does
    // not know about them cannot silently reset a configured cadence back to the default.
    ...(settings.leadRecoveryIntervalMin === undefined ? {} : { leadRecoveryIntervalMin: settings.leadRecoveryIntervalMin }),
    ...(settings.leadRecoveryEnabled === undefined ? {} : { leadRecoveryEnabled: settings.leadRecoveryEnabled }),
    ...(settings.routineLeadWakeEnabled === undefined ? {} : { routineLeadWakeEnabled: settings.routineLeadWakeEnabled }),
    ...(settings.routineWorkerWakeEnabled === undefined ? {} : { routineWorkerWakeEnabled: settings.routineWorkerWakeEnabled })
  }

  const adapter = deps.adapter
  const now = new Date().toISOString()
  let changed: number | null
  if (adapter.engine === 'sqlite') {
    changed = adapter.requireSqlite().prepare(`
      UPDATE workspaces
      SET metadata_json = json_patch(json_remove(COALESCE(metadata_json, '{}'),
        '$.leadWakeIntervalSec', '$.workerWakeIntervalSec'), ?), updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(metadata), now, workspaceId).changes
  } else {
    changed = (await adapter.requirePostgres().query(`
      UPDATE workspaces
      SET metadata_json = ((COALESCE(metadata_json::jsonb, '{}'::jsonb)
        - 'leadWakeIntervalSec' - 'workerWakeIntervalSec') || $1::jsonb)::text, updated_at = $2
      WHERE id = $3
    `, [JSON.stringify(metadata), now, workspaceId])).rowCount
  }
  if (!changed) throw new Error(`Workspace not found: ${workspaceId}`)

  const updated = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!updated) throw new Error(`Unable to load updated workspace: ${workspaceId}`)
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('workspace.updated', workspaceId, {
    workspaceId,
    title: updated.title,
    status: updated.status
  })
  deps.logEvent({
    action: 'update_settings',
    entity: 'workspace',
    entityId: workspaceId,
    metadata: {
      leadWakeIntervalSec: settings.leadWakeIntervalSec,
      workerWakeIntervalSec: settings.workerWakeIntervalSec,
      leadRecoveryIntervalMin: settings.leadRecoveryIntervalMin,
      leadRecoveryEnabled: settings.leadRecoveryEnabled,
      routineLeadWakeEnabled: settings.routineLeadWakeEnabled,
      routineWorkerWakeEnabled: settings.routineWorkerWakeEnabled
    }
  })
  return updated
}

export async function writeWorkspaceMetadataPreservingPrReviewPolicy(
  adapter: StorageAdapter,
  workspaceId: string,
  metadata: Record<string, unknown>,
  now: string
): Promise<void> {
  const serialized = JSON.stringify(metadata)
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare(`
      UPDATE workspaces SET metadata_json = ${preservePrReviewMetadataSql('sqlite', 'exceptionalUsePrReviewers', '?')}, updated_at = ? WHERE id = ?
    `).run(serialized, serialized, now, workspaceId)
  } else {
    await adapter.requirePostgres().query(`
      UPDATE workspaces SET metadata_json = ${preservePrReviewMetadataSql('postgres', 'exceptionalUsePrReviewers', '$1')}, updated_at = $2 WHERE id = $3
    `, [serialized, now, workspaceId])
  }
}

export async function updateWorkspaceMetadataAsync(
  deps: WorkspacesDeps,
  workspaceId: string,
  metadata: Record<string, unknown>
): Promise<WorkspaceRecord> {
  const workspace = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  const nextMetadata = deps.withNamespace(metadata, workspace.namespace)
  await writeWorkspaceMetadataPreservingPrReviewPolicy(deps.adapter, workspaceId, nextMetadata, new Date().toISOString())
  const updated = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!updated) throw new Error(`Unable to load updated workspace: ${workspaceId}`)
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('workspace.updated', workspaceId, {
    workspaceId,
    title: updated.title,
    status: updated.status,
    metadata: updated.metadata
  })
  deps.logEvent({ action: 'update_metadata', entity: 'workspace', entityId: workspaceId, metadata: { keys: Object.keys(metadata) } })
  return updated
}

export interface WorkspacePathMatch {
  workspaceId: string
  path: string
  primaryPath: string | null
}

export type WorkspacePathResolution =
  | { workspaceId: string; ambiguousWorkspaceIds?: undefined }
  | { workspaceId: null; ambiguousWorkspaceIds: string[] }

const trimPath = (value: string): string => value.replace(/\/+$/, '') || '/'
const pathContains = (root: string, target: string): boolean => target === root || target.startsWith(root === '/' ? '/' : `${root}/`)

/**
 * Chooses the workspace for a project path from every active workspace path that contains it.
 * The most specific path wins. At equal specificity, a workspace whose primary path is that path
 * outranks one that only lists it, and then one whose primary path contains the project path
 * outranks one that does not, so a repository shared as an auxiliary path stays with the
 * workspace that owns its tree. Anything still tied is reported as ambiguous rather than decided
 * by which workspace record was written last.
 */
export function rankWorkspacePathMatches(projectPath: string, matches: WorkspacePathMatch[]): WorkspacePathResolution | null {
  if (matches.length === 0) return null
  const target = trimPath(projectPath)
  const longest = Math.max(...matches.map((match) => trimPath(match.path).length))
  const top = matches.filter((match) => trimPath(match.path).length === longest)
  const tierById = new Map<string, number>()
  for (const match of top) {
    const primary = match.primaryPath ? trimPath(match.primaryPath) : null
    const tier = primary === trimPath(match.path) ? 2 : primary && pathContains(primary, target) ? 1 : 0
    tierById.set(match.workspaceId, Math.max(tierById.get(match.workspaceId) ?? 0, tier))
  }
  const bestTier = Math.max(...tierById.values())
  const winners = [...tierById].filter(([, tier]) => tier === bestTier).map(([id]) => id).sort()
  return winners.length === 1 ? { workspaceId: winners[0] } : { workspaceId: null, ambiguousWorkspaceIds: winners }
}

const PATH_MATCH_SQL = (target: string, namespace: string) => `
    SELECT p.workspace_id AS "workspaceId", p.path AS "path", w.primary_path AS "primaryPath"
    FROM (
      SELECT workspace_id, path FROM workspace_paths
      UNION
      SELECT id AS workspace_id, primary_path AS path FROM workspaces WHERE primary_path IS NOT NULL AND primary_path != ''
    ) p
    JOIN workspaces w ON w.id = p.workspace_id
    WHERE (${target} = rtrim(p.path, '/') OR substr(${target}, 1, length(rtrim(p.path, '/')) + 1) = rtrim(p.path, '/') || '/')
      AND w.status = 'active' AND w.namespace = ${namespace}
    `

export function workspaceResolutionByPath(deps: WorkspacesDeps, projectPath: string): WorkspacePathResolution | null {
  const rows = deps.adapter.requireSqlite().prepare(PATH_MATCH_SQL('@target', '@namespace'))
    .all({ target: trimPath(projectPath), namespace: deps.namespace }) as WorkspacePathMatch[]
  return rankWorkspacePathMatches(projectPath, rows)
}

export async function workspaceResolutionByPathAsync(deps: WorkspacesDeps, projectPath: string): Promise<WorkspacePathResolution | null> {
  if (deps.adapter.engine === 'sqlite') return workspaceResolutionByPath(deps, projectPath)
  const result = await deps.adapter.requirePostgres().query<WorkspacePathMatch>(PATH_MATCH_SQL('$1', '$2'), [trimPath(projectPath), deps.namespace])
  return rankWorkspacePathMatches(projectPath, result.rows)
}

export function workspaceResolveByPath(deps: WorkspacesDeps, projectPath: string): WorkspaceRecord | null {
  const resolution = workspaceResolutionByPath(deps, projectPath)
  return resolution?.workspaceId ? getWorkspaceById(deps, resolution.workspaceId) : null
}

export async function workspaceResolveByPathAsync(deps: WorkspacesDeps, projectPath: string): Promise<WorkspaceRecord | null> {
  const resolution = await workspaceResolutionByPathAsync(deps, projectPath)
  return resolution?.workspaceId ? getWorkspaceByIdAsync(deps, resolution.workspaceId) : null
}

export function archiveWorkspace(deps: WorkspacesDeps, workspaceId: string): WorkspaceRecord {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('archiveWorkspace called synchronously on non-sqlite engine. Use archiveWorkspaceAsync instead.')
  }
  const workspace = getWorkspaceById(deps, workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.status === 'archived') throw new Error(`Workspace already archived: ${workspaceId}`)
  const now = new Date().toISOString()
  adapter.requireSqlite().prepare('UPDATE workspaces SET status = ?, updated_at = ? WHERE id = ?')
    .run('archived', now, workspaceId)
  deps.publishLiveEvent('workspace.updated', workspaceId, { workspaceId, status: 'archived' })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: workspaceId, actorAgent: 'human', metadata: { action: 'archive' } })
  return getWorkspaceById(deps, workspaceId)!
}

export function restoreWorkspace(deps: WorkspacesDeps, workspaceId: string): WorkspaceRecord {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('restoreWorkspace called synchronously on non-sqlite engine. Use restoreWorkspaceAsync instead.')
  }
  const workspace = getWorkspaceById(deps, workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.status !== 'archived') throw new Error(`Workspace is not archived: ${workspaceId}`)
  const now = new Date().toISOString()
  adapter.requireSqlite().prepare('UPDATE workspaces SET status = ?, updated_at = ? WHERE id = ?')
    .run('active', now, workspaceId)
  deps.publishLiveEvent('workspace.updated', workspaceId, { workspaceId, status: 'active' })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: workspaceId, actorAgent: 'human', metadata: { action: 'restore' } })
  return getWorkspaceById(deps, workspaceId)!
}

export async function archiveWorkspaceAsync(deps: WorkspacesDeps, workspaceId: string): Promise<WorkspaceRecord> {
  const adapter = deps.adapter
  if (adapter.engine === 'sqlite') {
    return archiveWorkspace(deps, workspaceId)
  }
  const workspace = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.status === 'archived') throw new Error(`Workspace already archived: ${workspaceId}`)
  const now = new Date().toISOString()
  const pool = adapter.requirePostgres()
  await pool.query('UPDATE workspaces SET status = $1, updated_at = $2 WHERE id = $3', ['archived', now, workspaceId])
  deps.publishLiveEvent('workspace.updated', workspaceId, { workspaceId, status: 'archived' })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: workspaceId, actorAgent: 'human', metadata: { action: 'archive' } })
  return (await getWorkspaceByIdAsync(deps, workspaceId))!
}

export async function restoreWorkspaceAsync(deps: WorkspacesDeps, workspaceId: string): Promise<WorkspaceRecord> {
  const adapter = deps.adapter
  if (adapter.engine === 'sqlite') {
    return restoreWorkspace(deps, workspaceId)
  }
  const workspace = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.status !== 'archived') throw new Error(`Workspace is not archived: ${workspaceId}`)
  const now = new Date().toISOString()
  const pool = adapter.requirePostgres()
  await pool.query('UPDATE workspaces SET status = $1, updated_at = $2 WHERE id = $3', ['active', now, workspaceId])
  deps.publishLiveEvent('workspace.updated', workspaceId, { workspaceId, status: 'active' })
  deps.logEvent({ action: 'write', entity: 'workspace', entityId: workspaceId, actorAgent: 'human', metadata: { action: 'restore' } })
  return (await getWorkspaceByIdAsync(deps, workspaceId))!
}

export function workspaceImpactSummary(deps: WorkspacesDeps, workspaceId: string): Record<string, number> {
  if (deps.adapter.engine !== 'sqlite') {
    deps.runtimeLogger?.warn('memory-service', 'workspace-impact-summary-sync-on-postgres', {
      workspaceId
    })
    return { tasks: 0, findings: 0, qaResults: 0, agents: 0 }
  }
  const sqlite = deps.adapter.requireSqlite()
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const tasks = (sqlite.prepare('SELECT count(*) as count FROM tasks WHERE list_id = ?').get(listId) as { count: number }).count
  const findings = (sqlite.prepare('SELECT count(*) as count FROM review_findings WHERE workspace_id = ?').get(workspaceId) as { count: number }).count
  const qaResults = (sqlite.prepare('SELECT count(*) as count FROM qa_results WHERE workspace_id = ?').get(workspaceId) as { count: number }).count
  const agents = (sqlite.prepare('SELECT count(*) as count FROM agent_instances WHERE workspace_id = ?').get(workspaceId) as { count: number }).count
  return { tasks, findings, qaResults, agents }
}

export async function workspaceImpactSummaryAsync(deps: WorkspacesDeps, workspaceId: string): Promise<Record<string, number>> {
  if (deps.adapter.engine === 'sqlite') {
    return workspaceImpactSummary(deps, workspaceId)
  }
  const listId = `${deps.namespace}::workspace-${workspaceId}`
  const pool = deps.adapter.requirePostgres()
  const tasks = (await pool.query<{ count: string | number }>('SELECT count(*) as count FROM tasks WHERE list_id = $1', [listId])).rows[0].count
  const findings = (await pool.query<{ count: string | number }>('SELECT count(*) as count FROM review_findings WHERE workspace_id = $1', [workspaceId])).rows[0].count
  const qaResults = (await pool.query<{ count: string | number }>('SELECT count(*) as count FROM qa_results WHERE workspace_id = $1', [workspaceId])).rows[0].count
  const agents = (await pool.query<{ count: string | number }>('SELECT count(*) as count FROM agent_instances WHERE workspace_id = $1', [workspaceId])).rows[0].count
  return {
    tasks: Number(tasks),
    findings: Number(findings),
    qaResults: Number(qaResults),
    agents: Number(agents)
  }
}

export function listWorkspaces(deps: WorkspacesDeps, options: { includeArchived?: boolean } = {}): WorkspaceRecord[] {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('listWorkspaces called synchronously on non-sqlite engine. Use listWorkspacesAsync instead.')
  }
  const includeArchived = options.includeArchived === true
  const rows = adapter.requireSqlite().prepare(`
    SELECT id, title, namespace, primary_path as primaryPath, status, lead_agent_id as leadAgentId,
           lead_state as leadState, lead_gate_opened_at as leadGateOpenedAt, created_at as createdAt, updated_at as updatedAt, metadata_json as metadataJson
    FROM workspaces
    WHERE namespace = ?
      AND (? = 1 OR status = 'active')
    ORDER BY updated_at DESC
  `).all(deps.namespace, includeArchived ? 1 : 0) as Array<WorkspaceRow>
  return rows.map((row) => toWorkspaceRecord(deps, row)).filter(Boolean) as WorkspaceRecord[]
}

export async function listWorkspacesAsync(deps: WorkspacesDeps, options: { includeArchived?: boolean } = {}): Promise<WorkspaceRecord[]> {
  if (deps.adapter.engine === 'sqlite') {
    return listWorkspaces(deps, options)
  }
  const includeArchived = options.includeArchived === true
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<WorkspaceRow>(
    `
    SELECT id, title, namespace, primary_path as "primaryPath", status, lead_agent_id as "leadAgentId",
           lead_state as "leadState",
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
           metadata_json as "metadataJson"
    FROM workspaces
    WHERE namespace = $1
      AND ($2::boolean = true OR status = 'active')
    ORDER BY updated_at DESC
    `,
    [deps.namespace, includeArchived]
  )
  const mapped = await Promise.all(result.rows.map((row) => toWorkspaceRecordAsync(deps, row)))
  return mapped.filter((row): row is WorkspaceRecord => row !== null)
}

export async function findWorkspaceAsync(deps: WorkspacesDeps, workspaceId: string): Promise<WorkspaceRecord | null> {
  return getWorkspaceByIdAsync(deps, workspaceId)
}

export async function getWorkspacesByPath(deps: WorkspacesDeps, path: string): Promise<WorkspaceRecord[]> {
  const engine = deps.adapter.engine
  const namespace = deps.namespace

  if (engine === 'postgres') {
    const pool = deps.adapter.requirePostgres()
    const result = await pool.query<WorkspaceRow>(
      `
      SELECT
        w.id, w.title, w.namespace, w.primary_path as "primaryPath", w.status,
        w.lead_agent_id as "leadAgentId", w.lead_state as "leadState",
        w.created_at as "createdAt", w.updated_at as "updatedAt",
        w.metadata_json as "metadataJson"
      FROM workspaces w
      JOIN workspace_paths wp ON w.id = wp.workspace_id
      WHERE (wp.path = $1 OR $2 LIKE wp.path || '/%')
        AND w.namespace = $3
        AND w.status = 'active'
      `,
      [path, path, namespace]
    )
    const mapped = await Promise.all(result.rows.map((row) => toWorkspaceRecordAsync(deps, row)))
    return mapped.filter((w): w is WorkspaceRecord => w !== null)
  }

  const rows = deps.adapter.requireSqlite().prepare(`
    SELECT w.id, w.title, w.namespace, w.primary_path as primaryPath, w.status, w.lead_agent_id as leadAgentId,
           w.lead_state as leadState, w.created_at as createdAt, w.updated_at as updatedAt, w.metadata_json as metadataJson
    FROM workspaces w
    JOIN workspace_paths wp ON w.id = wp.workspace_id
    WHERE (wp.path = ? OR ? LIKE wp.path || '/%')
      AND w.namespace = ?
      AND w.status = 'active'
  `).all(path, path, namespace) as Array<WorkspaceRow>
  const mapped = await Promise.all(rows.map((row) => toWorkspaceRecordAsync(deps, row)))
  return mapped.filter((w): w is WorkspaceRecord => w !== null)
}

export async function setWorkspaceStatusAsync(deps: WorkspacesDeps, workspaceId: string, status: WorkspaceRecord['status']): Promise<WorkspaceRecord> {
  const adapter = deps.adapter
  const now = new Date().toISOString()
  if (adapter.engine === 'sqlite') {
    adapter.requireSqlite().prepare('UPDATE workspaces SET status = ?, updated_at = ? WHERE id = ?').run(status, now, workspaceId)
  } else {
    const pool = adapter.requirePostgres()
    await pool.query('UPDATE workspaces SET status = $1, updated_at = $2 WHERE id = $3', [status, now, workspaceId])
  }
  const ws = await getWorkspaceByIdAsync(deps, workspaceId)
  if (!ws) throw new Error(`Workspace not found: ${workspaceId}`)
  deps.invalidateCaches(workspaceId)
  deps.publishLiveEvent('workspace.updated', workspaceId, {
    workspaceId: ws.id,
    title: ws.title,
    status: ws.status
  })
  return ws
}

export function getWorkspaceById(deps: WorkspacesDeps, workspaceId: string): WorkspaceRecord | null {
  const adapter = deps.adapter
  let row: any
  if (adapter.engine === 'sqlite') {
    row = adapter.requireSqlite().prepare(`
      SELECT id, title, namespace, primary_path as primaryPath, status, lead_agent_id as leadAgentId,
             lead_state as leadState, lead_gate_opened_at as leadGateOpenedAt, created_at as createdAt, updated_at as updatedAt, metadata_json as metadataJson
      FROM workspaces
      WHERE id = ?
    `).get(workspaceId)
  } else {
    // NOTE: This fallback only works if the caller is async and can switch to getWorkspaceByIdAsync.
    // If the caller is truly sync, this will fail under Postgres.
    throw new Error('getWorkspaceById called synchronously on Postgres engine. Migrate caller to async.')
  }
  if (!row) return null
  return toWorkspaceRecord(deps, row)
}

export async function getWorkspaceByIdAsync(deps: WorkspacesDeps, workspaceId: string): Promise<WorkspaceRecord | null> {
  const adapter = deps.adapter
  let row: any
  if (adapter.engine === 'sqlite') {
    row = adapter.requireSqlite().prepare(`
      SELECT id, title, namespace, primary_path as primaryPath, status, lead_agent_id as leadAgentId,
             lead_state as leadState, lead_gate_opened_at as leadGateOpenedAt, created_at as createdAt, updated_at as updatedAt, metadata_json as metadataJson
      FROM workspaces
      WHERE id = ?
    `).get(workspaceId)
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query(`
      SELECT id, title, namespace, primary_path as "primaryPath", status, lead_agent_id as "leadAgentId",
             lead_state as "leadState", lead_gate_opened_at as "leadGateOpenedAt", created_at as "createdAt", updated_at as "updatedAt", metadata_json as "metadataJson"
      FROM workspaces
      WHERE id = $1
    `, [workspaceId])
    row = result.rows[0]
    if (row) {
      row = {
        ...row,
        createdAt: row.createdAt?.toISOString ? row.createdAt.toISOString() : row.createdAt,
        updatedAt: row.updatedAt?.toISOString ? row.updatedAt.toISOString() : row.updatedAt
      }
    }
  }
  if (!row) return null
  return toWorkspaceRecordAsync(deps, row)
}

export function toWorkspaceRecord(deps: WorkspacesDeps, row: WorkspaceRow): WorkspaceRecord | null {
  const adapter = deps.adapter
  let paths: Array<{ path: string }> = []
  if (adapter.engine === 'sqlite') {
    paths = adapter.requireSqlite().prepare(`
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = ?
      ORDER BY ord ASC
    `).all(row.id) as Array<{ path: string }>
  } else {
    throw new Error('toWorkspaceRecord called synchronously on Postgres engine. Migrate caller to async.')
  }
  const operatorHolds = listWorkspaceOperatorHolds(deps, row.id)
  return {
    id: row.id,
    title: row.title,
    namespace: row.namespace,
    paths: paths.map((item) => item.path),
    primaryPath: row.primaryPath || undefined,
    status: row.status,
    leadAgentId: row.leadAgentId || undefined,
    leadState: row.leadState,
    leadGateOpenedAt: row.leadGateOpenedAt || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson),
    ...(operatorHolds.length > 0 ? { operatorHolds } : {})
  }
}

export async function toWorkspaceRecordAsync(deps: WorkspacesDeps, row: WorkspaceRow): Promise<WorkspaceRecord | null> {
  const adapter = deps.adapter
  let paths: Array<{ path: string }> = []
  if (adapter.engine === 'sqlite') {
    paths = adapter.requireSqlite().prepare(`
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = ?
      ORDER BY ord ASC
    `).all(row.id) as Array<{ path: string }>
  } else {
    const pool = adapter.requirePostgres()
    const result = await pool.query(`
      SELECT path
      FROM workspace_paths
      WHERE workspace_id = $1
      ORDER BY ord ASC
    `, [row.id])
    paths = result.rows
  }
  const operatorHolds = await listWorkspaceOperatorHoldsAsync(deps, row.id)
  return {
    id: row.id,
    title: row.title,
    namespace: row.namespace,
    paths: paths.map((item) => item.path),
    primaryPath: row.primaryPath || undefined,
    status: row.status,
    leadAgentId: row.leadAgentId || undefined,
    leadState: row.leadState,
    leadGateOpenedAt: row.leadGateOpenedAt || undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    metadata: parseJsonObject(row.metadataJson),
    ...(operatorHolds.length > 0 ? { operatorHolds } : {})
  }
}
