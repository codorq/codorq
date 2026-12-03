import { assertCoreBriefInput, isCoreBriefTool } from './brief-input.js'
import { CoreAuthError, type CorePrincipal, type CoreScope } from './types.js'
import { assertCoreTaskControlMetadata, coreTaskMetadataTargets } from './task-input-policy.js'
import { getRequiredRoleForTargetStatus, type TaskStatus } from '../../tasks/status.js'
import { AGENT_ROLES, roleSatisfies, type AgentRole } from '../../agents.js'
import { taskTransitionTargetStatus } from '../../mcp/task-transition.js'

// INERT COMPATIBILITY DRAFT. Applying this requires the reviewed shared Patch A
// contract and a separately reviewed composition target; it does not enable credentials.
import { MCP_HANDLER_CLASSIFICATION } from '../../mcp/handler-classification.js'
export const CORE_TOOL_POLICY = MCP_HANDLER_CLASSIFICATION

export function coreToolScope(name: string): CoreScope {
  const rule = Object.hasOwn(CORE_TOOL_POLICY, name) ? CORE_TOOL_POLICY[name] : undefined
  if (!rule || !('scope' in rule)) throw new CoreAuthError('scope_denied')
  return rule.scope
}

export interface ScopedTarget { workspaceId: string; namespace: string }

export function forceCoreQueryScope(principal: CorePrincipal, args: Record<string, unknown>): Record<string, unknown> {
  // Missing caller selectors never mean global/default namespace. A production
  // executor must map these authoritative values to each typed query API.
  return { ...args, workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace }
}

// Internal role prerequisite. Dispatch also requires the generic scope/target
// authorization below and the coupled principal writer and bounded graph guards.
export function assertCoreTaskTransitionRole(principal: CorePrincipal, action: unknown): void {
  const target = taskTransitionTargetStatus(action)
  if (target === null) throw new CoreAuthError('policy_denied')
  const required = getRequiredRoleForTargetStatus(target)
  const effectiveRoles = principal.roles.filter((role): role is AgentRole => role !== 'lead' && (AGENT_ROLES as readonly string[]).includes(role))
  if (required && !roleSatisfies(required, effectiveRoles)) throw new CoreAuthError('policy_denied')
}

// The resolver must read target ownership from authoritative rows in the same
// transaction, including optional IDs on list queries. Arguments cannot supply it.
export async function authorizeCoreTool(principal: CorePrincipal, name: string, args: Record<string, unknown>, resolveTarget: (kind: string, id: string) => Promise<ScopedTarget | null>): Promise<void> {
  // Proposed only with the composed writer, row scope and bounded graph guards.
  if (name === 'task_transition') assertCoreTaskTransitionRole(principal, args.action)
  const scope = coreToolScope(name)
  if (!principal.scopes.includes(scope)) throw new CoreAuthError('scope_denied')
  // Brief bodies must refuse before any authoritative target reader.
  if (isCoreBriefTool(name)) assertCoreBriefInput(principal, name, args)
  const rule = CORE_TOOL_POLICY[name]
  if (!('scope' in rule)) throw new CoreAuthError('scope_denied')
  const match = (actual: unknown, expected: string) => {
    if (actual !== undefined && actual !== expected) throw new CoreAuthError('scope_denied')
  }
  match(args.workspaceId, principal.actor.workspaceId)
  match(args.namespace, principal.actor.namespace)
  // These legacy selectors can change the effective project scope. They require
  // a reviewed typed resolver; do not let an executor fall back to global data.
  if (args.projectPath !== undefined || args.contextLifecycleCycleId !== undefined || args.contextLifecycleAction !== undefined) throw new CoreAuthError('scope_denied')
  for (const field of ['actorAgentId', 'authorAgentId', 'sender']) match(args[field], principal.actor.agentId)
  if (name === 'task_create' || name === 'task_update') match(args.agent, principal.actor.family)
  if (name === 'task_update' && typeof args.status === 'string') {
    const required = getRequiredRoleForTargetStatus(args.status as TaskStatus)
    const effectiveRoles = principal.roles.filter((role): role is AgentRole => role !== 'lead' && (AGENT_ROLES as readonly string[]).includes(role))
    if (required && !roleSatisfies(required, effectiveRoles)) throw new CoreAuthError('policy_denied')
  }
  if (args.operatorOverride !== undefined || args.identityProof !== undefined || args.proof !== undefined) throw new CoreAuthError('scope_denied')
  if (name === 'agent_register') {
    // Credential mode confirms an already-issued identity. It cannot invoke
    // legacy enrollment, roles/model observation, worktrees or lead election.
    const fields = new Set(['workspaceId', 'namespace', 'agentId', 'sessionId', 'family', 'roles'])
    if (Object.keys(args).some(key => !fields.has(key))) throw new CoreAuthError('policy_denied')
    match(args.agentId, principal.actor.agentId)
    match(args.sessionId, principal.actor.runtimeSessionId)
    match(args.family, principal.actor.family)
    if (args.roles !== undefined && (!Array.isArray(args.roles) || args.roles.some(role => typeof role !== 'string' || !principal.roles.includes(role)))) throw new CoreAuthError('policy_denied')
  }
  if (['workspace_my_work', 'session_heartbeat', 'agent_update', 'agent_capacity_report', 'agent_capacity_clear', 'qa_result_add', 'capture_checkpoint'].includes(name)) match(args.agentId, principal.actor.agentId)
  if (name === 'agent_update' && args.roles !== undefined) {
    if (!Array.isArray(args.roles) || args.roles.some(role => typeof role !== 'string' || !principal.roles.includes(role))) throw new CoreAuthError('policy_denied')
  }
  if (name === 'agent_update') {
    // Model/capability observations and arbitrary lifecycle metadata belong to
    // the trusted host. A self-write credential cannot assert a higher floor.
    if (args.model !== undefined || args.effort !== undefined || args.effortLevel !== undefined) throw new CoreAuthError('policy_denied')
    if (args.metadata !== undefined) {
      const allowed = new Set(['activityState', 'activityReason', 'activityUpdatedAt', 'blockedReason', 'waitingForHumanReason'])
      if (!args.metadata || typeof args.metadata !== 'object' || Array.isArray(args.metadata) || Object.keys(args.metadata).some(key => !allowed.has(key))) throw new CoreAuthError('policy_denied')
    }
  }
  if (name === 'session_heartbeat' && args.pid !== undefined) throw new CoreAuthError('policy_denied')
  if (name === 'task_activity_ping' && args.terminalSessionId !== undefined) throw new CoreAuthError('scope_denied')
  let taskMetadata: Record<string, unknown> | undefined
  if (['task_create', 'task_update'].includes(name) && args.metadata !== undefined) {
    if (!args.metadata || typeof args.metadata !== 'object' || Array.isArray(args.metadata)) throw new CoreAuthError('scope_denied')
    assertCoreTaskControlMetadata(args.metadata)
    taskMetadata = args.metadata as Record<string, unknown>
    match(taskMetadata.workspaceId, principal.actor.workspaceId)
    match(taskMetadata.namespace, principal.actor.namespace)
  }
  if (['session_heartbeat', 'memory_post_status'].includes(name)) match(args.sessionId, principal.actor.runtimeSessionId)
  if (name === 'memory_post_status') match(args.agent, principal.actor.family)
  if (name === 'channel_read' || name === 'channel_post') {
    if (args.topic !== undefined && (typeof args.topic !== 'string' || !args.topic.startsWith(`workspace/${principal.actor.workspaceId}/`) || args.topic.includes('..') || args.topic.includes('*'))) throw new CoreAuthError('scope_denied')
  }
  if (name === 'channel_post' && args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)) {
    for (const key of ['actorAgentId', 'authorAgentId', 'sender']) match((args.metadata as Record<string, unknown>)[key], principal.actor.agentId)
  }
  const targets: [string, unknown][] = [['task', args.taskId], ['task', args.activeTaskId], ['finding', args.findingId], ['summary', args.summaryTaskId], ['list', args.listId]]
  if (['channel_post', 'channel_read'].includes(name) && typeof args.topic === 'string') {
    const suffix = args.topic.slice(`workspace/${principal.actor.workspaceId}/`.length).split('/')
    if (suffix[0] === 'agent' && suffix[1]) targets.push(['agent', suffix[1]])
    if (suffix[0] === 'summary' && suffix[1]) targets.push(['summary', suffix[1]])
    if (suffix[0] === 'task' && suffix[1]) targets.push(['task', suffix[1]])
  }
  targets.push(...coreTaskMetadataTargets(taskMetadata))
  if (typeof args.assignedAgentId === 'string') targets.push(['agent', args.assignedAgentId])
  if (rule.target === 'finding') targets.push(['finding', args.id])
  if (rule.target === 'agent') targets.push(['agent', args.agentId])
  for (const [kind, id] of targets) {
    if (id === undefined) continue
    if (typeof id !== 'string' || !id) throw new CoreAuthError('scope_denied')
    const target = await resolveTarget(kind, id)
    if (!target || target.workspaceId !== principal.actor.workspaceId || target.namespace !== principal.actor.namespace) throw new CoreAuthError('scope_denied')
  }
  if (name === 'task_update' && ['draft', 'ready', 'blocked', 'cancelled'].includes(String(args.status))) {
    // Administrative parking is not an ordinary worker claim transition (S2).
    // Leave the existing legacy path unchanged; an explicit administrative scope is future work.
    throw new CoreAuthError('scope_denied')
  }
}
