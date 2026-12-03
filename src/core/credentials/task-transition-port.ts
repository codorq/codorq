import { transitionTask, type TaskTransitionDeps } from '../../mcp/task-transition.js'
import { CoreAuthError, type CorePrincipal } from './types.js'
import type { TaskRecord } from '../service.js'
import { currentCorePrincipal } from './execution-context.js'

// The host supplies a service bound with withMcpSession(transportId, undefined,
// runtimeSessionId) inside this request. The central writer asserts that binding
// again before reading. This port never resolves a legacy MCP session actor.
export type CoreTaskWriter = Pick<TaskTransitionDeps, 'getTask' | 'updateTask'>

export async function coreTaskTransition(principal: CorePrincipal, scoped: Record<string, unknown>, writer: CoreTaskWriter): Promise<Record<string, unknown>> {
  if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  const input = { ...scoped }
  delete input.workspaceId
  delete input.namespace
  const payload = await transitionTask({
    namespace: principal.actor.namespace,
    actor: { id: principal.actor.agentId, workspaceId: principal.actor.workspaceId },
    getTask: writer.getTask,
    updateTask: writer.updateTask
  }, input)
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...payload }) }] }
}

// Minimal host-internal row reader. No delivery-health or dependency-detail API
// is part of this port. The actual service primitive is a single bounded row query.
export interface CoreTaskWriterHost {
  withMcpSession(transportId: string, socketPath: undefined, runtimeSessionId: string): {
    getTaskForCoreTransitionAsync(id: string): Promise<TaskRecord | null>
    updateTaskAsync(input: Parameters<CoreTaskWriter['updateTask']>[0]): Promise<TaskRecord>
  }
}

export function bindCoreTaskWriter(host: CoreTaskWriterHost, principal: CorePrincipal): CoreTaskWriter {
  const assertCurrent = () => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
  }
  assertCurrent()
  const svc = host.withMcpSession(principal.transportId, undefined, principal.actor.runtimeSessionId)
  return {
    getTask: async id => {
      assertCurrent()
      const row = await svc.getTaskForCoreTransitionAsync(id)
      assertCurrent()
      // The legacy primitive permits ID prefixes. A credential transition must
      // name the exact authoritative row, never silently select a prefix match.
      if (row && (row.id !== id || row.listId !== `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}` ||
        row.metadata?.workspaceId !== principal.actor.workspaceId ||
        row.metadata?.namespace !== undefined && row.metadata.namespace !== principal.actor.namespace ||
        row.workflow !== undefined && (row.workflow.workspaceId !== principal.actor.workspaceId || row.workflow.summaryTaskId !== row.id))) throw new CoreAuthError('scope_denied')
      return row
    },
    updateTask: input => {
      assertCurrent()
      return svc.updateTaskAsync(input)
    }
  }
}
