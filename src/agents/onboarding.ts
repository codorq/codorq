import {
  AGENT_ROLES,
  type AgentRole,
  type AllowedAgent,
  normalizeAgentRole,
  normalizeAllowedAgent
} from '../agents.js'

export type OnboardingRoleSource =
  | 'explicit'
  | 'reclaimed'
  | 'launch_roster'
  | 'helper_model_default'
  | 'general_default'

export interface OnboardingRoleResolution {
  roles: AgentRole[]
  roleSource: OnboardingRoleSource
  modelClass?: 'helper' | 'general'
}

export interface OnboardingResolution {
  ok: true
  family: AllowedAgent
  familySource: 'explicit' | 'environment'
  model?: string
  modelSource?: 'explicit' | 'environment'
  roles: AgentRole[]
  roleSource: OnboardingRoleSource
  modelClass?: 'helper' | 'general'
}

export interface OnboardingResolutionFailure {
  ok: false
  missing: Array<'family'>
  message: string
}

const ROLE_DEFAULTS = {
  helper: ['docs_dev', 'maintenance_dev'] as AgentRole[],
  general: ['dev'] as AgentRole[]
}

export interface CheckInRoleRequest {
  ok: true
  /** Empty when the check-in named no role at all; the caller then applies its defaults. */
  roles: AgentRole[]
}

export interface CheckInRoleRequestFailure {
  ok: false
  /** Words that were offered as roles but are not roles. */
  unknown: string[]
  message: string
}

/** A leading `c` token, shared with the prompt hook's cheap rejection gate. */
export const CHECK_IN_PREFIX = /^\s*c(?=$|[\s,:;.\-\u2013\u2014])/i

/**
 * Read only an initial role declaration, never role words in the rest of a check-in.
 * Bare lists (`c qa,dev`, `c qa/dev`) must contain only roles; marked declarations (`c as qa`,
 * `c roles: qa,dev`) may be followed by instructions. Runtime deliveries are not
 * operator declarations, even when their embedded instruction says `c qa`.
 */
export function parseCheckInRoleRequest(
  text: unknown,
  options: { requireCheckInPrefix?: boolean } = {}
): CheckInRoleRequest | CheckInRoleRequestFailure {
  const raw = typeof text === 'string' ? text.trim().split(/\r?\n/, 1)[0] : ''
  if (!raw || /^(?:codorq-wake:|wake:auto\b)/i.test(raw)) return { ok: true, roles: [] }

  const hasPrefix = CHECK_IN_PREFIX.test(raw)
  let declaration = (hasPrefix ? raw.slice(1) : raw).replace(/^[\s,:;.\-\u2013\u2014]+/, '')
  const environment = /^CODORQ_AGENT_ROLES\s*=\s*/i.exec(declaration)
  if (options.requireCheckInPrefix && !hasPrefix && !environment) return { ok: true, roles: [] }

  const marker = /^(?:roles?|kot|vloga|vlogi|vlogo|as)(?=$|[\s:=])/i.exec(declaration)
  const explicit = Boolean(environment || marker)
  if (environment) declaration = declaration.slice(environment[0].length)
  else if (marker) declaration = declaration.slice(marker[0].length).replace(/^[\s:=]+/, '')
  declaration = declaration.replace(/^["']/, '')

  const roles: AgentRole[] = []
  let remaining = declaration
  while (remaining) {
    const token = /^([a-z_]+)(?=$|[\s,\/;."'])/i.exec(remaining)
    if (!token) break
    const role = normalizeAgentRole(token[1])
    if (!role) break
    const tail = remaining.slice(token[0].length)
    // Additional roles must form a complete list before an instruction boundary.
    // `qa and dev should inspect` is a clause, not two more requested roles.
    // Preserve the existing workspace-qualified form (`... na tem codorq ws`).
    if (roles.length > 0) {
      const listTail = remaining.split(/\s*,\s*and\b|[;.]/i, 1)[0]
        .replace(/\s+(?:na tem|on this|in this)\b.*$/i, '')
        .replace(/["']/g, '')
      const listWords = listTail.split(/[\s,\/]+/).filter((word) => word && word.toLowerCase() !== 'and')
      if (!listWords.every((word) => normalizeAgentRole(word))) break
    }
    if (!roles.includes(role)) roles.push(role)
    // A comma plus a conjunction starts the next instruction, even if its first
    // word is a role. A pure `qa and dev` list still works without that boundary.
    if (/^\s*,\s*and\b/i.test(tail)) {
      remaining = tail
      break
    }
    remaining = tail.replace(/^[\s,\/]+/, '')
    if (/^and\s+/i.test(remaining)) remaining = remaining.replace(/^and\s+/i, '')
  }
  if (roles.length > 0 && (explicit || !remaining.replace(/["']/g, '').trim())) {
    return { ok: true, roles }
  }
  if (roles.length === 0 && explicit) {
    const offered = /^([a-z_]+)/i.exec(declaration)?.[1]
    // `as soon as ...` and `as discussed, ...` are prose, but `as auditor` is a
    // complete unsupported declaration and must not silently select a default.
    const weakProse = marker?.[0].toLowerCase() === 'as' && !/^[a-z_]+$/i.test(declaration)
    if (offered && !weakProse) {
      return {
        ok: false,
        unknown: [offered.toLowerCase()],
        message: `Check-in requested role(s) ${offered}, which are not Codorq roles. Valid roles: ${AGENT_ROLES.join(', ')}. Re-run the check-in naming one of these, or plain "c" to take the default.`
      }
    }
  }
  return { ok: true, roles: [] }
}

export function resolveOnboardingRoles(input: {
  requestedRoles?: unknown
  reclaimedRoles?: unknown
  launchRosterRoles?: unknown
  model?: string | null
}): OnboardingRoleResolution {
  const explicit = normalizeRoleList(input.requestedRoles, { allowLead: true })
  if (explicit.length > 0) {
    return { roles: explicit, roleSource: 'explicit' }
  }

  const reclaimed = normalizeRoleList(input.reclaimedRoles, { allowLead: false })
  if (reclaimed.length > 0) {
    return { roles: reclaimed, roleSource: 'reclaimed' }
  }

  const roster = normalizeRoleList(input.launchRosterRoles, { allowLead: false })
  if (roster.length > 0) {
    return { roles: roster, roleSource: 'launch_roster' }
  }

  const modelClass = classifyOnboardingModel(input.model)
  if (modelClass === 'helper') {
    return {
      roles: [...ROLE_DEFAULTS.helper],
      roleSource: 'helper_model_default',
      modelClass
    }
  }

  return {
    roles: [...ROLE_DEFAULTS.general],
    roleSource: 'general_default',
    modelClass
  }
}

export function resolvePlainCheckInOnboarding(input: {
  family?: unknown
  envFamily?: unknown
  model?: unknown
  envModel?: unknown
  requestedRoles?: unknown
  reclaimedRoles?: unknown
  launchRosterRoles?: unknown
}): OnboardingResolution | OnboardingResolutionFailure {
  const explicitFamily = readString(input.family)
  const envFamily = readString(input.envFamily)
  const family = normalizeAllowedAgent(explicitFamily || envFamily || '')
  if (!family) {
    return {
      ok: false,
      missing: ['family'],
      message: 'Cannot infer agent family for plain c onboarding. Set CODORQ_AGENT_FAMILY or pass --family/agent_register.family explicitly.'
    }
  }

  const explicitModel = readString(input.model)
  const envModel = readString(input.envModel)
  const model = explicitModel || envModel || undefined
  const roleResolution = resolveOnboardingRoles({
    requestedRoles: input.requestedRoles,
    reclaimedRoles: input.reclaimedRoles,
    launchRosterRoles: input.launchRosterRoles,
    model
  })

  return {
    ok: true,
    family,
    familySource: explicitFamily ? 'explicit' : 'environment',
    model,
    modelSource: explicitModel ? 'explicit' : (envModel ? 'environment' : undefined),
    ...roleResolution
  }
}

export function classifyOnboardingModel(model?: string | null): 'helper' | 'general' {
  if (!model) return 'general'
  const normalized = model.toLowerCase()
  if (/\b(spark|mini|haiku|lite|nano|small)\b/.test(normalized)) return 'helper'
  if (normalized.includes('flash-lite')) return 'helper'
  return 'general'
}

export function normalizeRoleList(value: unknown, options: { allowLead: boolean }): AgentRole[] {
  const raw = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(',') : [])
  const out: AgentRole[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const role = normalizeAgentRole(item)
    if (!role) continue
    if (role === 'lead' && !options.allowLead) continue
    if (!out.includes(role)) out.push(role)
  }
  return out
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined
}
