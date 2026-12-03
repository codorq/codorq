import * as contextPolicy from './context-policy.js'
import type { WorkspaceRecord } from './workspaces.js'

export interface WorkspaceContextPolicyView {
  workspaceId: string
  policy: contextPolicy.WorkspaceContextPolicy
  defaults: contextPolicy.ContextPolicy
  /** Product presets a family inherits before its own override, e.g. Claude's 50% thresholds. */
  familyPresets: Partial<Record<contextPolicy.ContextPolicyFamily, contextPolicy.ContextPolicyOverride>>
  /** What each family runs under once its override is applied, so the Admin form never guesses. */
  effective: Record<contextPolicy.ContextPolicyFamily, contextPolicy.ContextPolicy>
  /** Families whose compact/clear the runtime may drive in automatic mode (the capability allowlist). */
  commandCapabilities: Record<contextPolicy.ContextPolicyFamily, { compact: boolean; clear: boolean }>
  source: 'default' | 'workspace'
  configuredKeys: string[]
  applyMode: 'next-idle-tick'
}

export interface WorkspaceContextPolicyDeps {
  getWorkspaceByIdAsync(workspaceId: string): Promise<WorkspaceRecord | null>
  upsertWorkspaceAsync(input: unknown): Promise<WorkspaceRecord>
}

export class ContextPolicyValidationError extends Error {
  code = 'CODORQ_CONTEXT_POLICY_INVALID'
  errors: Record<string, string>

  constructor(errors: Record<string, string>) {
    super(`Invalid context policy: ${Object.values(errors).join(' ')}`)
    this.name = 'ContextPolicyValidationError'
    this.errors = errors
  }
}

export async function getWorkspaceContextPolicyAsync(
  deps: WorkspaceContextPolicyDeps,
  workspaceId: string
): Promise<WorkspaceContextPolicyView | null> {
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) return null
  return describeWorkspaceContextPolicy(workspace)
}

export async function updateWorkspaceContextPolicyAsync(
  deps: WorkspaceContextPolicyDeps,
  workspaceId: string,
  patch: unknown
): Promise<WorkspaceContextPolicyView> {
  const workspace = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  const current = contextPolicy.resolveContextPolicy(workspace.metadata)
  const validation = contextPolicy.validateContextPolicyInput(patch, current)
  if (!validation.ok) throw new ContextPolicyValidationError(validation.errors)
  await deps.upsertWorkspaceAsync({
    id: workspace.id,
    title: workspace.title,
    namespace: workspace.namespace,
    paths: workspace.paths,
    primaryPath: workspace.primaryPath,
    metadata: { ...(workspace.metadata || {}), contextPolicy: validation.policy }
  })
  const updated = await deps.getWorkspaceByIdAsync(workspaceId)
  if (!updated) throw new Error(`Unable to reload workspace: ${workspaceId}`)
  return describeWorkspaceContextPolicy(updated)
}

function describeWorkspaceContextPolicy(workspace: WorkspaceRecord): WorkspaceContextPolicyView {
  const raw = workspace.metadata?.contextPolicy
  const configured = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const policy = contextPolicy.resolveContextPolicy(workspace.metadata)
  const effective = {} as WorkspaceContextPolicyView['effective']
  const commandCapabilities = {} as WorkspaceContextPolicyView['commandCapabilities']
  for (const family of contextPolicy.CONTEXT_POLICY_FAMILIES) {
    effective[family] = contextPolicy.resolveFamilyContextPolicy(policy, family)
    commandCapabilities[family] = {
      compact: !!contextPolicy.resolveLifecycleCommand(family, 'compact'),
      clear: !!contextPolicy.resolveLifecycleCommand(family, 'clear')
    }
  }
  return {
    workspaceId: workspace.id,
    policy,
    defaults: { ...contextPolicy.DEFAULT_CONTEXT_POLICY },
    familyPresets: structuredClone(contextPolicy.FAMILY_CONTEXT_POLICY_PRESETS),
    effective,
    commandCapabilities,
    source: configured ? 'workspace' : 'default',
    configuredKeys: configured ? Object.keys(configured) : [],
    applyMode: 'next-idle-tick'
  }
}
