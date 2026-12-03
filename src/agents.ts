import { z } from 'zod'
import { AGENT_FAMILIES, type AgentFamily } from './shared-agent-families.js'

export const ALLOWED_AGENTS = AGENT_FAMILIES
export type AllowedAgent = AgentFamily

export const AGENT_ROLES = [
  'lead',
  'reviewer',
  'qa',
  'maintenance_dev',
  'backend_dev',
  'frontend_dev',
  'docs_dev',
  'dev'
] as const
export type AgentRole = (typeof AGENT_ROLES)[number]

export const AGENT_ACTIVITY_STATES = ['waiting_for_human', 'blocked', 'idle', 'active'] as const
export type AgentActivityState = (typeof AGENT_ACTIVITY_STATES)[number]
export const AgentActivityStateSchema = z.enum(AGENT_ACTIVITY_STATES)

export const AllowedAgentSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const normalized = value.trim().toLowerCase()
  return normalized === 'operator' ? 'human' : normalized
}, z.enum(ALLOWED_AGENTS))
export const AgentRoleSchema = z.enum(AGENT_ROLES)

export function normalizeAllowedAgent(value: string): AllowedAgent | null {
  const normalized = value.trim().toLowerCase() === 'operator'
    ? 'human'
    : value.trim().toLowerCase()
  if ((ALLOWED_AGENTS as readonly string[]).includes(normalized)) {
    return normalized as AllowedAgent
  }
  return null
}

export function normalizeAgentRole(value: string): AgentRole | null {
  const normalized = value.trim().toLowerCase()
  if ((AGENT_ROLES as readonly string[]).includes(normalized)) {
    return normalized as AgentRole
  }
  return null
}

const DEV_UMBRELLA_ROLES: ReadonlySet<string> = new Set([
  'frontend_dev',
  'backend_dev',
  'docs_dev',
  'maintenance_dev'
])

/**
 * Decide if an agent with a set of roles satisfies a specific required role.
 * 'dev' is the generalist umbrella and satisfies every *_dev specialisation
 * (frontend_dev, backend_dev, docs_dev, maintenance_dev): specialisation answers
 * "who is best suited", never "who is allowed", so specialised work degrades to a
 * generalist instead of stalling silently when no specialist is live (operator
 * ruling 2026-08-13, task 87c39fef; a maintenance_dev task once sat ready for a
 * day while six dev-capable agents idled). The cost intent the old orthogonality
 * protected — keep cheap upkeep off expensive generalist models — lives on as a
 * RANKING preference: candidate selection uses roleMatchSpecificity to prefer a
 * live specialist over a generalist, so the generalist only wins when no
 * specialist is available. Specialists stay orthogonal to each other, and
 * 'reviewer', 'qa', 'lead' only satisfy themselves.
 */
export function roleSatisfies(
  required: AgentRole,
  agentRoles: AgentRole[] | readonly AgentRole[]
): boolean {
  if ((agentRoles as readonly string[]).includes(required)) return true
  if ((agentRoles as readonly string[]).includes('dev')) {
    return DEV_UMBRELLA_ROLES.has(required)
  }
  return false
}

/**
 * How directly an agent's roles match one required role: 2 = holds the exact
 * role, 1 = satisfies it only through the 'dev' umbrella, 0 = not eligible.
 * Candidate ranking sorts by this before its usual keys so that a live
 * specialist always outranks a generalist for the specialised work.
 */
export function roleMatchSpecificity(
  required: AgentRole,
  agentRoles: AgentRole[] | readonly AgentRole[]
): 0 | 1 | 2 {
  if ((agentRoles as readonly string[]).includes(required)) return 2
  return roleSatisfies(required, agentRoles) ? 1 : 0
}

/**
 * Best match specificity across a task's required roles. Neutral (2) when no
 * roles are required, so ranking is unaffected for unconstrained work.
 */
export function requiredRolesSpecificity(
  agentRoles: AgentRole[] | readonly AgentRole[],
  requiredRoles: AgentRole[] | readonly AgentRole[]
): number {
  if (requiredRoles.length === 0) return 2
  let best = 0
  for (const required of requiredRoles) {
    const specificity = roleMatchSpecificity(required, agentRoles)
    if (specificity > best) best = specificity
  }
  return best
}

/**
 * Decide if an agent with a set of roles satisfies any of the required roles.
 * If no roles are required, the agent satisfies the requirement.
 */
export function agentSatisfiesRequiredRoles(
  agentRoles: AgentRole[] | readonly AgentRole[],
  requiredRoles: AgentRole[] | readonly AgentRole[]
): boolean {
  if (requiredRoles.length === 0) return true
  return requiredRoles.some((required) => roleSatisfies(required, agentRoles))
}
