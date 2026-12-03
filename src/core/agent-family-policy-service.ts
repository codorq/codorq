import {
  defaultGlobalAgentFamilyPolicy, parseGlobalAgentFamilyPolicy,
  parseWorkspaceAgentFamilyPolicy, evaluateEffectiveAgentFamilyPolicy,
  type ExecutionAgentFamily, type AgentFamilyPolicyMode,
  type GlobalAgentFamilyPolicy, type WorkspaceAgentFamilyPolicy, type EffectiveAgentFamilyPolicy
} from './agent-family-policy.js'
import type { WorkspaceRecord } from './workspaces.js'

type StorageWriteResult = void | Promise<unknown>
export type PolicyClock = { (op: 'now'): number; (op: 'iso'): string }
export interface GlobalPolicyWrite {
  family: ExecutionAgentFamily
  enabled: boolean
  reason?: string
  updatedBy?: string
  actorAgentId?: string
}
export interface WorkspacePolicyWrite {
  workspaceId: string
  family: ExecutionAgentFamily
  mode: AgentFamilyPolicyMode
  reason?: string
  updatedBy?: string
  actorAgentId?: string
}
type PolicyAudit = {
  action: 'set_global_agent_family_policy' | 'set_workspace_agent_family_policy'
  entity: 'system' | 'workspace'
  entityId: string
  metadata: { family: ExecutionAgentFamily; enabled?: boolean; mode?: AgentFamilyPolicyMode; reason?: string; updatedBy: string }
}
export interface AgentFamilyPolicyPorts {
  storage: {
    readGlobalRaw(): { value: string } | undefined | Promise<{ rows: Array<{ value: unknown }> }>
    writeGlobalRaw(json: string, updatedAt: string): StorageWriteResult
    readWorkspace(id: string): Promise<WorkspaceRecord | null>
    writeWorkspaceMetadata(id: string, metadata: Record<string, unknown>, clock: PolicyClock): StorageWriteResult
  }
  invalidateWorkspace(id: string): void
  publishWorkspaceUpdated(id: string, payload: Pick<WorkspaceRecord, 'title' | 'status'> & {
    workspaceId: string; agentFamilyPolicy: WorkspaceAgentFamilyPolicy
  }): void
  logEvent(event: PolicyAudit): void
  clock: PolicyClock
}

/** One instance per facade; construction retains ports without performing effects. */
export class AgentFamilyPolicyService {
  private cachedGlobalPolicy: { policy: GlobalAgentFamilyPolicy; loadedAt: number } | null = null

  constructor(private readonly ports: AgentFamilyPolicyPorts) {}

  async getGlobal(): Promise<GlobalAgentFamilyPolicy> {
    const now = this.ports.clock('now')
    if (this.cachedGlobalPolicy && now - this.cachedGlobalPolicy.loadedAt < 5_000) {
      return this.cachedGlobalPolicy.policy
    }
    const result = this.ports.storage.readGlobalRaw()
    let rawJson: string | null
    if (result instanceof Promise) {
      const res = await result
      rawJson = res.rows.length > 0 ? (res.rows[0].value as string) : null
    } else {
      rawJson = result ? result.value : null
    }
    let policy: GlobalAgentFamilyPolicy
    if (!rawJson) {
      policy = defaultGlobalAgentFamilyPolicy()
    } else {
      try {
        policy = parseGlobalAgentFamilyPolicy(JSON.parse(rawJson))
      } catch {
        policy = defaultGlobalAgentFamilyPolicy()
      }
    }
    this.cachedGlobalPolicy = { policy, loadedAt: now }
    return policy
  }

  async setGlobal(input: GlobalPolicyWrite): Promise<GlobalAgentFamilyPolicy> {
    const current = await this.getGlobal()
    const updatedPolicy: GlobalAgentFamilyPolicy = {
      ...current,
      [input.family]: {
        family: input.family,
        enabled: input.enabled,
        reason: input.reason?.trim() || undefined,
        updatedAt: this.ports.clock('iso'),
        updatedBy: input.updatedBy?.trim() || input.actorAgentId?.trim() || 'operator'
      }
    }
    const jsonVal = JSON.stringify(updatedPolicy)
    const nowIso = this.ports.clock('iso')
    const result = this.ports.storage.writeGlobalRaw(jsonVal, nowIso)
    if (result instanceof Promise) await result
    this.cachedGlobalPolicy = { policy: updatedPolicy, loadedAt: this.ports.clock('now') }
    this.ports.logEvent({
      action: 'set_global_agent_family_policy', entity: 'system', entityId: 'global',
      metadata: { family: input.family, enabled: input.enabled, reason: input.reason,
        updatedBy: input.updatedBy || input.actorAgentId || 'operator' }
    })
    return updatedPolicy
  }

  async getWorkspace(workspaceId: string): Promise<WorkspaceAgentFamilyPolicy> {
    const workspace = await this.ports.storage.readWorkspace(workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
    return parseWorkspaceAgentFamilyPolicy(workspace.metadata?.agentFamilyPolicy)
  }

  async setWorkspace(input: WorkspacePolicyWrite): Promise<{
    workspace: WorkspaceRecord; workspacePolicy: WorkspaceAgentFamilyPolicy; effectivePolicy: EffectiveAgentFamilyPolicy
  }> {
    const workspace = await this.ports.storage.readWorkspace(input.workspaceId)
    if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`)
    const metadata: Record<string, unknown> = { ...(workspace.metadata || {}) }
    const currentPolicies = parseWorkspaceAgentFamilyPolicy(metadata.agentFamilyPolicy)
    currentPolicies[input.family] = {
      family: input.family, mode: input.mode, reason: input.reason?.trim() || undefined,
      updatedAt: this.ports.clock('iso'),
      updatedBy: input.updatedBy?.trim() || input.actorAgentId?.trim() || 'operator'
    }
    metadata.agentFamilyPolicy = currentPolicies
    const result = this.ports.storage.writeWorkspaceMetadata(input.workspaceId, metadata, this.ports.clock)
    if (result instanceof Promise) await result
    const updated = await this.ports.storage.readWorkspace(input.workspaceId)
    if (!updated) throw new Error(`Unable to load updated workspace: ${input.workspaceId}`)
    this.ports.invalidateWorkspace(input.workspaceId)
    const globalPolicy = await this.getGlobal()
    const effectivePolicy = evaluateEffectiveAgentFamilyPolicy(globalPolicy, currentPolicies)
    this.ports.publishWorkspaceUpdated(input.workspaceId, {
      workspaceId: input.workspaceId, title: updated.title, status: updated.status,
      agentFamilyPolicy: currentPolicies
    })
    this.ports.logEvent({
      action: 'set_workspace_agent_family_policy', entity: 'workspace', entityId: input.workspaceId,
      metadata: { family: input.family, mode: input.mode, reason: input.reason,
        updatedBy: input.updatedBy || input.actorAgentId || 'operator' }
    })
    return { workspace: updated, workspacePolicy: currentPolicies, effectivePolicy }
  }

  async getEffective(workspaceId: string): Promise<EffectiveAgentFamilyPolicy> {
    const globalPolicy = await this.getGlobal()
    const workspacePolicy = await this.getWorkspace(workspaceId)
    return evaluateEffectiveAgentFamilyPolicy(globalPolicy, workspacePolicy)
  }
}
