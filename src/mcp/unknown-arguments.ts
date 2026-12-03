/**
 * Rejects unknown top-level arguments on the task mutation tools.
 *
 * Zod's non-strict objects strip unknown keys, and the MCP layer rejected nothing, so
 * `task_create(role: 'dev')` returned ok with the task in no role lane at all, a top-level
 * `handoff` vanished with `changed: []`, and `agentId` (the parameter almost every other tool
 * takes) was dropped so the call proceeded with no actor and failed with a permissions message
 * about an authenticated lead. A typo that errors is caught in seconds; an argument that vanishes
 * is not caught at all (task ecae8950, defect D).
 *
 * The message names keys only. Argument values can carry task prose or identifiers, and an error
 * string travels into logs and channels, so nothing but the key names is echoed back.
 */

/** Known wrong spellings, mapped to the parameter that actually carries the intent. */
export const TASK_ARGUMENT_REPLACEMENTS: Readonly<Record<string, string>> = Object.freeze({
  role: 'metadata.requiredRoles',
  roles: 'metadata.requiredRoles',
  requiredRoles: 'metadata.requiredRoles',
  handoff: 'metadata.handoff',
  handoffNote: 'metadata.handoff',
  agentId: 'actorAgentId',
  actorId: 'actorAgentId',
  assignee: 'assignedAgentId',
  assignedTo: 'assignedAgentId',
  id: 'taskId',
  acceptance: 'acceptanceCriteria',
  tests: 'testPlan',
  blockedReason: 'metadata.blockedReason',
  evidence: 'metadata.evidence'
})

export function findUnknownArguments(rawArgs: unknown, allowedKeys: readonly string[]): string[] {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return []
  const allowed = new Set(allowedKeys)
  return Object.keys(rawArgs as Record<string, unknown>).filter((key) => !allowed.has(key))
}

export function describeUnknownArguments(
  tool: string,
  unknownKeys: readonly string[],
  allowedKeys: readonly string[]
): string {
  const named = unknownKeys.join(', ')
  const replacements = unknownKeys
    .map((key) => (TASK_ARGUMENT_REPLACEMENTS[key] ? `use ${TASK_ARGUMENT_REPLACEMENTS[key]} instead of ${key}` : null))
    .filter((hint): hint is string => hint !== null)
  const joined = replacements.join('; ')
  const guidance = joined ? ` ${joined.charAt(0).toUpperCase()}${joined.slice(1)}.` : ''
  // Nothing was applied: the rejection happens before the mutation, so a caller does not have to
  // work out which half of a mixed request landed.
  return `${tool} rejected unsupported argument${unknownKeys.length === 1 ? '' : 's'}: ${named}.` +
    `${guidance} Nothing was changed. Supported arguments: ${[...allowedKeys].sort().join(', ')}. ` +
    'Anything else belongs in metadata.'
}

export function assertNoUnknownArguments(
  tool: string,
  rawArgs: unknown,
  allowedKeys: readonly string[]
): void {
  const unknownKeys = findUnknownArguments(rawArgs, allowedKeys)
  if (unknownKeys.length === 0) return
  throw new Error(describeUnknownArguments(tool, unknownKeys, allowedKeys))
}
