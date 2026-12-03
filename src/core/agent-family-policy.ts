import { EXECUTION_AGENT_FAMILIES, type ExecutionAgentFamily, normalizeExecutionAgentFamily } from '../shared-agent-families.js'

export { EXECUTION_AGENT_FAMILIES, type ExecutionAgentFamily }

export type AgentFamilyPolicyMode = 'inherit' | 'enabled' | 'disabled'

export interface GlobalAgentFamilyPolicyEntry {
  family: ExecutionAgentFamily
  enabled: boolean
  updatedAt?: string
  updatedBy?: string
  reason?: string
}

export type GlobalAgentFamilyPolicy = Record<ExecutionAgentFamily, GlobalAgentFamilyPolicyEntry>

export interface WorkspaceAgentFamilyPolicyEntry {
  family: ExecutionAgentFamily
  mode: AgentFamilyPolicyMode
  updatedAt?: string
  updatedBy?: string
  reason?: string
}

export type WorkspaceAgentFamilyPolicy = Record<ExecutionAgentFamily, WorkspaceAgentFamilyPolicyEntry>

export interface EffectiveAgentFamilyPolicyEntry {
  family: ExecutionAgentFamily
  effective: boolean
  effectiveMode: 'enabled' | 'disabled'
  configuredGlobal: boolean
  configuredWorkspace: AgentFamilyPolicyMode
  source: 'global' | 'workspace'
  reason?: string
  updatedAt?: string
  updatedBy?: string
}

export type EffectiveAgentFamilyPolicy = Record<ExecutionAgentFamily, EffectiveAgentFamilyPolicyEntry>

/**
 * Returns the default global agent family policy where all supported execution
 * families (codex, claude, antigravity, opencode) are enabled.
 */
export function defaultGlobalAgentFamilyPolicy(): GlobalAgentFamilyPolicy {
  return {
    codex: { family: 'codex', enabled: true },
    claude: { family: 'claude', enabled: true },
    antigravity: { family: 'antigravity', enabled: true },
    opencode: { family: 'opencode', enabled: true }
  }
}

/**
 * Returns the default per-workspace agent family policy where all supported execution
 * families inherit their setting from the global policy.
 */
export function defaultWorkspaceAgentFamilyPolicy(): WorkspaceAgentFamilyPolicy {
  return {
    codex: { family: 'codex', mode: 'inherit' },
    claude: { family: 'claude', mode: 'inherit' },
    antigravity: { family: 'antigravity', mode: 'inherit' },
    opencode: { family: 'opencode', mode: 'inherit' }
  }
}

/**
 * Safely parses raw stored global policy from JSON or database row, merging with defaults
 * so that all supported families are guaranteed to be present.
 */
export function parseGlobalAgentFamilyPolicy(raw: unknown): GlobalAgentFamilyPolicy {
  const defaults = defaultGlobalAgentFamilyPolicy()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const record = raw as Record<string, unknown>
  for (const family of EXECUTION_AGENT_FAMILIES) {
    const entry = record[family]
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const entryRecord = entry as Record<string, unknown>
      defaults[family] = {
        family,
        enabled: typeof entryRecord.enabled === 'boolean' ? entryRecord.enabled : true,
        updatedAt: typeof entryRecord.updatedAt === 'string' ? entryRecord.updatedAt : undefined,
        updatedBy: typeof entryRecord.updatedBy === 'string' ? entryRecord.updatedBy : undefined,
        reason: typeof entryRecord.reason === 'string' ? entryRecord.reason.trim() || undefined : undefined
      }
    }
  }
  return defaults
}

/**
 * Safely parses raw workspace metadata agent-family policy, merging with defaults
 * so that all supported families are guaranteed to be present.
 */
export function parseWorkspaceAgentFamilyPolicy(raw: unknown): WorkspaceAgentFamilyPolicy {
  const defaults = defaultWorkspaceAgentFamilyPolicy()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const record = raw as Record<string, unknown>
  for (const family of EXECUTION_AGENT_FAMILIES) {
    const entry = record[family]
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const entryRecord = entry as Record<string, unknown>
      const rawMode = entryRecord.mode
      const mode: AgentFamilyPolicyMode =
        rawMode === 'enabled' || rawMode === 'disabled' || rawMode === 'inherit'
          ? rawMode
          : 'inherit'
      defaults[family] = {
        family,
        mode,
        updatedAt: typeof entryRecord.updatedAt === 'string' ? entryRecord.updatedAt : undefined,
        updatedBy: typeof entryRecord.updatedBy === 'string' ? entryRecord.updatedBy : undefined,
        reason: typeof entryRecord.reason === 'string' ? entryRecord.reason.trim() || undefined : undefined
      }
    }
  }
  return defaults
}

/**
 * Evaluates the effective availability policy for all execution agent families.
 *
 * Core Rule Hierarchy (AC1 & AC2):
 * 1. Global disabled is the safety ceiling. If global policy is disabled, the family is ALWAYS
 *    disabled (effective: false, source: 'global'). A workspace configured with 'enabled'
 *    CANNOT bypass a global disable without an explicit global operator change.
 * 2. If global policy is enabled:
 *    - Workspace 'disabled': effectively disabled (effective: false, source: 'workspace').
 *    - Workspace 'enabled': effectively enabled (effective: true, source: 'workspace').
 *    - Workspace 'inherit' (or unset): effectively enabled (effective: true, source: 'global').
 */
export function evaluateEffectiveAgentFamilyPolicy(
  globalPolicy: GlobalAgentFamilyPolicy,
  workspacePolicy?: WorkspaceAgentFamilyPolicy | null
): EffectiveAgentFamilyPolicy {
  const result: Partial<EffectiveAgentFamilyPolicy> = {}
  const parsedWorkspace = workspacePolicy || defaultWorkspaceAgentFamilyPolicy()

  for (const family of EXECUTION_AGENT_FAMILIES) {
    const globalEntry = globalPolicy[family] || { family, enabled: true }
    const wsEntry = parsedWorkspace[family] || { family, mode: 'inherit' }

    if (!globalEntry.enabled) {
      result[family] = {
        family,
        effective: false,
        effectiveMode: 'disabled',
        configuredGlobal: false,
        configuredWorkspace: wsEntry.mode,
        source: 'global',
        reason: globalEntry.reason || 'disabled globally by operator policy',
        updatedAt: globalEntry.updatedAt,
        updatedBy: globalEntry.updatedBy
      }
    } else {
      // Global is enabled
      if (wsEntry.mode === 'disabled') {
        result[family] = {
          family,
          effective: false,
          effectiveMode: 'disabled',
          configuredGlobal: true,
          configuredWorkspace: 'disabled',
          source: 'workspace',
          reason: wsEntry.reason || 'disabled for workspace by operator policy',
          updatedAt: wsEntry.updatedAt,
          updatedBy: wsEntry.updatedBy
        }
      } else if (wsEntry.mode === 'enabled') {
        result[family] = {
          family,
          effective: true,
          effectiveMode: 'enabled',
          configuredGlobal: true,
          configuredWorkspace: 'enabled',
          source: 'workspace',
          reason: wsEntry.reason,
          updatedAt: wsEntry.updatedAt,
          updatedBy: wsEntry.updatedBy
        }
      } else {
        // wsEntry.mode === 'inherit'
        result[family] = {
          family,
          effective: true,
          effectiveMode: 'enabled',
          configuredGlobal: true,
          configuredWorkspace: 'inherit',
          source: 'global',
          reason: globalEntry.reason,
          updatedAt: globalEntry.updatedAt,
          updatedBy: globalEntry.updatedBy
        }
      }
    }
  }

  return result as EffectiveAgentFamilyPolicy
}

/**
 * Checks if a given agent family is permitted to receive new autonomous work under
 * the given effective policy. Non-execution families (e.g. 'human', 'system') are always allowed.
 */
export function isFamilyAutonomousAllowed(
  family: string,
  effectivePolicy: EffectiveAgentFamilyPolicy
): boolean {
  const normalized = family.trim().toLowerCase()
  if (!EXECUTION_AGENT_FAMILIES.includes(normalized as ExecutionAgentFamily)) {
    return true
  }
  const entry = effectivePolicy[normalized as ExecutionAgentFamily]
  return entry ? entry.effective : true
}

export interface AgentFamilyPolicyAuthorityInput {
  scope?: 'global' | 'workspace'
  operatorOverride?: boolean
  updatedBy?: string
  actorAgentId?: string
  actorRoles?: string[]
  isLead?: boolean
  hasOperatorHeader?: boolean
}

export function isAgentFamilyPolicyAuthorized(input: AgentFamilyPolicyAuthorityInput): boolean {
  // Global scope sets the installation-wide safety ceiling (AC2 & AC6).
  // Mutating global policy strictly requires operator or admin authority (operator HTTP header,
  // CLI operator override, or explicit admin role). An autonomous workspace lead cannot alter
  // or lift the global safety ceiling.
  if (input.scope === 'global') {
    if (input.actorRoles && input.actorRoles.includes('admin')) {
      return true
    }
    return input.hasOperatorHeader === true || input.operatorOverride === true
  }

  // Workspace scope mutations can be performed by an authenticated lead or admin agent
  // for that workspace, or by a verified operator boundary.
  if (input.actorRoles && input.actorRoles.length > 0) {
    return Boolean(
      input.isLead ||
      input.actorRoles.includes('lead') ||
      input.actorRoles.includes('admin')
    )
  }

  // If an actorAgentId was supplied but no matching agent/roles resolved, reject it.
  if (input.actorAgentId) {
    return false
  }

  // When no agent is involved, authority must come strictly from a verified operator boundary:
  // - Verified operator HTTP request header (hasOperatorHeader: true)
  // - Trusted internal server/runtime override (operatorOverride: true; never parsed from client input)
  // updatedBy is audit metadata only and must NOT grant authority.
  return input.hasOperatorHeader === true || input.operatorOverride === true
}

export function assertAgentFamilyPolicyAuthority(input: AgentFamilyPolicyAuthorityInput): void {
  if (!isAgentFamilyPolicyAuthorized(input)) {
    throw new Error('Operator or admin authority is required to mutate agent-family policy.')
  }
}
