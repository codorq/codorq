// Capability-floor guard extracted from service.ts (task 0b9722d5, design 052eb33b next slice 1).
// The direct-claim and assignment floor, the verified-authority checks for weakening it, and the
// qualified sign-off rule. Reads go through the explicit ports below; MemoryService keeps the
// private assertTaskCapabilityFloorAsync delegator that tasks-crud reaches through its deps.
import type { AgentCapabilityRow } from '../db/capability.js'
import type { TaskStatus } from '../tasks/status.js'
import type { AgentInstanceRecord } from './agents-service.js'
import {
  capabilityTierMapFrom,
  evaluateCapabilityFloor,
  readCapabilityFloorOverride,
  resolveAgentRoutingScoreFromMap,
  type CapabilityFloorDecision
} from './capability-router.js'
import type { MemoryServiceOptions } from './service-options.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface CapabilityFloorDeps {
  options: Pick<MemoryServiceOptions, 'verifiedOperator' | 'verifiedActorAgentId'>
  getAgentInstanceByIdAsync: (agentId: string) => Promise<AgentInstanceRecord | null>
  getWorkspaceByIdAsync: (workspaceId: string) => Promise<WorkspaceRecord | null>
  listCapabilityMatrixAsync: () => Promise<AgentCapabilityRow[]>
}

// One capability floor for direct claims and assignments (task 545f9b3e), the same decision the
// scheduler and dispatcher apply. A claim into any active stage checks the claiming actor; a direct
// assignment checks the new assignee. capabilityFloorOverride is the only exception, and only the
// workspace lead or an operator may write it.
export interface TaskCapabilityFloorInput {
  workspaceId?: string
  nextWorkspaceId?: string
  taskId: string
  taskTitle: string
  taskComplexity?: number | null
  currentStatus: TaskStatus
  nextStatus: TaskStatus
  actorAgentId?: string
  actorAgent?: string
  currentAssignedAgentId?: string
  nextAssignedAgentId?: string
  revalidateAssignedAgent?: boolean
  nextMetadata?: Record<string, unknown>
  protectedFloorWeakened: boolean
  overrideWritten: boolean
  signoffRequiresQualifiedAgent?: boolean
}

export async function assertTaskCapabilityFloorAsync(deps: CapabilityFloorDeps, input: TaskCapabilityFloorInput): Promise<string | undefined> {
  // A workspace task keeps its workspace: stripping or moving it would take the task out of the
  // scope every guard below keys on (finding dc10e9fa).
  if (input.workspaceId && input.nextWorkspaceId !== input.workspaceId) {
    throw new Error(`workspaceId of task ${input.taskId} cannot be removed or changed (${input.workspaceId}).`)
  }
  if (input.overrideWritten && !input.workspaceId) {
    throw new Error(`capabilityFloorOverride on task ${input.taskId} requires a workspace task.`)
  }
  let floorAuthority = input.protectedFloorWeakened && deps.options.verifiedOperator ? 'operator:web' : undefined
  if (input.protectedFloorWeakened && !deps.options.verifiedOperator) {
    const authorityId = deps.options.verifiedActorAgentId
    const authority = authorityId ? await deps.getAgentInstanceByIdAsync(authorityId) : null
    const workspace = input.workspaceId ? await deps.getWorkspaceByIdAsync(input.workspaceId) : null
    if (!authority || !input.workspaceId || authority.workspaceId !== input.workspaceId ||
      !(authority.family === 'human' || authority.roles.includes('lead') || workspace?.leadAgentId === authority.id)) {
      throw new Error(`Weakening the capability floor of task ${input.taskId} requires a verified workspace lead or operator; actorAgentId and agent:'human' do not grant authority.`)
    }
    floorAuthority = authority.id
  }
  if (!input.workspaceId) return floorAuthority
  const actor = input.actorAgentId ? await deps.getAgentInstanceByIdAsync(input.actorAgentId) : null
  if (input.overrideWritten) {
    // Authority comes from the verified transport occupant only (finding c7d9611b): a claimed
    // actorAgentId or agent:'human' is caller-supplied and would let any agent pose as the lead.
    const authorityId = deps.options.verifiedActorAgentId
    const authority = authorityId ? await deps.getAgentInstanceByIdAsync(authorityId) : null
    const workspace = await deps.getWorkspaceByIdAsync(input.workspaceId)
    const authorized = Boolean(
      authority &&
      authority.workspaceId === input.workspaceId &&
      (authority.family === 'human' || authority.roles.includes('lead') || workspace?.leadAgentId === authority.id)
    )
    if (!authority || !authorized) {
      throw new Error(`capabilityFloorOverride on task ${input.taskId} may only be written by the workspace lead or an operator on a verified MCP session (agent_register or session_start).`)
    }
    const override = readCapabilityFloorOverride(input.nextMetadata)
    if (override && override.authorizedBy !== authority.id) {
      throw new Error(`capabilityFloorOverride.authorizedBy on task ${input.taskId} must be the verified writer ${authority.id}, not ${override.authorizedBy}.`)
    }
  }

  const subjects = new Set<string>()
  const claimStatuses: TaskStatus[] = ['in_progress', 'review_in_progress', 'qa_in_progress']
  if (input.actorAgentId && input.nextStatus !== input.currentStatus && claimStatuses.includes(input.nextStatus)) {
    subjects.add(input.actorAgentId)
  }
  if (input.nextAssignedAgentId && (input.revalidateAssignedAgent || input.nextAssignedAgentId !== input.currentAssignedAgentId)) {
    subjects.add(input.nextAssignedAgentId)
  }
  // QA PASS is the sign-off whether it lands in tested (Git work) or done (non-Git); the lead's
  // tested -> done integration close is not a QA sign-off (task f83b1e7b).
  const qaSignoffTarget = input.nextStatus === 'tested' || (input.nextStatus === 'done' && input.currentStatus !== 'tested')
  const signoff = Boolean(input.signoffRequiresQualifiedAgent && actor && qaSignoffTarget && input.currentStatus !== input.nextStatus)
  if (subjects.size === 0 && !signoff) return floorAuthority

  const tierMap = capabilityTierMapFrom(await deps.listCapabilityMatrixAsync())
  for (const agentId of subjects) {
    const agent = agentId === actor?.id ? actor : await deps.getAgentInstanceByIdAsync(agentId)
    if (!agent) continue
    const decision = evaluateAgentCapabilityFloor(agent, tierMap, input.taskComplexity, input.nextMetadata)
    if (!decision.eligible) {
      throw new Error(
        `${decision.reason}: ${describeCapabilityFloorShortfall(agent, decision, input.taskTitle, input.taskId)}. Route it to a capable agent, or have the lead or operator record a capabilityFloorOverride naming this agent.`
      )
    }
  }
  if (signoff && actor) {
    const decision = evaluateAgentCapabilityFloor(actor, tierMap, input.taskComplexity, undefined)
    if (!decision.eligible) {
      throw new Error(
        `${decision.reason}: qualified final sign-off required: ${describeCapabilityFloorShortfall(actor, decision, input.taskTitle, input.taskId)}. A capabilityFloorOverride admits mechanical QA only; on P0 or security work an agent at the task tier moves it to done.`
      )
    }
  }
  return floorAuthority
}

export function evaluateAgentCapabilityFloor(
  agent: AgentInstanceRecord,
  tierMap: ReturnType<typeof capabilityTierMapFrom>,
  taskComplexity: number | null | undefined,
  taskMetadata: Record<string, unknown> | undefined
): CapabilityFloorDecision {
  return evaluateCapabilityFloor({
    agentId: agent.id,
    agentFamily: agent.family,
    agentScore: resolveAgentRoutingScoreFromMap(agent, tierMap),
    taskComplexity,
    taskMetadata
  })
}

export function describeCapabilityFloorShortfall(
  agent: AgentInstanceRecord,
  decision: Extract<CapabilityFloorDecision, { eligible: false }>,
  taskTitle: string,
  taskId: string
): string {
  return `${agent.displayName || agent.id} (${agent.model || 'no model'}, capability tier ${decision.actual}) is below complexity ${decision.required} of task "${taskTitle}" (${taskId})`
}
