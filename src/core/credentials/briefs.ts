import { POSTGRES_CAPABILITY_POLICY_ARGS, POSTGRES_CAPABILITY_POLICY_QUERY } from '../../db/capability.js'
import { currentCorePrincipal } from './execution-context.js'
import { PostgresCredentialTransaction } from './postgres-store.js'
import { readCoreBriefContext } from './brief-context.js'
import { boundedCorePostgresRows } from './bounded-query.js'
import { OwnedCoreChannelStore } from './channel-store.js'
import { OwnedCoreMemoryStore } from './owned-memory.js'
import { OwnedCoreCheckpointStore } from './owned-checkpoint.js'
import { capabilityTierMapFrom, resolveAgentTierFromMap, resolveAgentRoutingScoreFromMap, taskRequiredRolesForCapability } from '../capability-router.js'
import type { CapabilityPolicyRow } from '../brief-queue-policy.js'
import { DEFAULT_AGENT_HEARTBEAT_TTL_MS } from '../../config.js'
import { credentialAgentReaders } from './agent-roster.js'
import type { WorkspaceBriefsDeps } from '../workspace-briefs.js'
import type { TaskRecord, WorkspaceIdleReportDiagnostic } from '../service.js'
import { getAgentDispatchDiagnostics } from '../scheduler-assignment.js'
import { CoreAuthError, type CorePrincipal } from './types.js'
import { readCoreMyWorkFindingSignals } from './finding-readers.js'
import { corePrincipalActorView } from './execution-context.js'

export async function readCoreDispatchability(deps: Pick<WorkspaceBriefsDeps, 'getWorkspaceByIdAsync' | 'getOptions' | 'getRuntimeSessionByIdAsync' | 'getTaskGraphAsync' | 'getEffectiveAgentFamilyPolicyAsync'>, principal: CorePrincipal, workspaceId: string, tasks?: TaskRecord[]) {
  if (workspaceId !== principal.actor.workspaceId) throw new CoreAuthError('scope_denied')
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  const agents = await credentialAgentReaders(principal, deps.getOptions().agentHeartbeatTtlMs || DEFAULT_AGENT_HEARTBEAT_TTL_MS).listRegisteredAgentsAsync(workspaceId)
  const me = agents.find(a => a.id === principal.actor.agentId)
  const session = await deps.getRuntimeSessionByIdAsync(principal.actor.runtimeSessionId)
  if (!workspace || workspace.namespace !== principal.actor.namespace || !me || me.workspaceId !== workspaceId || me.sessionId !== principal.actor.runtimeSessionId || session?.status !== 'active' || session.agentId !== me.id || session.workspaceId !== workspaceId) throw new CoreAuthError('policy_denied')
  const graphTasks = tasks ?? (await deps.getTaskGraphAsync(`${principal.actor.namespace}::workspace-${workspaceId}`)).tasks
  const policy = await deps.getEffectiveAgentFamilyPolicyAsync?.(workspaceId)
  const diagnostic = coreBriefDispatchDiagnostic(principal, workspace, session, agents, graphTasks,
    deps.getOptions().agentHeartbeatTtlMs, policy)
  const actor = { ...corePrincipalActorView(principal, me)!, metadata: { ...me.metadata, nonTerminal: true, terminalMode: 'none' } }
  const diagnostics: WorkspaceIdleReportDiagnostic[] = diagnostic.reason ? [{ agentId: me.id, displayName: me.displayName, family: me.family, roles: me.roles, reason: diagnostic.reason, details: diagnostic.details }] : []
  return { dispatchable: diagnostic.reason ? [] : [actor], diagnostics }
}

// Shared pure classifier entry. The leaf supplies decoded074 context, never the
// historical broad read adapter above. Both paths keep the same policy body.
export function coreBriefDispatchDiagnostic(principal: CorePrincipal,
  workspace: Pick<import('../workspaces.js').WorkspaceRecord, 'status' | 'metadata' | 'operatorHolds'>,
  session: import('../scheduler-assignment.js').DispatchSessionView,
  agents: import('../agents-service.js').AgentInstanceRecord[], tasks: TaskRecord[], ttlMs?: number,
  policy?: import('../agent-family-policy.js').EffectiveAgentFamilyPolicy) {
  const me = agents.find(agent => agent.id === principal.actor.agentId)
  if (!me || me.workspaceId !== principal.actor.workspaceId || me.sessionId !== principal.actor.runtimeSessionId ||
    session.sessionId !== principal.actor.runtimeSessionId || session.workspaceId !== principal.actor.workspaceId || session.agentId !== me.id || session.status !== 'active') throw new CoreAuthError('scope_denied')
  const actor = { ...corePrincipalActorView(principal, me)!, metadata: { ...me.metadata, nonTerminal: true, terminalMode: 'none' } }
  return getAgentDispatchDiagnostics(actor, undefined, workspace, [], [], agents, undefined, ttlMs, tasks, session, [], policy)
}

// The historical broad adapter stays refused. Stateless core briefs never ACK
// or touch liveness, and do not confer authority to reconcile the native fleet or read unowned shared memory files.
// The independent scheduler keeps its usual reconciliation responsibilities.
export interface CoreBriefDependencies extends WorkspaceBriefsDeps {
  verifiedCoreActor: CorePrincipal['actor']
  readMyWorkFindingSignalsAsync: typeof readCoreMyWorkFindingSignals
}

export function coreBriefDependencies(base: WorkspaceBriefsDeps, principal: CorePrincipal): CoreBriefDependencies {
  // Legacy consumers do not honor the narrow credential read contract.
  // Leaf consumers and the separate SDK join never expose this broad adapter.
  throw new CoreAuthError('credential_feature_incomplete')
}

// New leaf factory: closed reads only. This does not route a single SDK tool.
export interface CoreBriefGraphHost {
  getTaskGraphAsync(listId: string): Promise<import('../task-record-types.js').TaskGraph>
}

export function bindCoreBriefPorts(transaction: import('./types.js').CredentialTransaction, principal: CorePrincipal,
  host: CoreBriefGraphHost, options: Pick<import('../service-options.js').MemoryServiceOptions, 'agentHeartbeatTtlMs' | 'capabilityDownwardFenceDelta'> = {}): import('./brief-consumer.js').CoreBriefReadPorts {
  const assertCurrent = () => {
    if (currentCorePrincipal() !== principal || principal.actor.mode !== 'core-credential' || !Number.isFinite(principal.credentialExpiresAt) || principal.credentialExpiresAt <= Date.now()) throw new CoreAuthError('authentication_required')
    if (!principal.scopes.includes('work:read')) throw new CoreAuthError('scope_denied')
  }
  assertCurrent()
  if (!(transaction instanceof PostgresCredentialTransaction)) throw new CoreAuthError('policy_denied')
  const checked = async <T>(read: () => Promise<T>): Promise<T> => {
    assertCurrent()
    const result = await read()
    assertCurrent()
    return result
  }
  const ttl = options.agentHeartbeatTtlMs ?? DEFAULT_AGENT_HEARTBEAT_TTL_MS
  const fence = options.capabilityDownwardFenceDelta ?? 2
  if (!Number.isFinite(ttl) || ttl <= 0 || !Number.isFinite(fence) || fence < 0) throw new CoreAuthError('policy_denied')
  const roster = credentialAgentReaders(principal, ttl)
  const channel = new OwnedCoreChannelStore()
  const memory = new OwnedCoreMemoryStore()
  const checkpoints = new OwnedCoreCheckpointStore()
  return Object.freeze({
    principal, heartbeatTtlMs: ttl,
    queuePolicy: Object.freeze({ getOptions: () => ({ agentHeartbeatTtlMs: ttl, capabilityDownwardFenceDelta: fence }),
      capabilityTierMapFrom, resolveAgentTierFromMap, resolveAgentRoutingScoreFromMap, taskRequiredRolesForCapability }),
    assertCurrent,
    checkExternalFence: () => { assertCurrent(); transaction.assertExternalFenceCurrent() },
    readContext: () => checked(() => readCoreBriefContext(transaction, principal)),
    readRoster: () => checked(() => roster.listRegisteredAgentsAsync(principal.actor.workspaceId)),
    readBoundedGraph: () => checked(() => host.getTaskGraphAsync(`${principal.actor.namespace}::workspace-${principal.actor.workspaceId}`)),
    readCapabilityPolicy: () => checked(async () => {
      const rows = await boundedCorePostgresRows<CapabilityPolicyRow>(
        POSTGRES_CAPABILITY_POLICY_QUERY, POSTGRES_CAPABILITY_POLICY_ARGS, ['family', 'model', 'capabilityTier', 'status']
      )
      const seen = new Set<string>()
      for (const row of rows) {
        if (Object.keys(row).some(key => !['family', 'model', 'capabilityTier', 'status'].includes(key)) ||
          typeof row.family !== 'string' || !row.family || typeof row.model !== 'string' || !row.model ||
          !Number.isInteger(row.capabilityTier) || row.capabilityTier < 1 || row.capabilityTier > 6 ||
          !['active', 'retired'].includes(row.status) || seen.has(`${row.family}::${row.model}`)) throw new CoreAuthError('policy_denied')
        seen.add(`${row.family}::${row.model}`)
      }
      return rows
    }),
    readFindingSignals: (detail: 'compact' | 'full', includeRecentResults: boolean) => checked(() => readCoreMyWorkFindingSignals(principal.actor.workspaceId, { detail, includeRecentResults })),
    readChannelTopic: (topic: string) => checked(() => channel.read(transaction, principal, { workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace, topic, limit: 5 })),
    readOwnedMemory: () => checked(() => memory.search(transaction, principal, { limit: 4 })),
    readOwnedCheckpoint: () => checked(() => checkpoints.read(transaction, principal))
  })
}
