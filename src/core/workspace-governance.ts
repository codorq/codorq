import { AllowedAgentSchema } from '../agents.js'
import type { StorageAdapter } from '../db/adapter.js'
import type { AgentInstanceRecord } from './agents-service.js'
import type { LiveEventType } from './event-bus.js'
import * as operatorHolds from './operator-holds.js'
import { resolveWorkspaceHold } from './operator-holds.js'
import * as workspaceGroups from './workspace-groups.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface WorkspaceGovernanceEvent {
  action: string
  entity: string
  entityId?: string
  actorAgent?: string
  actorAgentId?: string
  projectPath?: string
  sessionId?: string
  metadata?: Record<string, unknown>
}

/** Facade-owned capabilities the governance orchestration needs; each one stays implemented in service.ts. */
export interface WorkspaceGovernancePorts {
  getAdapter(): StorageAdapter
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  listWorkspacesAsync(): Promise<WorkspaceRecord[]>
  getAgentInstanceByIdAsync(agentId: string): Promise<AgentInstanceRecord | null>
  logEvent(event: WorkspaceGovernanceEvent): void
  invalidateCaches(workspaceId?: string): void
  publishLiveEvent(type: LiveEventType, workspaceId: string | undefined, payload: Record<string, unknown>): void
  clearLiveWakeRetryCapsForWorkspaceResumeAsync(workspaceId: string): Promise<void>
}

/** Operator holds and workspace groups: the operator-governance orchestration formerly inlined in MemoryService. */
export class WorkspaceGovernance {
  constructor(private readonly ports: WorkspaceGovernancePorts) {}

  // Set while this process knows of a draining hold, so a task write settles it at once without
  // adding a hold query to every task update. Holds set by another process settle on the reaper tick.
  operatorHoldMayBeDraining = false

  private operatorHoldsDeps(): operatorHolds.OperatorHoldsDeps {
    return { adapter: this.ports.getAdapter() }
  }

  async listOperatorHoldsAsync(opts: { includeEnded?: boolean; limit?: number } = {}): Promise<operatorHolds.OperatorHoldRecord[]> {
    return operatorHolds.listOperatorHoldsAsync(this.operatorHoldsDeps(), opts)
  }

  async getOperatorHoldAsync(holdId: string): Promise<operatorHolds.OperatorHoldRecord | null> {
    return operatorHolds.getOperatorHoldAsync(this.operatorHoldsDeps(), holdId)
  }

  /**
   * Starts a hold in `draining`: new claims, assignments and new-work wakes stop at once, while work
   * agents already own may reach a safe handoff. Authority is checked by the caller's transport
   * (operator header, local CLI, or the resolved MCP actor) through assertOperatorHoldAuthority.
   */
  async createOperatorHoldAsync(input: {
    scope: operatorHolds.OperatorHoldScope
    workspaceId?: string
    groupId?: string
    families?: string[]
    reason?: string
    expiresAt?: string
    actor: string
  }): Promise<operatorHolds.OperatorHoldRecord> {
    const scopeId = input.scope === 'workspace'
      ? input.workspaceId?.trim() || ''
      : input.scope === 'group' ? input.groupId?.trim() || '' : null
    if (input.scope === 'workspace') {
      if (!scopeId) throw new Error('workspaceId is required for a workspace hold.')
      if (!(await this.ports.getWorkspaceByIdAsync(scopeId))) throw new Error(`Workspace not found: ${scopeId}`)
    }
    if (input.scope === 'group') {
      if (!scopeId) throw new Error('groupId is required for a group hold.')
      const group = await workspaceGroups.getWorkspaceGroupAsync(this.workspaceGroupsDeps(), scopeId)
      if (!group) throw new Error(`Workspace group not found: ${scopeId}`)
      if (group.archivedAt) throw new Error(`Workspace group ${scopeId} is archived; restore it before holding it.`)
    }
    const families = input.families && input.families.length > 0
      ? [...new Set(input.families.map(family => AllowedAgentSchema.parse(family.trim().toLowerCase())))]
      : null
    if (input.expiresAt && !(Date.parse(input.expiresAt) > Date.now())) {
      throw new Error('expiresAt must be a future ISO timestamp.')
    }
    this.operatorHoldMayBeDraining = true
    const hold = await operatorHolds.insertOperatorHoldAsync(this.operatorHoldsDeps(), {
      scope: input.scope,
      scopeId,
      families,
      reason: input.reason?.trim() || undefined,
      actor: input.actor,
      expiresAt: input.expiresAt
    })
    this.ports.logEvent({
      action: 'operator_hold_created',
      entity: 'operator_hold',
      entityId: hold.id,
      metadata: { scope: hold.scope, workspaceId: hold.scopeId, families: hold.families, reason: hold.reason, expiresAt: hold.expiresAt, actor: hold.actor }
    })
    this.publishOperatorHoldChange(hold)
    await this.reconcileOperatorHoldsAsync()
    return (await operatorHolds.getOperatorHoldAsync(this.operatorHoldsDeps(), hold.id)) || hold
  }

  /** Ends exactly one hold. Every other hold, family policy and workspace status is left as it was. */
  async endOperatorHoldAsync(input: { holdId: string; actor: string }): Promise<operatorHolds.OperatorHoldRecord> {
    const existing = await operatorHolds.getOperatorHoldAsync(this.operatorHoldsDeps(), input.holdId)
    if (!existing) throw new Error(`Operator hold not found: ${input.holdId}`)
    if (existing.endedAt) return existing
    const ended = await operatorHolds.endOperatorHoldAsync(this.operatorHoldsDeps(), input.holdId, 'resumed')
    if (!ended) return (await operatorHolds.getOperatorHoldAsync(this.operatorHoldsDeps(), input.holdId)) || existing
    await this.afterOperatorHoldEndedAsync(ended, input.actor)
    return ended
  }

  /**
   * Durable hold upkeep: ends expired holds and moves a draining hold to paused once nothing it covers
   * is still in flight. Runs on the reaper tick and after each hold write, so it needs no scheduler.
   */
  async reconcileOperatorHoldsAsync(nowMs = Date.now()): Promise<{ expired: string[]; paused: string[] }> {
    const deps = this.operatorHoldsDeps()
    const active = await operatorHolds.listOperatorHoldsAsync(deps)
    const expired: string[] = []
    const paused: string[] = []
    const draining: operatorHolds.OperatorHoldRecord[] = []
    for (const hold of active) {
      if (hold.expiresAt && Date.parse(hold.expiresAt) <= nowMs) {
        const ended = await operatorHolds.endOperatorHoldAsync(deps, hold.id, 'expired')
        if (ended) {
          expired.push(ended.id)
          await this.afterOperatorHoldEndedAsync(ended, 'system:expiry')
        }
      } else if (hold.state === 'draining') {
        draining.push(hold)
      }
    }
    this.operatorHoldMayBeDraining = draining.length > 0
    if (draining.length === 0) return { expired, paused }
    const { inFlight, familyOf, groupMembers } = await this.loadInFlightTasksWithFamiliesAsync()
    for (const hold of draining) {
      if (operatorHolds.countHoldInFlightTasks(hold, inFlight, familyOf, groupMembers) > 0) continue
      const settled = await operatorHolds.markOperatorHoldPausedAsync(deps, hold.id)
      if (!settled) continue
      paused.push(settled.id)
      this.ports.logEvent({
        action: 'operator_hold_paused',
        entity: 'operator_hold',
        entityId: settled.id,
        metadata: { scope: settled.scope, workspaceId: settled.scopeId, families: settled.families }
      })
      this.publishOperatorHoldChange(settled)
    }
    this.operatorHoldMayBeDraining = paused.length < draining.length
    return { expired, paused }
  }

  async getOperatorHoldInFlightCountAsync(hold: operatorHolds.OperatorHoldRecord): Promise<number> {
    const { inFlight, familyOf, groupMembers } = await this.loadInFlightTasksWithFamiliesAsync()
    return operatorHolds.countHoldInFlightTasks(hold, inFlight, familyOf, groupMembers)
  }

  private async loadInFlightTasksWithFamiliesAsync(): Promise<{
    inFlight: operatorHolds.InFlightTaskRow[]
    familyOf: (agentId: string) => string | undefined
    groupMembers: (groupId: string) => readonly string[]
  }> {
    const inFlight = await operatorHolds.listInFlightTasksAsync(this.operatorHoldsDeps())
    const families = new Map<string, string | undefined>()
    for (const task of inFlight) {
      if (task.assignedAgentId && !families.has(task.assignedAgentId)) {
        families.set(task.assignedAgentId, (await this.ports.getAgentInstanceByIdAsync(task.assignedAgentId))?.family)
      }
    }
    const groups = await workspaceGroups.listWorkspaceGroupsAsync(this.workspaceGroupsDeps(), { includeArchived: true })
    const members = new Map(groups.map(group => [group.id, group.memberWorkspaceIds]))
    return { inFlight, familyOf: agentId => families.get(agentId), groupMembers: groupId => members.get(groupId) || [] }
  }

  private async afterOperatorHoldEndedAsync(hold: operatorHolds.OperatorHoldRecord, actor: string): Promise<void> {
    this.ports.logEvent({
      action: hold.endReason === 'expired' ? 'operator_hold_expired' : 'operator_hold_ended',
      entity: 'operator_hold',
      entityId: hold.id,
      metadata: { scope: hold.scope, workspaceId: hold.scopeId, families: hold.families, endReason: hold.endReason, actor }
    })
    // Same resume courtesy as setWorkspaceStatusAsync: live wake-retry caps accumulated while held
    // must not throttle the first wakes after the hold ends.
    const workspaceIds = hold.scope === 'workspace' && hold.scopeId
      ? [hold.scopeId]
      : (await this.ports.listWorkspacesAsync()).map(workspace => workspace.id)
    for (const workspaceId of workspaceIds) {
      if (!resolveWorkspaceHold(await this.ports.getWorkspaceByIdAsync(workspaceId))) {
        await this.ports.clearLiveWakeRetryCapsForWorkspaceResumeAsync(workspaceId)
      }
    }
    this.publishOperatorHoldChange(hold)
  }

  private publishOperatorHoldChange(hold: operatorHolds.OperatorHoldRecord): void {
    this.ports.invalidateCaches(hold.scope === 'workspace' && hold.scopeId ? hold.scopeId : undefined)
    this.ports.publishLiveEvent('workspace.updated', hold.scope === 'workspace' ? hold.scopeId || undefined : undefined, {
      workspaceId: hold.scopeId,
      operatorHold: hold
    })
  }

  private workspaceGroupsDeps(): workspaceGroups.WorkspaceGroupsDeps {
    return { adapter: this.ports.getAdapter() }
  }

  async listWorkspaceGroupsAsync(opts: { includeArchived?: boolean } = {}): Promise<workspaceGroups.WorkspaceGroupRecord[]> {
    return workspaceGroups.listWorkspaceGroupsAsync(this.workspaceGroupsDeps(), opts)
  }

  async getWorkspaceGroupAsync(groupId: string): Promise<workspaceGroups.WorkspaceGroupRecord | null> {
    return workspaceGroups.getWorkspaceGroupAsync(this.workspaceGroupsDeps(), groupId)
  }

  private async requireWorkspaceGroupAsync(groupId: string): Promise<workspaceGroups.WorkspaceGroupRecord> {
    const group = await workspaceGroups.getWorkspaceGroupAsync(this.workspaceGroupsDeps(), groupId)
    if (!group) throw new Error(`Workspace group not found: ${groupId}`)
    return group
  }

  private publishWorkspaceGroupChange(action: string, group: workspaceGroups.WorkspaceGroupRecord, actor: string, metadata: Record<string, unknown>, workspaceIds: string[]): void {
    this.ports.logEvent({ action, entity: 'workspace_group', entityId: group.id, metadata: { ...metadata, title: group.title, actor } })
    for (const workspaceId of new Set(workspaceIds)) {
      this.ports.invalidateCaches(workspaceId)
      this.ports.publishLiveEvent('workspace.updated', workspaceId, { workspaceId, workspaceGroup: { id: group.id, title: group.title, archivedAt: group.archivedAt } })
    }
  }

  /** Groups are operator-managed collections that scope operator holds; they never move or own data. */
  async createWorkspaceGroupAsync(input: { title: string; memberWorkspaceIds?: string[]; actor: string }): Promise<workspaceGroups.WorkspaceGroupRecord> {
    for (const workspaceId of input.memberWorkspaceIds || []) {
      if (!(await this.ports.getWorkspaceByIdAsync(workspaceId))) throw new Error(`Workspace not found: ${workspaceId}`)
    }
    const group = await workspaceGroups.createWorkspaceGroupAsync(this.workspaceGroupsDeps(), input)
    this.publishWorkspaceGroupChange('group_created', group, input.actor, { members: group.memberWorkspaceIds }, group.memberWorkspaceIds)
    return group
  }

  async renameWorkspaceGroupAsync(input: { groupId: string; title: string; actor: string }): Promise<workspaceGroups.WorkspaceGroupRecord> {
    const before = await this.requireWorkspaceGroupAsync(input.groupId)
    await workspaceGroups.renameWorkspaceGroupAsync(this.workspaceGroupsDeps(), input.groupId, input.title)
    const group = await this.requireWorkspaceGroupAsync(input.groupId)
    if (group.title !== before.title) {
      this.publishWorkspaceGroupChange('group_renamed', group, input.actor, { from: before.title, to: group.title }, group.memberWorkspaceIds)
    }
    return group
  }

  /**
   * Archiving hides a group and stops it scoping anything; it deletes nothing. A group with an active
   * hold cannot be archived, because that would silently resume every member workspace: the operator
   * ends the hold first.
   */
  async setWorkspaceGroupArchivedAsync(input: { groupId: string; archived: boolean; actor: string }): Promise<workspaceGroups.WorkspaceGroupRecord> {
    await this.requireWorkspaceGroupAsync(input.groupId)
    const changed = await workspaceGroups.setWorkspaceGroupArchivedAsync(this.workspaceGroupsDeps(), input.groupId, input.archived)
    const group = await this.requireWorkspaceGroupAsync(input.groupId)
    if (changed) {
      this.publishWorkspaceGroupChange(input.archived ? 'group_archived' : 'group_restored', group, input.actor, { members: group.memberWorkspaceIds }, group.memberWorkspaceIds)
    }
    return group
  }

  async setWorkspaceGroupMemberAsync(input: { groupId: string; workspaceId: string; member: boolean; actor: string }): Promise<workspaceGroups.WorkspaceGroupRecord> {
    await this.requireWorkspaceGroupAsync(input.groupId)
    if (input.member && !(await this.ports.getWorkspaceByIdAsync(input.workspaceId))) throw new Error(`Workspace not found: ${input.workspaceId}`)
    const changed = input.member
      ? await workspaceGroups.addWorkspaceGroupMemberAsync(this.workspaceGroupsDeps(), input.groupId, input.workspaceId, input.actor)
      : await workspaceGroups.removeWorkspaceGroupMemberAsync(this.workspaceGroupsDeps(), input.groupId, input.workspaceId)
    const group = await this.requireWorkspaceGroupAsync(input.groupId)
    if (changed) {
      this.publishWorkspaceGroupChange(input.member ? 'group_member_added' : 'group_member_removed', group, input.actor, { workspaceId: input.workspaceId }, [input.workspaceId])
      await this.reconcileOperatorHoldsAsync()
    }
    return group
  }
}
