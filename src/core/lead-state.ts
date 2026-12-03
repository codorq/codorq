import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { StorageAdapter } from '../db/adapter.js'
import type { LiveEventType } from './event-bus.js'
import { parseJsonObject, withNamespace } from './agent-reclaim.js'

export const WorkspaceLeadInputSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1).nullable().optional(),
  actorAgentId: z.string().min(1).optional(),
  operatorOverride: z.boolean().optional()
})

export const LeadTransitionTriggerSchema = z.enum(['manual', 'implicit-register', 'stale-expiry', 'cleared', 'operator-timeout-fallback'])

export type LeadTransitionTrigger = z.infer<typeof LeadTransitionTriggerSchema>

export type LeadState = 'missing' | 'provisional' | 'locked' | 'stale_locked'

export interface LeadTransitionRecord {
  id: string
  workspaceId: string
  prevLeadAgentId?: string
  newLeadAgentId?: string
  trigger: LeadTransitionTrigger
  reason?: string
  actorAgentId?: string
  prevLeadState?: LeadState
  newLeadState?: LeadState
  createdAt: string
  metadata?: Record<string, unknown>
}

export interface LeadTransitionRow {
  id: string
  workspaceId: string
  prevLeadAgentId: string | null
  newLeadAgentId: string | null
  trigger: LeadTransitionTrigger
  reason: string | null
  actorAgentId: string | null
  prevLeadState: LeadState | null
  newLeadState: LeadState | null
  createdAt: string
  metadataJson: string | null
}

export interface LeadStateWorkspace {
  id: string
  title: string
  namespace: string
  paths: string[]
  primaryPath?: string
  status: 'active' | 'idle' | 'archived' | 'paused' | 'draining'
  leadAgentId?: string
  leadState: LeadState
  createdAt: string
  updatedAt: string
  metadata?: Record<string, unknown>
}

export interface LeadStateAgent {
  id: string
  workspaceId: string
  status: 'active' | 'idle' | 'expired' | 'transport_dead'
  roles: string[]
  sessionId?: string
}

export interface LeadStateDeps {
  adapter: StorageAdapter
  namespace: string
  getWorkspaceById(id: string): LeadStateWorkspace | null
  getWorkspaceByIdAsync(id: string): Promise<LeadStateWorkspace | null>
  getAgentInstanceById(id: string): LeadStateAgent | null
  getAgentInstanceByIdAsync(id: string): Promise<LeadStateAgent | null>
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  logEvent(event: {
    action: string
    entity: string
    entityId?: string
    actorAgent?: string
    actorAgentId?: string
    metadata?: Record<string, unknown>
  }): void
}

export interface RecordLeadTransitionInput {
  workspaceId: string
  prevLeadAgentId?: string
  newLeadAgentId?: string
  trigger: LeadTransitionTrigger
  reason?: string
  actorAgentId?: string
  prevLeadState?: LeadState
  newLeadState?: LeadState
  metadata?: Record<string, unknown>
}

/**
 * True when a lead registration names the agent that already holds the lock in a state worth
 * keeping, so writing the row again would be a no-op that lies: it demotes a `locked` lead to
 * `provisional` and records an A->A transition. That transition lands on the lead channel, counts
 * as fresh attention on the next sweep, and re-wakes the lead that just registered — the wake loop
 * behind task 9a1104ce. A missing or stale lock is NOT unchanged: those still need the write so a
 * lead can recover its own lock.
 */
export function isUnchangedLeadRegistration(
  previousLeadAgentId: string | null | undefined,
  previousLeadState: LeadState | null | undefined,
  nextLeadAgentId: string
): boolean {
  if (!previousLeadAgentId || previousLeadAgentId !== nextLeadAgentId) return false
  return previousLeadState === 'locked' || previousLeadState === 'provisional'
}

export function toLeadTransitionRecord(row: LeadTransitionRow): LeadTransitionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    prevLeadAgentId: row.prevLeadAgentId || undefined,
    newLeadAgentId: row.newLeadAgentId || undefined,
    trigger: row.trigger,
    reason: row.reason || undefined,
    actorAgentId: row.actorAgentId || undefined,
    prevLeadState: row.prevLeadState || undefined,
    newLeadState: row.newLeadState || undefined,
    createdAt: row.createdAt,
    metadata: parseJsonObject(row.metadataJson)
  }
}

export function recordLeadTransition(deps: LeadStateDeps, input: RecordLeadTransitionInput): string {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('recordLeadTransition called synchronously on non-sqlite engine. Use recordLeadTransitionAsync instead.')
  }
  const parsedTrigger = LeadTransitionTriggerSchema.parse(input.trigger)
  const id = randomUUID()
  const now = new Date().toISOString()
  const metadata = withNamespace(input.metadata, deps.namespace)
  adapter.requireSqlite().prepare(`
    INSERT INTO lead_transitions (
      id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, reason,
      actor_agent_id, prev_lead_state, new_lead_state, created_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.workspaceId,
    input.prevLeadAgentId || null,
    input.newLeadAgentId || null,
    parsedTrigger,
    input.reason || null,
    input.actorAgentId || null,
    input.prevLeadState || null,
    input.newLeadState || null,
    now,
    metadata ? JSON.stringify(metadata) : null
  )
  deps.logEvent({
    action: 'write',
    entity: 'workspace_lead_transition',
    entityId: id,
    metadata: {
      workspaceId: input.workspaceId,
      trigger: parsedTrigger,
      prevLeadAgentId: input.prevLeadAgentId || null,
      newLeadAgentId: input.newLeadAgentId || null,
      actorAgentId: input.actorAgentId || null,
      reason: input.reason || null
    }
  })
  return id
}

export async function recordLeadTransitionAsync(deps: LeadStateDeps, input: RecordLeadTransitionInput): Promise<string> {
  const adapter = deps.adapter
  if (adapter.engine === 'sqlite') {
    return recordLeadTransition(deps, input)
  }
  const parsedTrigger = LeadTransitionTriggerSchema.parse(input.trigger)
  const id = randomUUID()
  const now = new Date().toISOString()
  const metadata = withNamespace(input.metadata, deps.namespace)
  const pool = adapter.requirePostgres()
  await pool.query(
    `
    INSERT INTO lead_transitions (
      id, workspace_id, prev_lead_agent_id, new_lead_agent_id, trigger, reason,
      actor_agent_id, prev_lead_state, new_lead_state, created_at, metadata_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `,
    [
      id,
      input.workspaceId,
      input.prevLeadAgentId || null,
      input.newLeadAgentId || null,
      parsedTrigger,
      input.reason || null,
      input.actorAgentId || null,
      input.prevLeadState || null,
      input.newLeadState || null,
      now,
      metadata ? JSON.stringify(metadata) : null
    ]
  )
  deps.logEvent({
    action: 'write',
    entity: 'workspace_lead_transition',
    entityId: id,
    metadata: {
      workspaceId: input.workspaceId,
      trigger: parsedTrigger,
      prevLeadAgentId: input.prevLeadAgentId || null,
      newLeadAgentId: input.newLeadAgentId || null,
      actorAgentId: input.actorAgentId || null,
      reason: input.reason || null
    }
  })
  return id
}

export function setWorkspaceLead(deps: LeadStateDeps, input: unknown): LeadStateWorkspace {
  const parsed = WorkspaceLeadInputSchema.parse(input)
  const workspace = deps.getWorkspaceById(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const now = new Date().toISOString()

  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('setWorkspaceLead called synchronously on non-sqlite engine. Use setWorkspaceLeadAsync instead.')
  }
  adapter.requireSqlite().prepare(`
    UPDATE agent_instances
    SET is_lead = 0, lead_state = NULL, updated_at = ?
    WHERE workspace_id = ?
  `).run(now, parsed.workspaceId)

  if (workspace.leadAgentId) {
    const priorRow = adapter.requireSqlite().prepare(
      'SELECT role_json FROM agent_instances WHERE id = ?'
    ).get(workspace.leadAgentId) as { role_json: string } | undefined
    if (priorRow) {
      const stripped = (JSON.parse(priorRow.role_json || '[]') as string[]).filter(r => r !== 'lead')
      adapter.requireSqlite().prepare(
        'UPDATE agent_instances SET role_json = ?, updated_at = ? WHERE id = ?'
      ).run(JSON.stringify(stripped), now, workspace.leadAgentId)
    }
  }

  if (!parsed.agentId) {
    adapter.requireSqlite().prepare(`
      UPDATE workspaces
      SET lead_agent_id = NULL, lead_state = 'missing', updated_at = ?
      WHERE id = ?
    `).run(now, parsed.workspaceId)
    recordLeadTransition(deps, {
      workspaceId: parsed.workspaceId,
      prevLeadAgentId: workspace.leadAgentId,
      newLeadAgentId: undefined,
      trigger: 'cleared',
      reason: 'Lead role cleared explicitly.',
      actorAgentId: parsed.actorAgentId || 'unknown',
      prevLeadState: workspace.leadState,
      newLeadState: 'missing'
    })
    const cleared = deps.getWorkspaceById(parsed.workspaceId)
    if (!cleared) throw new Error(`Unable to load workspace: ${parsed.workspaceId}`)
    deps.logEvent({
      action: 'write',
      entity: 'workspace_lead',
      entityId: parsed.workspaceId,
      metadata: {
        prevLeadAgentId: workspace.leadAgentId || null,
        leadAgentId: null,
        trigger: 'cleared',
        actorAgentId: parsed.actorAgentId || 'unknown'
      }
    })
    deps.publishLiveEvent('workspace.updated', parsed.workspaceId, {
      workspaceId: parsed.workspaceId,
      leadAgentId: null,
      leadState: 'missing'
    })
    return cleared
  }

  const agent = deps.getAgentInstanceById(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.agentId} does not belong to workspace ${parsed.workspaceId}`)
  }
  if (agent.status !== 'active') {
    throw new Error(`Agent instance is not active: ${parsed.agentId}`)
  }

  if (parsed.actorAgentId === parsed.agentId && !parsed.operatorOverride) {
    const isAlreadyLead = workspace.leadAgentId === parsed.agentId
    if (!isAlreadyLead) {
      if (workspace.leadState !== 'missing') {
        const reason = 'Self-claim rejected: active lead exists.'
        deps.logEvent({ action: 'lead_claim_blocked', entity: 'workspace_lead', entityId: parsed.workspaceId, actorAgent: parsed.actorAgentId, metadata: { requestingAgentId: parsed.agentId, priorLeadAgentId: workspace.leadAgentId || null, priorLeadState: workspace.leadState, reason } })
        throw new Error(reason)
      } else {
        const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
        const row = adapter.requireSqlite().prepare(`
          SELECT id FROM lead_transitions
          WHERE workspace_id = ? AND new_lead_state IN ('locked', 'stale_locked')
            AND new_lead_agent_id != ? AND created_at > ?
          LIMIT 1
        `).get(parsed.workspaceId, parsed.agentId, thirtyMinsAgo)
        if (row) {
          const reason = 'Self-claim rejected: foreign lead existed within the last 30 minutes.'
          deps.logEvent({ action: 'lead_claim_blocked', entity: 'workspace_lead', entityId: parsed.workspaceId, actorAgent: parsed.actorAgentId, metadata: { requestingAgentId: parsed.agentId, priorLeadAgentId: workspace.leadAgentId || null, priorLeadState: workspace.leadState, reason } })
          throw new Error(reason)
        }
      }
    }
  }

  const currentRoles: string[] = agent.roles || []
  if (!currentRoles.includes('lead')) {
    const nextRoles = ['lead', ...currentRoles]
    adapter.requireSqlite().prepare(`
      UPDATE agent_instances
      SET role_json = ?, is_lead = 1, lead_state = 'locked', updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(nextRoles), now, parsed.agentId)
  } else {
    adapter.requireSqlite().prepare(`
      UPDATE agent_instances
      SET is_lead = 1, lead_state = 'locked', updated_at = ?
      WHERE id = ?
    `).run(now, parsed.agentId)
  }

  adapter.requireSqlite().prepare(`
    UPDATE workspaces
    SET lead_agent_id = ?, lead_state = 'locked', lead_gate_opened_at = NULL, updated_at = ?
    WHERE id = ?
  `).run(parsed.agentId, now, parsed.workspaceId)

  if (agent.sessionId) {
    adapter.requireSqlite().prepare(`
      UPDATE sessions SET updated_at = ? WHERE id = ?
    `).run(now, agent.sessionId)
  }

  recordLeadTransition(deps, {
    workspaceId: parsed.workspaceId,
    prevLeadAgentId: workspace.leadAgentId,
    newLeadAgentId: parsed.agentId,
    trigger: 'manual',
    reason: 'Lead role set explicitly.',
    actorAgentId: parsed.actorAgentId || 'unknown',
    prevLeadState: workspace.leadState,
    newLeadState: 'locked'
  })

  const updated = deps.getWorkspaceById(parsed.workspaceId)
  if (!updated) throw new Error(`Unable to load workspace: ${parsed.workspaceId}`)
  deps.logEvent({
    action: 'write',
    entity: 'workspace_lead',
    entityId: parsed.workspaceId,
    metadata: {
      prevLeadAgentId: workspace.leadAgentId || null,
      leadAgentId: parsed.agentId,
      trigger: 'manual',
      actorAgentId: parsed.actorAgentId || 'unknown'
    }
  })
  deps.publishLiveEvent('workspace.updated', parsed.workspaceId, {
    workspaceId: parsed.workspaceId,
    leadAgentId: parsed.agentId,
    leadState: 'locked'
  })
  return updated
}

export async function setWorkspaceLeadAsync(deps: LeadStateDeps, input: unknown): Promise<LeadStateWorkspace> {
  if (deps.adapter.engine === 'sqlite') {
    return setWorkspaceLead(deps, input)
  }

  const parsed = WorkspaceLeadInputSchema.parse(input)
  const workspace = await deps.getWorkspaceByIdAsync(parsed.workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${parsed.workspaceId}`)
  const now = new Date().toISOString()
  const pool = deps.adapter.requirePostgres()

  await pool.query(
    `
    UPDATE agent_instances
    SET is_lead = 0, lead_state = NULL, updated_at = $1
    WHERE workspace_id = $2
    `,
    [now, parsed.workspaceId]
  )

  if (workspace.leadAgentId) {
    const priorResult = await pool.query(
      'SELECT role_json FROM agent_instances WHERE id = $1',
      [workspace.leadAgentId]
    )
    if (priorResult.rows.length > 0) {
      const stripped = (JSON.parse(priorResult.rows[0].role_json || '[]') as string[]).filter((r: string) => r !== 'lead')
      await pool.query(
        'UPDATE agent_instances SET role_json = $1, updated_at = $2 WHERE id = $3',
        [JSON.stringify(stripped), now, workspace.leadAgentId]
      )
    }
  }

  if (!parsed.agentId) {
    await pool.query(
      `
      UPDATE workspaces
      SET lead_agent_id = NULL, lead_state = 'missing', updated_at = $1
      WHERE id = $2
      `,
      [now, parsed.workspaceId]
    )
    await recordLeadTransitionAsync(deps, {
      workspaceId: parsed.workspaceId,
      prevLeadAgentId: workspace.leadAgentId,
      newLeadAgentId: undefined,
      trigger: 'cleared',
      reason: 'Lead role cleared explicitly.',
      actorAgentId: parsed.actorAgentId || 'unknown',
      prevLeadState: workspace.leadState,
      newLeadState: 'missing'
    })
    const cleared = await deps.getWorkspaceByIdAsync(parsed.workspaceId)
    if (!cleared) throw new Error(`Unable to load workspace: ${parsed.workspaceId}`)
    deps.logEvent({
      action: 'write',
      entity: 'workspace_lead',
      entityId: parsed.workspaceId,
      metadata: {
        prevLeadAgentId: workspace.leadAgentId || null,
        leadAgentId: null,
        trigger: 'cleared',
        actorAgentId: parsed.actorAgentId || 'unknown'
      }
    })
    deps.publishLiveEvent('workspace.updated', parsed.workspaceId, {
      workspaceId: parsed.workspaceId,
      leadAgentId: null,
      leadState: 'missing'
    })
    return cleared
  }

  const agent = await deps.getAgentInstanceByIdAsync(parsed.agentId)
  if (!agent) throw new Error(`Agent instance not found: ${parsed.agentId}`)
  if (agent.workspaceId !== parsed.workspaceId) {
    throw new Error(`Agent instance ${parsed.agentId} does not belong to workspace ${parsed.workspaceId}`)
  }
  if (agent.status !== 'active') {
    throw new Error(`Agent instance is not active: ${parsed.agentId}`)
  }

  if (parsed.actorAgentId === parsed.agentId && !parsed.operatorOverride) {
    const isAlreadyLead = workspace.leadAgentId === parsed.agentId
    if (!isAlreadyLead) {
      if (workspace.leadState !== 'missing') {
        const reason = 'Self-claim rejected: active lead exists.'
        deps.logEvent({ action: 'lead_claim_blocked', entity: 'workspace_lead', entityId: parsed.workspaceId, actorAgent: parsed.actorAgentId, metadata: { requestingAgentId: parsed.agentId, priorLeadAgentId: workspace.leadAgentId || null, priorLeadState: workspace.leadState, reason } })
        throw new Error(reason)
      } else {
        const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString()
        const adapter = deps.adapter
        if (adapter.engine === 'sqlite') {
          const row = adapter.requireSqlite().prepare(`
            SELECT id FROM lead_transitions
            WHERE workspace_id = ? AND new_lead_state IN ('locked', 'stale_locked')
              AND new_lead_agent_id != ? AND created_at > ?
            LIMIT 1
          `).get(parsed.workspaceId, parsed.agentId, thirtyMinsAgo)
          if (row) {
            const reason = 'Self-claim rejected: foreign lead existed within the last 30 minutes.'
            deps.logEvent({ action: 'lead_claim_blocked', entity: 'workspace_lead', entityId: parsed.workspaceId, actorAgent: parsed.actorAgentId, metadata: { requestingAgentId: parsed.agentId, priorLeadAgentId: workspace.leadAgentId || null, priorLeadState: workspace.leadState, reason } })
            throw new Error(reason)
          }
        } else {
          const pgPool = adapter.requirePostgres()
          const result = await pgPool.query(`
            SELECT id FROM lead_transitions
            WHERE workspace_id = $1 AND new_lead_state IN ('locked', 'stale_locked')
              AND new_lead_agent_id != $2 AND created_at > $3
            LIMIT 1
          `, [parsed.workspaceId, parsed.agentId, thirtyMinsAgo])
          if (result.rowCount && result.rowCount > 0) {
            const reason = 'Self-claim rejected: foreign lead existed within the last 30 minutes.'
            deps.logEvent({ action: 'lead_claim_blocked', entity: 'workspace_lead', entityId: parsed.workspaceId, actorAgent: parsed.actorAgentId, metadata: { requestingAgentId: parsed.agentId, priorLeadAgentId: workspace.leadAgentId || null, priorLeadState: workspace.leadState, reason } })
            throw new Error(reason)
          }
        }
      }
    }
  }

  const currentRoles: string[] = agent.roles || []
  if (!currentRoles.includes('lead')) {
    const nextRoles = ['lead', ...currentRoles]
    await pool.query(
      `
      UPDATE agent_instances
      SET role_json = $1, is_lead = 1, lead_state = 'locked', updated_at = $2
      WHERE id = $3
      `,
      [JSON.stringify(nextRoles), now, parsed.agentId]
    )
  } else {
    await pool.query(
      `
      UPDATE agent_instances
      SET is_lead = 1, lead_state = 'locked', updated_at = $1
      WHERE id = $2
      `,
      [now, parsed.agentId]
    )
  }

  await pool.query(
    `
    UPDATE workspaces
    SET lead_agent_id = $1, lead_state = 'locked', lead_gate_opened_at = NULL, updated_at = $2
    WHERE id = $3
    `,
    [parsed.agentId, now, parsed.workspaceId]
  )

  if (agent.sessionId) {
    await pool.query(
      `UPDATE sessions SET updated_at = $1 WHERE id = $2`,
      [now, agent.sessionId]
    )
  }

  await recordLeadTransitionAsync(deps, {
    workspaceId: parsed.workspaceId,
    prevLeadAgentId: workspace.leadAgentId,
    newLeadAgentId: parsed.agentId,
    trigger: 'manual',
    reason: 'Lead role set explicitly.',
    actorAgentId: parsed.actorAgentId || 'unknown',
    prevLeadState: workspace.leadState,
    newLeadState: 'locked'
  })

  const updated = await deps.getWorkspaceByIdAsync(parsed.workspaceId)
  if (!updated) throw new Error(`Unable to load workspace: ${parsed.workspaceId}`)
  deps.logEvent({
    action: 'write',
    entity: 'workspace_lead',
    entityId: parsed.workspaceId,
    metadata: {
      prevLeadAgentId: workspace.leadAgentId || null,
      leadAgentId: parsed.agentId,
      trigger: 'manual',
      actorAgentId: parsed.actorAgentId || 'unknown'
    }
  })
  deps.publishLiveEvent('workspace.updated', parsed.workspaceId, {
    workspaceId: parsed.workspaceId,
    leadAgentId: parsed.agentId,
    leadState: 'locked'
  })
  return updated
}

export function listLeadTransitions(deps: LeadStateDeps, workspaceId: string, limit = 20): LeadTransitionRecord[] {
  const adapter = deps.adapter
  if (adapter.engine !== 'sqlite') {
    throw new Error('listLeadTransitions called synchronously on non-sqlite engine. Use listLeadTransitionsAsync instead.')
  }
  const workspace = deps.getWorkspaceById(workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.namespace !== deps.namespace) {
    throw new Error(`Workspace namespace mismatch: ${workspaceId}`)
  }
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20
  const rows = adapter.requireSqlite().prepare(`
    SELECT
      id,
      workspace_id as workspaceId,
      prev_lead_agent_id as prevLeadAgentId,
      new_lead_agent_id as newLeadAgentId,
      trigger,
      reason,
      actor_agent_id as actorAgentId,
      prev_lead_state as prevLeadState,
      new_lead_state as newLeadState,
      created_at as createdAt,
      metadata_json as metadataJson
    FROM lead_transitions
    WHERE workspace_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `).all(workspaceId, safeLimit) as Array<LeadTransitionRow>
  return rows.map(toLeadTransitionRecord)
}

export async function listLeadTransitionsAsync(deps: LeadStateDeps, workspaceId: string, limit = 20): Promise<LeadTransitionRecord[]> {
  if (deps.adapter.engine === 'sqlite') {
    return listLeadTransitions(deps, workspaceId, limit)
  }
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  if (workspace.namespace !== deps.namespace) {
    throw new Error(`Workspace namespace mismatch: ${workspaceId}`)
  }
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 20
  const pool = deps.adapter.requirePostgres()
  const result = await pool.query<LeadTransitionRow>(
    `
    SELECT id, workspace_id as "workspaceId", prev_lead_agent_id as "prevLeadAgentId",
           new_lead_agent_id as "newLeadAgentId", trigger, reason, actor_agent_id as "actorAgentId",
           prev_lead_state as "prevLeadState", new_lead_state as "newLeadState",
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
           metadata_json as "metadataJson"
    FROM lead_transitions
    WHERE workspace_id = $1
    ORDER BY created_at DESC
    LIMIT $2
    `,
    [workspaceId, safeLimit]
  )
  return result.rows.map(toLeadTransitionRecord)
}
