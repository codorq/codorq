import { isCoreBriefTool } from '../core/credentials/brief-input.js'
import { readCoreWorkspaceMyWork, readCoreWorkspaceBrief, readCoreAgentBrief, type CoreBriefReadPorts } from '../core/credentials/brief-consumer.js'
import type { CredentialTransaction } from '../core/credentials/types.js'
import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js'
import { CoreCredentialAuthority } from '../core/credentials/authority.js'
import { CoreTransportBoundary, type CoreTransactionPorts, type CoreTransportLease } from '../core/credentials/transport-boundary.js'
import { OwnedCoreTools } from '../core/credentials/owned-tools.js'
import { CoreAuthError, coreDenialReason, type CorePrincipal } from '../core/credentials/types.js'
import { touchCoreLiveness } from '../core/credentials/liveness.js'
import { CoreResponseTooLargeError } from '../core/credentials/response-bound.js'
import { CoreQueryLimitError } from '../core/credentials/bounded-query.js'
import { coreTaskTransition, type CoreTaskWriter } from '../core/credentials/task-transition-port.js'

export interface CoreMcpRequestGuard {
  tool(request: CallToolRequest, invoke: (request: CallToolRequest) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>>
  protocol<T>(method: string, read: () => T | Promise<T>): Promise<T>
}

export interface CoreMcpGuardPorts extends Pick<CoreTransactionPorts, 'policy' | 'resolveTarget' | 'observerFailures' | 'denied'> {
  briefReadPorts(tx: CredentialTransaction, principal: CorePrincipal): CoreBriefReadPorts
  taskWriter(principal: CorePrincipal): CoreTaskWriter
}

function legacyArguments(principal: CorePrincipal, name: string, scoped: Record<string, unknown>): Record<string, unknown> {
  const args = { ...scoped }
  const attribution: Record<string, string> = {
    task_create: 'actorAgentId', task_update: 'actorAgentId', task_activity_ping: 'actorAgentId',
    review_finding_create: 'authorAgentId', review_finding_update: 'actorAgentId', qa_result_add: 'agentId',
    capture_checkpoint: 'actorAgentId', agent_update: 'agentId', agent_capacity_report: 'agentId', workspace_my_work: 'agentId'
  }
  if (Object.hasOwn(attribution, name)) args[attribution[name]] = principal.actor.agentId
  if (name === 'task_create' || name === 'task_update') args.agent = principal.actor.family
  if (name === 'task_update') {
    // Target ownership was resolved in the same transaction. These two selectors
    // are not accepted by the existing closed task_update argument contract.
    delete args.workspaceId
    delete args.namespace
  }
  if (name === 'task_create') args.metadata = { ...(args.metadata as Record<string, unknown> | undefined), workspaceId: principal.actor.workspaceId, namespace: principal.actor.namespace }
  return args
}

// Host-internal port. The credential source must come from authenticated HTTP
// admission/owned stdio state, never from MCP arguments. Wiring this to the real
// listening transport remains gated by the incomplete activation contract.
export function createCoreMcpRequestGuard(
  authority: CoreCredentialAuthority,
  ports: CoreMcpGuardPorts,
  credential: () => { secret: string; lease: CoreTransportLease }
): CoreMcpRequestGuard {
  const owned = new OwnedCoreTools()
  return {
    async tool(request, invoke) {
      try {
        // An absent argument object is {}, but present null/undefined/non-record
        // must not be hidden by the historical ?? {} normalization.
        if (isCoreBriefTool(request.params.name) && Object.hasOwn(request.params, 'arguments') &&
          (!request.params.arguments || typeof request.params.arguments !== 'object' || Array.isArray(request.params.arguments))) throw new CoreAuthError('scope_denied')
        const { secret, lease } = credential()
        const boundary = new CoreTransportBoundary(authority, {
          ...ports,
          execute: async (tx, principal, name, scoped) => {
            let result: Record<string, unknown>
            if (isCoreBriefTool(name)) {
              // This binds fresh to the exact authenticated transaction/principal,
              // never the session initialize principal or a legacy brief adapter.
              const reads = ports.briefReadPorts(tx, principal)
              if (reads.principal !== principal) throw new CoreAuthError('authentication_required')
              const payload = name === 'workspace_my_work' ? await readCoreWorkspaceMyWork(reads, scoped)
                : name === 'workspace_brief_get' ? await readCoreWorkspaceBrief(reads, scoped)
                  : await readCoreAgentBrief(reads, scoped)
              result = { content: [{ type: 'text', text: JSON.stringify(payload) }] }
            } else if (owned.handles(name, scoped)) {
              const payload = await owned.execute(tx, principal, name, scoped)
              result = { content: [{ type: 'text', text: JSON.stringify(payload) }] }
            } else if (name === 'task_transition') {
              result = await coreTaskTransition(principal, scoped, ports.taskWriter(principal))
            } else if (name === 'agent_register') {
              result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, confirmed: true, agentId: principal.actor.agentId, workspaceId: principal.actor.workspaceId, sessionId: principal.actor.runtimeSessionId, family: principal.actor.family, namespace: principal.actor.namespace, roles: principal.roles, identityMode: 'core-credential' }) }] }
            } else if (name === 'session_heartbeat') {
              await touchCoreLiveness(principal, principal.actor.runtimeSessionId, false)
              result = { content: [{ type: 'text', text: JSON.stringify({ ok: true, agentId: principal.actor.agentId, sessionId: principal.actor.runtimeSessionId, workspaceId: principal.actor.workspaceId, status: 'active' }) }] }
            } else {
              result = await invoke({ ...request, params: { ...request.params, arguments: legacyArguments(principal, name, scoped) } })
            }
            // Existing handlers translate errors into payloads. Do not commit their
            // earlier DB writes/observers just because the SDK receives a result.
            if (result.isError) throw new CoreAuthError('policy_denied')
            return result
          }
        })
        return await boundary.call(secret, lease, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>) as Record<string, unknown>
      } catch (error) {
        try { await ports.denied?.('tool', coreDenialReason(error)) } catch { /* Host audit health records failure; never echo storage details. */ }
        // No raw database, SDK, argument or credential-bearing error escapes.
        return { isError: true, content: [{ type: 'text', text: error instanceof CoreQueryLimitError ? error.message : error instanceof CoreResponseTooLargeError ? 'core_response_too_large: use compact detail, a smaller limit or memory line ranges' : 'core_request_refused' }] }
      }
    },
    async protocol(method, read) {
      if (!['tools/list', 'resources/list', 'prompts/list', 'logging/setLevel'].includes(method)) throw new CoreAuthError('scope_denied')
      try {
        const { secret, lease } = credential()
        const boundary = new CoreTransportBoundary(authority, { ...ports, execute: async () => { throw new CoreAuthError('scope_denied') } })
        return await boundary.privateProtocol(secret, lease, async () => read())
      } catch (error) {
        try { await ports.denied?.('protocol', coreDenialReason(error)) } catch { /* No private error in protocol output. */ }
        throw new CoreAuthError('authentication_required')
      }
    }
  }
}
