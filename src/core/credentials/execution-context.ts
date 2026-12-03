import { AsyncLocalStorage } from 'node:async_hooks'
import { assertOutsidePostgresTransaction } from '../../db/postgres-transaction-context.js'
import { CoreAuthError, type CorePrincipal } from './types.js'

interface ExecutionContext {
  principal: CorePrincipal
  toolName?: string
  active: boolean
  observers: { label: string; run: () => void | Promise<void> }[]
}
const execution = new AsyncLocalStorage<ExecutionContext>()

// Only the authenticated host dispatcher establishes this context. It contains
// no bearer, no raw DB client and no model-supplied identity selectors.
export function currentCorePrincipal(): CorePrincipal | undefined {
  const context = execution.getStore()
  if (context && !context.active) throw new CoreAuthError('authentication_required')
  return context?.principal
}

export function currentCoreTool(): string | undefined {
  currentCorePrincipal()
  return execution.getStore()?.toolName
}

// Permission checks must see this credential's current-role intersection, not
// wider roles retained on the same legacy actor. This is a request-local view;
// it never rewrites persisted roles, peer records or historical attribution.
export function corePrincipalActorView<T extends { id: string; roles: string[]; workspaceId?: string; family?: string; sessionId?: string }>(principal: CorePrincipal, actor: T | null): T | null {
  if (!actor || actor.id !== principal.actor.agentId) return actor
  if (actor.workspaceId !== undefined && actor.workspaceId !== principal.actor.workspaceId ||
    actor.family !== undefined && actor.family !== principal.actor.family || actor.sessionId !== undefined && actor.sessionId !== principal.actor.runtimeSessionId) throw new CoreAuthError('scope_denied')
  return { ...actor, roles: actor.roles.filter(role => role !== 'lead' && principal.roles.includes(role)), isLead: false, leadState: undefined }
}

export function coreRequestActorView<T extends { id: string; roles: string[]; workspaceId?: string; family?: string; sessionId?: string }>(actor: T | null): T | null {
  const principal = currentCorePrincipal()
  return principal ? corePrincipalActorView(principal, actor) : actor
}

// Non-durable observers (cache invalidation/UI events/action clocks) may run only
// after the outer COMMIT. Durable channel work belongs in the SQL outbox instead.
// A detached callback with expired context must never silently become legacy.
export function deferCoreCommitObserver(label: string, run: () => void | Promise<void>): boolean {
  const context = execution.getStore()
  if (!context) return false
  currentCorePrincipal()
  if (context.observers.length >= 256) throw new CoreAuthError('policy_denied')
  context.observers.push({ label, run })
  return true
}

export async function withCoreExecution<T>(principal: CorePrincipal, operation: () => Promise<T>, toolName?: string): Promise<{ result: T; afterCommit: () => Promise<string[]> }> {
  if (execution.getStore()) throw new CoreAuthError('policy_denied')
  const context: ExecutionContext = { principal, toolName, active: true, observers: [] }
  let used = false
  const result = await execution.run(context, async () => {
    try { return await operation() }
    catch (error) { context.observers.length = 0; throw error }
    finally { context.active = false }
  })
  return {
    result,
    afterCommit: async () => {
      assertOutsidePostgresTransaction()
      if (execution.getStore() || used) throw new CoreAuthError('policy_denied')
      used = true
      const failures: string[] = []
      for (const observer of context.observers.splice(0)) {
        try { await observer.run() } catch { failures.push(observer.label) }
      }
      return failures
    }
  }
}
