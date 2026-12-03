import { overlayDependencies } from './dependency-overlay.js'
import type { TasksCrudDeps } from '../tasks-crud.js'
import type { AgentInstanceRecord } from '../agents-service.js'
import { credentialAgentReaders } from './agent-roster.js'
import { currentCorePrincipal, coreRequestActorView } from './execution-context.js'
import { CoreAuthError } from './types.js'

type TaskAgentDependencies = Pick<TasksCrudDeps, 'getAdapter' | 'getAgentInstanceById' | 'getAgentInstanceByIdAsync' | 'listActiveAgentInstancesAsync'>

// Internal type-only seam: tasks-crud supplies its canonical configured/default
// TTL. Pure checks need not import the full task mutation/service runtime.
export function coreTaskAgentDependencies<T extends TaskAgentDependencies>(deps: T, ttlMs: number): T
export function coreTaskAgentDependencies(deps: TaskAgentDependencies, ttlMs: number): TaskAgentDependencies {
  const principal = currentCorePrincipal()
  if (!principal) return deps
  const assertCurrent = () => {
    if (currentCorePrincipal() !== principal) throw new CoreAuthError('authentication_required')
    if (deps.getAdapter().engine !== 'postgres') throw new CoreAuthError('policy_denied')
  }
  const agentView = (agent: AgentInstanceRecord | null): AgentInstanceRecord | null => {
    assertCurrent()
    if (agent && agent.workspaceId !== principal.actor.workspaceId) throw new CoreAuthError('scope_denied')
    return coreRequestActorView(agent)
  }
  const readers = credentialAgentReaders(principal, ttlMs)
  return overlayDependencies(deps, {
    getAgentInstanceById: () => {
      assertCurrent()
      // Core PostgreSQL mutations must use the authenticated async reader.
      // A synchronous legacy lookup cannot prove the credential transaction.
      throw new CoreAuthError('policy_denied')
    },
    getAgentInstanceByIdAsync: async id => {
      assertCurrent()
      return agentView(await readers.getAgentInstanceByIdAsync(id))
    },
    listActiveAgentInstancesAsync: async (workspaceId, options) => {
      assertCurrent()
      return (await readers.listActiveAgentInstancesAsync(workspaceId, options)).map(agent => agentView(agent)!)
    }
  })
}
