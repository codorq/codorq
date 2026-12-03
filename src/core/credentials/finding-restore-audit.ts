import { currentCorePrincipal, currentCoreTool } from './execution-context.js'
import { CoreAuthError, type CredentialTransaction } from './types.js'

export interface CoreFindingRestore { workspaceId: string; listId: string; taskId: string; to: string }

// Local additive causation only. The production audit port joins the current
// request transaction; rejection must propagate so its restore CAS rolls back.
export async function auditCoreFindingRestore(input: CoreFindingRestore, wrote: boolean, audit: CredentialTransaction['audit']): Promise<void> {
  if (!wrote) return
  const principal = currentCorePrincipal()
  if (!principal) return
  if (currentCoreTool() !== 'review_finding_update' || !principal.scopes.includes('review:write') ||
      input.workspaceId !== principal.actor.workspaceId || input.listId !== `${principal.actor.namespace}::workspace-${principal.actor.workspaceId}`) throw new CoreAuthError('scope_denied')
  await audit({ action: `finding_resolution_task_restored:${input.taskId}`, agentId: principal.actor.agentId,
    credentialId: principal.credentialId, generation: principal.actor.generation, at: Date.now() })
}
